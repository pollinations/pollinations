use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{header, StatusCode},
    response::Response,
    routing::any,
    Router,
};
use http_body_util::BodyExt;
use pollinations_gen_gateway::{app, config::Config};
use serde_json::{json, Value};
use tokio::{net::TcpListener, task::JoinHandle};
use tower::ServiceExt;

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<Captured>>>);

struct Captured {
    uri: String,
    authorization: Option<String>,
    body: Value,
}

#[derive(Clone)]
struct MockResponse {
    status: StatusCode,
    headers: Vec<(String, String)>,
    chunks: Vec<Vec<u8>>,
}

impl MockResponse {
    fn json(value: Value) -> Self {
        Self {
            status: StatusCode::OK,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            chunks: vec![serde_json::to_vec(&value).expect("response JSON")],
        }
    }

    fn sse(chunks: Vec<Vec<u8>>) -> Self {
        Self {
            status: StatusCode::OK,
            headers: vec![(
                "content-type".to_owned(),
                "text/event-stream; charset=utf-8".to_owned(),
            )],
            chunks,
        }
    }

    fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }
}

#[derive(Clone)]
struct MockState {
    capture: Capture,
    response: Arc<Mutex<MockResponse>>,
}

struct MockUpstream {
    url: String,
    capture: Capture,
    task: JoinHandle<()>,
}

impl Drop for MockUpstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn upstream(State(state): State<MockState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = body.collect().await.expect("request body").to_bytes();
    state
        .capture
        .0
        .lock()
        .expect("capture lock")
        .push(Captured {
            uri: parts.uri.to_string(),
            authorization: parts
                .headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            body: serde_json::from_slice(&body).unwrap_or(Value::Null),
        });
    let response = state.response.lock().expect("response lock").clone();
    let mut builder = Response::builder().status(response.status);
    for (name, value) in response.headers {
        builder = builder.header(name, value);
    }
    let body = if response.chunks.len() == 1 {
        Body::from(response.chunks[0].clone())
    } else {
        Body::from_stream(futures_util::stream::iter(
            response
                .chunks
                .into_iter()
                .map(|chunk| Ok::<Bytes, std::io::Error>(Bytes::from(chunk))),
        ))
    };
    builder.body(body).expect("upstream response")
}

async fn spawn_upstream(response: MockResponse) -> MockUpstream {
    let capture = Capture::default();
    let state = MockState {
        capture: capture.clone(),
        response: Arc::new(Mutex::new(response)),
    };
    let router = Router::new().fallback(any(upstream)).with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind upstream");
    let address = listener.local_addr().expect("upstream address");
    let task = tokio::spawn(async move {
        axum::serve(listener, router)
            .await
            .expect("upstream server");
    });
    MockUpstream {
        url: format!("http://{address}"),
        capture,
        task,
    }
}

fn config(upstream: &str) -> Config {
    Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        upstream,
        "http://127.0.0.1:9",
        Some("https://gen.test"),
    )
    .expect("config")
}

fn post(uri: &str, value: Value) -> Request {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer loopback")
        .body(Body::from(
            serde_json::to_vec(&value).expect("request JSON"),
        ))
        .expect("request")
}

async fn body_bytes(response: Response) -> Vec<u8> {
    response
        .into_body()
        .collect()
        .await
        .expect("response body")
        .to_bytes()
        .to_vec()
}

async fn body_text(response: Response) -> String {
    String::from_utf8(body_bytes(response).await).expect("UTF-8 response")
}

fn header_value(response: &Response, name: &str) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

fn chat_response(content: &str) -> Value {
    json!({
        "id": "chatcmpl-loopback",
        "object": "chat.completion",
        "created": 123,
        "model": "openai/gpt-5-nano",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": content},
            "finish_reason": "stop"
        }],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
        "provider_field": {"preserved": true}
    })
}

#[tokio::test]
async fn chat_resolves_aliases_preserves_fields_and_billing_headers() {
    let upstream = spawn_upstream(
        MockResponse::json(chat_response("hello"))
            .header("x-model-used", "openai/gpt-5-nano")
            .header("x-usage-provider-billable-units", "7")
            .header("x-usage-provider-unit-cost", "0.01"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({
                "model": "gpt-5-nano",
                "messages": [{"role": "user", "content": "hello"}],
                "vendor_option": {"keep": true}
            }),
        ))
        .await
        .expect("response");

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("7")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-unit-cost").as_deref(),
        Some("0.01")
    );
    assert_eq!(
        header_value(&response, "x-model-used").as_deref(),
        Some("openai/gpt-5-nano")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("3")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["provider_field"]["preserved"], true);
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].body["model"], "openai/gpt-5-nano");
    assert_eq!(captured[0].body["vendor_option"]["keep"], true);
    assert_eq!(
        captured[0].authorization.as_deref(),
        Some("Bearer loopback")
    );
}

#[tokio::test]
async fn invalid_chat_request_never_reaches_upstream() {
    let upstream = spawn_upstream(MockResponse::json(chat_response("unused"))).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({"model": "not-a-real-model", "messages": []}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn chat_rejects_missing_usage() {
    let mut value = chat_response("hello");
    value.as_object_mut().expect("object").remove("usage");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({"messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body = body_text(response).await;
    assert!(body.contains("invalid response or omitted usage"));
}

#[tokio::test]
async fn chat_content_filter_without_usage_returns_content_policy_error() {
    let mut value = chat_response("filtered");
    value.as_object_mut().expect("object").remove("usage");
    value["choices"][0]["finish_reason"] = json!("content_filter");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({"messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert!(body_text(response).await.contains("content policy"));
}

#[tokio::test]
async fn simple_text_adapts_query_and_returns_plain_text() {
    let upstream = spawn_upstream(MockResponse::json(chat_response("hello"))).await;
    let response = app(config(&upstream.url))
        .oneshot(
            Request::builder()
                .uri("/text/hello%20world/again?model=gpt-5-nano&system=be%20brief&json=yes&temperature=0.2&seed=7&safe=privacy%2Csecrets")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(body_text(response).await, "hello");
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/chat/completions");
    assert_eq!(captured[0].body["model"], "openai/gpt-5-nano");
    assert_eq!(captured[0].body["messages"][0]["role"], "system");
    assert_eq!(captured[0].body["messages"][0]["content"], "be brief");
    assert_eq!(
        captured[0].body["messages"][1]["content"],
        "hello world/again"
    );
    assert_eq!(captured[0].body["response_format"]["type"], "json_object");
    assert_eq!(captured[0].body["temperature"], 0.2);
    assert_eq!(captured[0].body["seed"], 7);
    assert_eq!(captured[0].body["safe"], "privacy,secrets");
}

#[tokio::test]
async fn stream_forwards_split_events_and_terminal_usage() {
    let first = b"data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n".to_vec();
    let second = b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":3,\"total_tokens\":5}}\r\n\r\n".to_vec();
    let third = b"data: [DONE]\n\n".to_vec();
    let upstream = spawn_upstream(
        MockResponse::sse(vec![first.clone(), second.clone(), third.clone()])
            .header("x-usage-provider-billable-units", "9"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({
                "model": "gpt-5-nano",
                "stream": true,
                "messages": [{"role": "user", "content": "hello"}]
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("9")
    );
    let body = body_bytes(response).await;
    let expected = [first, second, third].concat();
    assert_eq!(body, expected);
}

#[tokio::test]
async fn stream_missing_usage_emits_error_instead_of_done() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"choices\":[]}\n\n".to_vec(),
        b"data: [DONE]\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({
                "stream": true,
                "messages": [{"role": "user", "content": "hello"}]
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_text(response).await;
    assert!(body.contains("invalid or omitted terminal usage"));
    assert!(body.contains("upstream_error"));
    assert!(!body.contains("data: [DONE]"));
}

fn responses_response() -> Value {
    json!({
        "id": "resp_loopback",
        "object": "response",
        "created_at": 123,
        "model": "openai/gpt-5-nano",
        "status": "completed",
        "output": [{"type": "message", "content": []}],
        "usage": {
            "input_tokens": 4,
            "output_tokens": 2,
            "total_tokens": 6,
            "input_tokens_details": {"cached_tokens": 1},
            "output_tokens_details": {"reasoning_tokens": 1},
            "cost_usd": 0.5,
            "search_context_size": "high"
        },
        "provider_metadata": {"private": true},
        "payg_ledger": {"balance": 1}
    })
}

#[tokio::test]
async fn responses_json_adapts_request_and_public_usage_headers() {
    let upstream = spawn_upstream(
        MockResponse::json(responses_response())
            .header("x-model-used", "openai/gpt-5-nano")
            .header("x-usage-provider-billable-units", "11")
            .header("x-usage-provider-unit-cost", "0.02"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/responses",
            json!({
                "model": "gpt-5-nano",
                "input": "hello",
                "store": false,
                "safe": "privacy",
                "client_metadata": {"private": "yes"},
                "service_tier": "auto",
                "temperature": null,
                "include": [],
                "stream_options": {"include_obfuscation": true}
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        header_value(&response, header::CACHE_CONTROL.as_str()).as_deref(),
        Some("no-store")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("11")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-unit-cost").as_deref(),
        Some("0.02")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-cached-tokens").as_deref(),
        Some("1")
    );
    assert_eq!(
        header_value(&response, "x-usage-completion-reasoning-tokens").as_deref(),
        Some("1")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert!(body.get("provider_metadata").is_none());
    assert!(body.get("payg_ledger").is_none());
    assert!(body["usage"].get("cost_usd").is_none());
    assert!(body["usage"].get("search_context_size").is_none());
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/responses");
    assert_eq!(captured[0].body["model"], "openai/gpt-5-nano");
    assert_eq!(captured[0].body["store"], false);
    assert_eq!(captured[0].body["safe"], "privacy");
    assert_eq!(captured[0].body["client_metadata"]["private"], "yes");
    assert_eq!(captured[0].body["service_tier"], "auto");
    assert!(captured[0].body["temperature"].is_null());
    assert_eq!(captured[0].body["include"], json!([]));
    assert_eq!(
        captured[0].body["stream_options"]["include_obfuscation"],
        true
    );
}

#[tokio::test]
async fn responses_rejects_invalid_requests_before_upstream() {
    let upstream = spawn_upstream(MockResponse::json(responses_response())).await;
    let gateway = app(config(&upstream.url));
    for body in [
        json!({"input": "hello", "store": true}),
        json!({"input": "hello", "unknown_field": true}),
        json!({"input": "hello", "safe": null}),
        json!({"input": []}),
    ] {
        let response = gateway
            .clone()
            .oneshot(post("/v1/responses", body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn responses_json_requires_usage_for_successful_response() {
    let mut value = responses_response();
    value.as_object_mut().expect("object").remove("usage");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/v1/responses", json!({"input": "hello"})))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert!(body_text(response)
        .await
        .contains("invalid response or omitted usage"));
}

#[tokio::test]
async fn responses_failed_response_may_have_null_usage() {
    let mut value = responses_response();
    value["status"] = json!("failed");
    value["usage"] = Value::Null;
    value["output"] = json!([]);
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/v1/responses", json!({"input": "hello"})))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["status"], "failed");
    assert!(body["usage"].is_null());
}

#[tokio::test]
async fn responses_stream_validates_terminal_usage_and_preserves_billing_headers() {
    let first = b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"sequence_number\":0,\"text\":\"hel\"}\n\n".to_vec();
    let terminal = b"event: response.completed\ndata: {\"type\":\"response.completed\",\"sequence_number\":1,\"response\":{\"status\":\"completed\",\"model\":\"openai/gpt-5-nano\",\"usage\":{\"input_tokens\":2,\"output_tokens\":3,\"total_tokens\":5}}}\n\n".to_vec();
    let done = b"data: [DONE]\n\n".to_vec();
    let upstream = spawn_upstream(
        MockResponse::sse(vec![first, terminal, done])
            .header("x-usage-provider-billable-units", "13"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/responses",
            json!({"model": "gpt-5-nano", "input": "hello", "stream": true}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
        Some("text/event-stream; charset=utf-8")
    );
    assert_eq!(
        header_value(&response, header::CACHE_CONTROL.as_str()).as_deref(),
        Some("no-cache")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("13")
    );
    let body = body_text(response).await;
    assert!(body.contains("response.completed"));
    assert!(body.contains("data: [DONE]"));
    assert!(!body.contains("event: error"));
}

#[tokio::test]
async fn responses_stream_missing_terminal_usage_emits_error_event() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"sequence_number\":0,\"text\":\"hel\"}\n\n".to_vec(),
        b"event: response.completed\ndata: {\"type\":\"response.completed\",\"sequence_number\":1,\"response\":{\"usage\":null}}\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/responses",
            json!({"input": "hello", "stream": true}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_text(response).await;
    assert!(body.contains("event: error"));
    assert!(body.contains("omitted valid terminal usage"));
    assert!(body.contains("\"sequence_number\":2"));
    assert!(!body.contains("data: {\"type\":\"response.completed\""));
}

#[tokio::test]
async fn responses_stream_eof_without_terminal_emits_error_event() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"type\":\"response.output_text.delta\",\"sequence_number\":4,\"text\":\"hel\"}\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/responses",
            json!({"input": "hello", "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("ended without a terminal usage event"));
    assert!(body.contains("\"sequence_number\":5"));
}

#[tokio::test]
async fn responses_stream_rejects_invalid_function_output() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call_output\",\"call_id\":\"missing\",\"output\":\"ok\"}}\n\n".to_vec(),
        b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"usage\":null}}\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/responses",
            json!({"input": "hello", "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("invalid_output_item"));
    assert!(body.contains("invalid output item"));
    assert!(!body.contains("response.failed"));
}

#[tokio::test]
async fn messages_json_translates_request_response_and_headers() {
    let upstream = spawn_upstream(
        MockResponse::json(chat_response("hello"))
            .header("x-model-used", "openai/gpt-5-nano")
            .header("x-usage-provider-billable-units", "17"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({
                "model": "gpt-5-nano",
                "max_tokens": 1,
                "messages": [{"role": "user", "content": "hello"}],
                "system": "be brief",
                "temperature": 0.2,
                "tools": [{"name": "weather", "input_schema": {"type": "object"}}],
                "tool_choice": {"type": "any", "disable_parallel_tool_use": true},
                "thinking": {"type": "enabled", "budget_tokens": 2048}
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("17")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("3")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["type"], "message");
    assert_eq!(body["role"], "assistant");
    assert_eq!(body["model"], "gpt-5-nano");
    assert_eq!(body["content"][0]["type"], "text");
    assert_eq!(body["content"][0]["text"], "hello");
    assert_eq!(body["stop_reason"], "end_turn");
    assert_eq!(body["usage"]["input_tokens"], 3);
    assert_eq!(body["usage"]["output_tokens"], 2);
    assert_eq!(body["usage"]["cache_read_input_tokens"], 0);
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/chat/completions");
    assert_eq!(captured[0].body["model"], "openai/gpt-5-nano");
    assert_eq!(captured[0].body["max_tokens"], 16);
    assert_eq!(captured[0].body["messages"][0]["role"], "system");
    assert_eq!(captured[0].body["messages"][1]["content"], "hello");
    assert_eq!(captured[0].body["tools"][0]["function"]["name"], "weather");
    assert_eq!(captured[0].body["tool_choice"], "required");
    assert_eq!(captured[0].body["parallel_tool_calls"], false);
    assert_eq!(captured[0].body["reasoning_effort"], "medium");
}

#[tokio::test]
async fn messages_rejects_invalid_requests_before_upstream() {
    let upstream = spawn_upstream(MockResponse::json(chat_response("unused"))).await;
    let gateway = app(config(&upstream.url));
    for body in [
        json!({"model": "gpt-5-nano", "messages": [{"role": "user", "content": "hello"}]}),
        json!({"model": "gpt-5-nano", "max_tokens": 1, "messages": []}),
        json!({
            "model": "gpt-5-nano",
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "hello"}],
            "tool_choice": {"type": "tool"}
        }),
        json!({
            "model": "gpt-5-nano",
            "max_tokens": 1,
            "messages": [{"role": "user", "content": [{
                "type": "text",
                "text": "hello",
                "cache_control": {"type": "none"}
            }]}]
        }),
    ] {
        let response = gateway
            .clone()
            .oneshot(post("/v1/messages", body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn messages_upstream_errors_use_anthropic_shape() {
    let mut mock = MockResponse::json(json!({"error": {"message": "slow down"}}));
    mock.status = StatusCode::TOO_MANY_REQUESTS;
    let upstream = spawn_upstream(mock).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["type"], "error");
    assert_eq!(body["error"]["type"], "rate_limit_error");
    assert_eq!(body["error"]["message"], "slow down");
}

#[tokio::test]
async fn messages_json_rejects_missing_chat_usage() {
    let mut value = chat_response("hello");
    value.as_object_mut().expect("object").remove("usage");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["error"]["type"], "api_error");
    assert!(body["error"]["message"]
        .as_str()
        .expect("message")
        .contains("invalid response or omitted usage"));
}

#[tokio::test]
async fn messages_stream_translates_text_and_terminal_usage() {
    let first = b"data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n".to_vec();
    let second = b"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n".to_vec();
    let done = b"data: [DONE]\n\n".to_vec();
    let split = 17;
    let upstream = spawn_upstream(
        MockResponse::sse(vec![
            first[..split].to_vec(),
            first[split..].to_vec(),
            second,
            done,
        ])
        .header("x-usage-provider-billable-units", "19"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({
                "model": "gpt-5-nano",
                "max_tokens": 10,
                "messages": [{"role": "user", "content": "hello"}],
                "stream": true
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
        Some("text/event-stream; charset=utf-8")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("19")
    );
    let body = body_text(response).await;
    assert!(body.contains("event: message_start"));
    assert!(body.contains("\"text\":\"hel\""));
    assert!(body.contains("\"text\":\"lo\""));
    assert!(body.contains("event: message_delta"));
    assert!(body.contains("event: message_stop"));
    assert!(body.contains("\"input_tokens\":3"));
    assert!(body.contains("\"output_tokens\":2"));
    assert!(!body.contains("event: error"));
}

#[tokio::test]
async fn messages_stream_missing_usage_emits_error_without_message_stop() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n".to_vec(),
        b"data: [DONE]\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}], "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("event: error"));
    assert!(body.contains("Provider returned no usage"));
    assert!(!body.contains("event: message_stop"));
    assert!(!body.contains("data: [DONE]"));
}

#[tokio::test]
async fn messages_stream_eof_without_done_emits_error() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}], "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("Provider stream ended before completion"));
    assert!(!body.contains("event: message_stop"));
}

#[tokio::test]
async fn messages_json_translates_tool_calls() {
    let mut value = chat_response("");
    value["choices"][0]["message"]["content"] = Value::Null;
    value["choices"][0]["message"]["tool_calls"] = json!([{
        "id": "call_1",
        "type": "function",
        "function": {"name": "weather", "arguments": "{\"city\":\"Paris\"}"}
    }]);
    value["choices"][0]["finish_reason"] = json!("tool_calls");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["content"][0]["type"], "tool_use");
    assert_eq!(body["content"][0]["id"], "call_1");
    assert_eq!(body["content"][0]["input"]["city"], "Paris");
    assert_eq!(body["stop_reason"], "tool_use");
}

#[tokio::test]
async fn messages_json_propagates_provider_choice_errors() {
    let mut value = chat_response("ignored");
    value["choices"][0]["finish_reason"] = json!("error");
    value["choices"][0]["error"] = json!({"message": "provider choice failed"});
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json; charset=utf-8")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["error"]["message"], "provider choice failed");
}

#[tokio::test]
async fn messages_content_policy_failures_are_explicit() {
    let mut value = chat_response("blocked");
    value.as_object_mut().expect("object").remove("usage");
    value["choices"][0]["finish_reason"] = json!("content_filter");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(
        body["error"]["message"],
        "Upstream rejected generation for content policy"
    );

    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"choices\":[{\"delta\":{\"content\":\"blocked\"},\"finish_reason\":\"content_filter\"}]}\n\n".to_vec(),
        b"data: [DONE]\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}], "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("event: error"));
    assert!(body.contains("Upstream rejected generation for content policy"));
    assert!(!body.contains("event: message_stop"));
}

#[tokio::test]
async fn messages_stream_preserves_content_with_metadata_only_usage() {
    let upstream = spawn_upstream(MockResponse::sse(vec![
        b"data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n".to_vec(),
        b"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}],\"usage\":{\"prompt_tokens_details\":{\"cached_tokens\":1}}}\n\n".to_vec(),
        b"data: [DONE]\n\n".to_vec(),
    ]))
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/messages",
            json!({"model": "gpt-5-nano", "max_tokens": 10, "messages": [{"role": "user", "content": "hello"}], "stream": true}),
        ))
        .await
        .expect("response");
    let body = body_text(response).await;
    assert!(body.contains("\"text\":\"hel\""));
    assert!(body.contains("\"text\":\"lo\""));
    assert!(body.contains("\"input_tokens\":3"));
    assert!(body.contains("\"output_tokens\":2"));
    assert!(body.contains("event: message_stop"));
    assert!(!body.contains("event: error"));
}

fn embedding_response() -> Value {
    json!({
        "object": "list",
        "data": [{"object": "embedding", "embedding": [0.1, 0.2], "index": 0}],
        "model": "openai/text-embedding-3-small",
        "usage": {"prompt_tokens": 4, "total_tokens": 4}
    })
}

fn moderation_response() -> Value {
    json!({
        "id": "modr-loopback",
        "model": "qwen/qwen3guard-gen-8b",
        "results": [{
            "flagged": false,
            "categories": {"hate": false},
            "category_scores": {"hate": 0},
            "category_applied_input_types": {"hate": []}
        }]
    })
}

#[tokio::test]
async fn embeddings_resolve_alias_forward_response_and_headers() {
    let upstream = spawn_upstream(
        MockResponse::json(embedding_response())
            .header("x-model-used", "openai/text-embedding-3-small")
            .header("x-usage-prompt-text-tokens", "2")
            .header("x-usage-prompt-image-tokens", "2")
            .header("x-usage-provider-billable-units", "12")
            .header("x-usage-provider-unit-cost", "0.01"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/embeddings",
            json!({
                "model": "embedding-small",
                "input": "hello",
                "dimensions": 128,
                "task_type": "RETRIEVAL_QUERY",
                "input_type": "query",
                "encoding_format": "base64"
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("2")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-image-tokens").as_deref(),
        Some("2")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("12")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-unit-cost").as_deref(),
        Some("0.01")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["object"], "list");
    assert_eq!(body["data"][0]["index"], 0);
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/embeddings");
    assert_eq!(captured[0].body["model"], "openai/text-embedding-3-small");
    assert_eq!(captured[0].body["dimensions"], 128);
    assert_eq!(captured[0].body["encoding_format"], "base64");
}

#[tokio::test]
async fn embeddings_accept_multimodal_content_parts() {
    let upstream = spawn_upstream(MockResponse::json(embedding_response())).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/embeddings",
            json!({
                "input": [
                    {"type": "text", "text": "hello"},
                    {"type": "image_url", "image_url": {"url": "https://example.test/image.png"}},
                    {"type": "input_audio", "input_audio": {"data": "AA==", "format": "mp3"}},
                    {"type": "video_url", "video_url": {"url": "https://example.test/video.mp4", "mime_type": "video/mp4"}}
                ]
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("4")
    );
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(
        captured[0].body["input"].as_array().expect("input").len(),
        4
    );
    assert_eq!(captured[0].body["model"], "openai/text-embedding-3-small");
}

#[tokio::test]
async fn embeddings_reject_invalid_requests_before_upstream() {
    let upstream = spawn_upstream(MockResponse::json(embedding_response())).await;
    let gateway = app(config(&upstream.url));
    for body in [
        json!({}),
        json!({"input": ""}),
        json!({"input": vec!["x"; 33]}),
        json!({"input": "hello", "dimensions": 127}),
        json!({"input": {"type": "input_audio", "input_audio": {"data": "AA==", "format": "bad"}}}),
        json!({"input": ["hello", {}]}),
    ] {
        let response = gateway
            .clone()
            .oneshot(post("/v1/embeddings", body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn embeddings_forward_errors_and_reject_invalid_success() {
    let mut mock = MockResponse::json(json!({"error": {"message": "slow down"}}));
    mock.status = StatusCode::TOO_MANY_REQUESTS;
    let upstream = spawn_upstream(mock).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/v1/embeddings", json!({"input": "hello"})))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(body_text(response).await.contains("slow down"));

    let mut value = embedding_response();
    value.as_object_mut().expect("object").remove("usage");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/v1/embeddings", json!({"input": "hello"})))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert!(body_text(response)
        .await
        .contains("invalid response or omitted usage"));
}

#[tokio::test]
async fn moderations_resolve_default_and_preserve_headers() {
    let upstream = spawn_upstream(
        MockResponse::json(moderation_response())
            .header("x-usage-prompt-text-tokens", "6")
            .header("x-usage-provider-billable-units", "8"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/moderations",
            json!({"input": ["hello", "world"]}),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-model-used").as_deref(),
        Some("qwen/qwen3guard-gen-8b")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("6")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("8")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["id"], "modr-loopback");
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/moderations");
    assert_eq!(captured[0].body["model"], "qwen/qwen3guard-gen-8b");
}

#[tokio::test]
async fn moderations_reject_invalid_requests_before_upstream() {
    let upstream = spawn_upstream(MockResponse::json(moderation_response())).await;
    let gateway = app(config(&upstream.url));
    for body in [
        json!({"input": "hello", "unknown": true}),
        json!({"input": ""}),
        json!({"input": vec!["x"; 33]}),
        json!({"input": ["hello", 1]}),
        json!({"input": "hello", "model": ""}),
    ] {
        let response = gateway
            .clone()
            .oneshot(post("/v1/moderations", body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn moderations_reject_invalid_upstream_response() {
    let mut value = moderation_response();
    value.as_object_mut().expect("object").remove("results");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/v1/moderations", json!({"input": "hello"})))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert!(body_text(response)
        .await
        .contains("Moderations provider returned an invalid response"));
}

fn decision_request() -> Value {
    json!({
        "model": "jev",
        "state": {"payouts": "failing"},
        "questions": {
            "route": {
                "type": "choice",
                "instructions": "Choose a route",
                "criteria": {"billing": "Payment", "technical": null}
            },
            "level": {
                "type": "score",
                "instructions": ["Rate the issue"],
                "criteria": ["low", {"label": "high"}]
            },
            "urgent": {
                "type": "noul",
                "instructions": "Is it urgent?",
                "criteria": {"true": "yes", "false": null}
            }
        }
    })
}

fn decision_response() -> Value {
    json!({
        "id": "dec-loopback",
        "model": "typesafe/jev-1.14",
        "provider": "TypeSafe",
        "answers": {
            "route": {
                "type": "choice",
                "choice": "billing",
                "probabilities": {"billing": 0.8, "technical": 0.2},
                "confidence": 0.9
            },
            "level": {
                "type": "score",
                "score": 1.5,
                "legend": {"0": "low", "1": "high"},
                "probabilities": {"0": 0.25, "1": 0.75},
                "confidence": 0.8
            },
            "urgent": {"type": "noul", "noul": 0.75}
        },
        "usage": {"input_tokens": 11, "output_tokens": 3}
    })
}

#[tokio::test]
async fn decisions_resolve_alias_and_forward_native_json() {
    let upstream = spawn_upstream(
        MockResponse::json(decision_response())
            .header("x-model-used", "typesafe/jev-1.14")
            .header("x-usage-provider-billable-units", "9"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post("/alpha/decisions", decision_request()))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("11")
    );
    assert_eq!(
        header_value(&response, "x-usage-completion-text-tokens").as_deref(),
        Some("3")
    );
    assert_eq!(
        header_value(&response, "x-usage-provider-billable-units").as_deref(),
        Some("9")
    );
    let body: Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON body");
    assert_eq!(body["id"], "dec-loopback");
    assert_eq!(body["answers"]["urgent"]["noul"], 0.75);
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/alpha/decisions");
    assert_eq!(captured[0].body["model"], "typesafe/jev-1.14");
    assert_eq!(
        captured[0].body["questions"]["route"]["criteria"]["technical"],
        Value::Null
    );
}

#[tokio::test]
async fn systemone_uses_decision_endpoint_and_preserves_usage_headers() {
    let mut value = decision_response();
    value["usage"] = json!({
        "input_tokens": 5,
        "output_tokens": 2,
        "input_tokens_details": {"image_tokens": 2, "cached_tokens": null}
    });
    let upstream = spawn_upstream(
        MockResponse::json(value)
            .header("x-usage-prompt-text-tokens", "3")
            .header("x-usage-prompt-image-tokens", "2")
            .header("x-usage-completion-text-tokens", "2")
            .header("x-usage-provider-billable-units", "4"),
    )
    .await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/systemone",
            json!({
                "state": "payouts failing",
                "questions": {"urgent": {"type": "noul", "instructions": "Is it urgent?"}}
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "x-model-used").as_deref(),
        Some("typesafe/jev-1.14")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-text-tokens").as_deref(),
        Some("3")
    );
    assert_eq!(
        header_value(&response, "x-usage-prompt-image-tokens").as_deref(),
        Some("2")
    );
    assert_eq!(
        header_value(&response, "x-usage-completion-text-tokens").as_deref(),
        Some("2")
    );
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured[0].uri, "/v1/systemone");
    assert_eq!(captured[0].body["model"], "typesafe/jev-1.14");
}

#[tokio::test]
async fn decisions_reject_invalid_requests_before_upstream() {
    let upstream = spawn_upstream(MockResponse::json(decision_response())).await;
    let gateway = app(config(&upstream.url));
    for body in [
        json!({"questions": {}}),
        json!({"state": null, "questions": {"q": {"type": "noul", "instructions": "x"}}}),
        json!({"state": "x", "questions": {}}),
        json!({"state": "x", "questions": {"q": {"type": "choice", "instructions": "x", "criteria": {}}}}),
        json!({"state": "x", "questions": {"q": {"type": "score", "instructions": "x", "criteria": ["one"]}}}),
        json!({"state": "x", "questions": {"q": {"type": "noul", "instructions": "x", "criteria": {"true": 1}}}}),
        json!({"state": "x", "questions": {"q": {"type": "unknown", "instructions": "x"}}}),
        json!({"model": "", "state": "x", "questions": {"q": {"type": "noul", "instructions": "x"}}}),
    ] {
        let response = gateway
            .clone()
            .oneshot(post("/alpha/decisions", body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[tokio::test]
async fn decisions_forward_errors_and_reject_non_json_success() {
    let mut mock = MockResponse::json(json!({"error": {"message": "slow down"}}));
    mock.status = StatusCode::TOO_MANY_REQUESTS;
    let upstream = spawn_upstream(mock).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/alpha/decisions", decision_request()))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(body_text(response).await.contains("slow down"));

    let mut value = decision_response();
    value.as_object_mut().expect("object").remove("usage");
    let upstream = spawn_upstream(MockResponse::json(value)).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/alpha/decisions", decision_request()))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert!(body_text(response).await.contains("omitted usage"));

    let upstream = spawn_upstream(MockResponse::sse(vec![b"data: [DONE]\n\n".to_vec()])).await;
    let response = app(config(&upstream.url))
        .oneshot(post("/alpha/decisions", decision_request()))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn streaming_requires_an_sse_upstream_response() {
    let upstream = spawn_upstream(MockResponse::json(chat_response("not a stream"))).await;
    let response = app(config(&upstream.url))
        .oneshot(post(
            "/v1/chat/completions",
            json!({
                "stream": true,
                "messages": [{"role": "user", "content": "hello"}]
            }),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}
