use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, StatusCode},
    response::Response,
    routing::any,
    Router,
};
use http_body_util::BodyExt;
use pollinations_gen_gateway::{
    adapters::{AdapterFuture, AdapterRequest, AdapterResponse, ProviderAdapter},
    app, app_with_adapters, app_with_extensions,
    config::Config,
    websocket::LoopbackWebSocketAdapter,
    Extensions,
};
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::Notify, task::JoinHandle};
use tower::ServiceExt;

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<Captured>>>);

struct Captured {
    method: String,
    uri: String,
    authorization: Option<String>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Captured {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

#[derive(Clone)]
struct MockResponse {
    status: StatusCode,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockResponse {
    fn json(value: Value) -> Self {
        Self {
            status: StatusCode::OK,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: serde_json::to_vec(&value).expect("response JSON"),
        }
    }

    fn bytes(status: StatusCode, body: impl AsRef<[u8]>) -> Self {
        Self {
            status,
            headers: vec![(
                "content-type".to_owned(),
                "application/octet-stream".to_owned(),
            )],
            body: body.as_ref().to_vec(),
        }
    }

    fn status(mut self, status: StatusCode) -> Self {
        self.status = status;
        self
    }

    fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }
}

#[derive(Clone)]
struct MockState {
    capture: Capture,
    response: MockResponse,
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

struct StaticAdapter;

impl ProviderAdapter for StaticAdapter {
    fn send(&self, request: AdapterRequest) -> AdapterFuture {
        Box::pin(async move {
            Ok(AdapterResponse::json(
                200,
                json!({"method": request.method, "path": request.path}),
            ))
        })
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
            method: parts.method.to_string(),
            uri: parts.uri.to_string(),
            authorization: parts
                .headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            headers: parts
                .headers
                .iter()
                .map(|(name, value)| {
                    (
                        name.as_str().to_owned(),
                        value.to_str().unwrap_or_default().to_owned(),
                    )
                })
                .collect(),
            body: body.to_vec(),
        });
    let response = state.response;
    let mut builder = Response::builder().status(response.status);
    for (name, value) in response.headers {
        builder = builder.header(name, value);
    }
    builder.body(Body::from(response.body)).expect("response")
}

async fn spawn_upstream(response: MockResponse) -> MockUpstream {
    let capture = Capture::default();
    let state = MockState {
        capture: capture.clone(),
        response,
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

fn local_config() -> Config {
    config("http://127.0.0.1:9")
}

fn json_request(method: &str, uri: &str, value: Option<Value>) -> Request {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, "Bearer loopback");
    let body = if let Some(value) = value {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        Body::from(serde_json::to_vec(&value).expect("request JSON"))
    } else {
        Body::empty()
    };
    builder.body(body).expect("request")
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

async fn body_json(response: Response) -> Value {
    serde_json::from_slice(&body_bytes(response).await).expect("JSON response")
}

fn header_value(response: &Response, name: &str) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

#[tokio::test]
async fn local_docs_and_openapi_use_snapshots() {
    let gateway = app(local_config());
    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/openapi.json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get("x-robots-tag").is_none());
    let spec = body_json(response).await;
    assert_eq!(spec["openapi"], "3.1.0");
    assert_eq!(spec["externalDocs"]["url"], "https://gen.test/docs/llm.txt");
    for path in [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
        "/image/{prompt}",
        "/video/{prompt}",
        "/3d/{prompt}",
        "/audio/{text}",
        "/v1/images/generations",
        "/v1/images/edits",
        "/v1/audio/speech",
        "/alpha/audio/stem-separation",
        "/alpha/e2b/v2/sandboxes",
    ] {
        assert!(spec["paths"].get(path).is_some(), "path: {path}");
    }

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/docs/tag/image")
                .header(header::ACCEPT, "text/markdown")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert!(String::from_utf8(body_bytes(response).await)
        .expect("UTF-8")
        .contains("Image Generation"));

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/docs/polli-skill.md")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/docs/guides/byop")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        header_value(&response, header::LOCATION.as_str()).as_deref(),
        Some("/docs/tag/pollinations-pay")
    );

    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/docs/open-api/generate-schema?format=json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["openapi"], "3.1.0");
}

#[tokio::test]
async fn mcp_json_rpc_validates_and_forwards() {
    let upstream = spawn_upstream(
        MockResponse::json(json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true}}))
            .header("x-pollinations-mcp-cost", "secret"),
    )
    .await;
    let gateway = app(config(&upstream.url));
    let response = gateway
        .clone()
        .oneshot(json_request(
            "POST",
            "/mcp/pollinations",
            Some(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "listModels", "arguments": {}}
            })),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get("x-pollinations-mcp-cost").is_none());
    assert_eq!(body_json(response).await["result"]["ok"], true);
    {
        let captured = upstream.capture.0.lock().expect("capture lock");
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].uri, "/mcp/pollinations");
        assert_eq!(
            captured[0].authorization.as_deref(),
            Some("Bearer loopback")
        );
    }

    let response = gateway
        .clone()
        .oneshot(json_request("POST", "/mcp/pollinations", Some(json!([]))))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = gateway
        .clone()
        .oneshot(json_request(
            "POST",
            "/mcp/not-a-server",
            Some(json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = gateway
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp/pollinations")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#))
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);
}

#[tokio::test]
async fn media_routes_and_async_jobs_use_loopback_provider() {
    let id = "a".repeat(64);
    let upstream =
        spawn_upstream(MockResponse::json(json!({"id": id})).status(StatusCode::ACCEPTED)).await;
    let gateway = app(config(&upstream.url));
    let mut request = json_request(
        "POST",
        "/v1/images/generations?stream=true",
        Some(json!({"model": "test"})),
    );
    request.headers_mut().insert(
        "prefer",
        "wait=10, respond-async".parse().expect("Prefer value"),
    );
    let response = gateway.clone().oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert_eq!(
        header_value(&response, "preference-applied").as_deref(),
        Some("respond-async")
    );
    assert_eq!(header_value(&response, "retry-after").as_deref(), Some("5"));
    assert_eq!(
        header_value(&response, header::LOCATION.as_str()).as_deref(),
        Some(format!("https://gen.test/v1/jobs/{id}").as_str())
    );
    let body = body_json(response).await;
    assert_eq!(body["status"], "pending");
    assert_eq!(body["status_url"], format!("https://gen.test/v1/jobs/{id}"));
    {
        let captured = upstream.capture.0.lock().expect("capture lock");
        assert_eq!(captured[0].method, "POST");
        assert_eq!(captured[0].uri, "/v1/images/generations?stream=true");
        assert_eq!(captured[0].body, br#"{"model":"test"}"#);
    }

    let upstream = spawn_upstream(MockResponse::bytes(StatusCode::OK, b"media")).await;
    let gateway = app(config(&upstream.url));
    for (method, uri, body) in [
        ("GET", "/image/cat?model=test", None),
        ("GET", "/video/sunset?model=test", None),
        ("POST", "/3d/desk", Some(json!({"model": "test"}))),
        ("GET", "/audio/hello?model=test", None),
        (
            "POST",
            "/v1/audio/speech",
            Some(json!({"input": "hello", "model": "test"})),
        ),
    ] {
        let response = gateway
            .clone()
            .oneshot(json_request(method, uri, body))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK, "uri: {uri}");
        assert_eq!(body_bytes(response).await, b"media");
    }
    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured.len(), 5);
    assert_eq!(captured[2].uri, "/3d/desk");
    assert_eq!(captured[4].uri, "/v1/audio/speech");
}

#[tokio::test]
async fn jobs_and_e2b_routes_use_adapter_and_enforce_boundaries() {
    let id = "b".repeat(64);
    let upstream = spawn_upstream(MockResponse::json(json!({
        "status": "pending",
        "sandboxID": "sandbox-1"
    })))
    .await;
    let gateway = app(config(&upstream.url));
    let response = gateway
        .clone()
        .oneshot(json_request("GET", &format!("/v1/jobs/{id}"), None))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "cache-control").as_deref(),
        Some("private, no-store")
    );
    assert_eq!(header_value(&response, "retry-after").as_deref(), Some("5"));

    let mut result_request = json_request("GET", &format!("/v1/jobs/{id}/result"), None);
    result_request
        .headers_mut()
        .insert(header::RANGE, "bytes=0-3".parse().expect("range"));
    let response = gateway
        .clone()
        .oneshot(result_request)
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(&response, "vary").as_deref(),
        Some("Authorization")
    );

    let response = gateway
        .clone()
        .oneshot(json_request("GET", "/v1/jobs/not-a-job", None))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let response = gateway
        .clone()
        .oneshot(json_request(
            "POST",
            "/alpha/e2b/v2/sandboxes",
            Some(json!({"templateID": "pollinations"})),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let response = gateway
        .clone()
        .oneshot(json_request("GET", "/alpha/e2b/templates", None))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = gateway
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/alpha/e2b/sandboxes")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let captured = upstream.capture.0.lock().expect("capture lock");
    assert_eq!(captured.len(), 3);
    assert_eq!(captured[1].header("range"), Some("bytes=0-3"));
    assert_eq!(captured[2].uri, "/alpha/e2b/v2/sandboxes");
}

#[tokio::test]
async fn realtime_http_adapter_normalizes_default_model_and_key() {
    let upstream = spawn_upstream(MockResponse::json(json!({"ok": true}))).await;
    let gateway = app(config(&upstream.url));
    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/realtime?key=secret")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    {
        let captured = upstream.capture.0.lock().expect("capture lock");
        assert_eq!(captured.len(), 1);
        assert_eq!(
            captured[0].uri,
            "/v1/realtime?model=openai%2Fgpt-realtime-2.1"
        );
        assert_eq!(captured[0].authorization.as_deref(), Some("Bearer secret"));
    }

    let response = gateway
        .oneshot(json_request("GET", "/v1/realtime?model=not-a-model", None))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);
}

#[tokio::test]
async fn injected_adapter_handles_media_without_network() {
    let gateway = app_with_adapters(
        local_config(),
        Arc::new(StaticAdapter),
        Arc::new(StaticAdapter),
    );
    let response = gateway
        .oneshot(json_request(
            "POST",
            "/v1/images/generations",
            Some(json!({"model": "test"})),
        ))
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["method"], "POST");
    assert_eq!(body["path"], "/v1/images/generations");
}

#[tokio::test]
async fn realtime_websocket_upgrade_is_an_explicit_boundary() {
    let upstream = spawn_upstream(MockResponse::json(json!({"ok": true}))).await;
    let response = app(config(&upstream.url))
        .oneshot(
            Request::builder()
                .uri("/v1/realtime")
                .header(header::AUTHORIZATION, "Bearer loopback")
                .header(header::UPGRADE, "websocket")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(upstream.capture.0.lock().expect("capture lock").is_empty());
}

#[derive(Clone)]
struct SchemaAdapter {
    response: AdapterResponse,
    capture: Capture,
}

impl ProviderAdapter for SchemaAdapter {
    fn send(&self, request: AdapterRequest) -> AdapterFuture {
        let response = self.response.clone();
        let capture = self.capture.clone();
        Box::pin(async move {
            capture.0.lock().expect("capture lock").push(Captured {
                method: request.method.clone(),
                uri: request.path.clone(),
                authorization: request
                    .header(header::AUTHORIZATION.as_str())
                    .map(str::to_owned),
                headers: request.headers.clone(),
                body: request.body.clone(),
            });
            Ok(response)
        })
    }
}

/// Holds the provider call open until `notify_one` so tests can observe the
/// pending job state before the job completes.
#[derive(Clone)]
struct BlockingAdapter {
    release: Arc<Notify>,
    capture: Capture,
}

impl ProviderAdapter for BlockingAdapter {
    fn send(&self, request: AdapterRequest) -> AdapterFuture {
        let release = self.release.clone();
        let capture = self.capture.clone();
        Box::pin(async move {
            capture.0.lock().expect("capture lock").push(Captured {
                method: request.method.clone(),
                uri: request.path.clone(),
                authorization: request
                    .header(header::AUTHORIZATION.as_str())
                    .map(str::to_owned),
                headers: request.headers.clone(),
                body: request.body.clone(),
            });
            release.notified().await;
            Ok(AdapterResponse::new(200, b"media-bytes"))
        })
    }
}

fn authorized_request(method: &str, uri: &str, key: &str) -> Request {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .body(Body::empty())
        .expect("request")
}

fn async_submit_request(key: &str) -> Request {
    Request::builder()
        .method("POST")
        .uri("/v1/images/generations")
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("prefer", "respond-async")
        .body(Body::from(r#"{"prompt":"cat"}"#))
        .expect("request")
}

#[tokio::test]
async fn openapi_merges_only_injected_enter_and_media_schemas() {
    let enter = SchemaAdapter {
        response: AdapterResponse::json(
            200,
            json!({
                "openapi": "3.1.0",
                "paths": {
                    "/api/enter/quests": {"get": {"summary": "Enter quests"}},
                    "/v1/chat/completions": {"post": {"summary": "Must not replace Gen"}}
                },
                "components": {"schemas": {"EnterQuest": {"type": "object"}}}
            }),
        ),
        capture: Capture::default(),
    };
    let media = SchemaAdapter {
        response: AdapterResponse::json(
            200,
            json!({
                "paths": {"/media/extra": {"post": {"summary": "Media extra"}}},
                "components": {"schemas": {"MediaExtra": {"type": "object"}}}
            }),
        ),
        capture: Capture::default(),
    };
    let gateway = app_with_extensions(
        local_config(),
        Arc::new(StaticAdapter),
        Arc::new(enter.clone()),
        Extensions {
            merge_schema: true,
            media_schema_adapter: Some(Arc::new(media.clone())),
            job_store: None,
            realtime_adapter: None,
        },
    );
    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/openapi.json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let spec = body_json(response).await;
    assert_eq!(
        spec["x-schema-sources"],
        json!({"gen": true, "enter": true, "media": true})
    );
    assert_eq!(
        spec["paths"]["/api/enter/quests"]["get"]["summary"],
        "Enter quests"
    );
    assert_eq!(
        spec["paths"]["/media/extra"]["post"]["summary"],
        "Media extra"
    );
    // Gen-owned operations are never replaced by remote schemas.
    assert_eq!(
        spec["paths"]["/v1/chat/completions"]["post"]["summary"],
        "Generate text"
    );
    assert!(spec["components"]["schemas"].get("EnterQuest").is_some());
    assert!(spec["components"]["schemas"].get("MediaExtra").is_some());
    assert_eq!(
        enter.capture.0.lock().expect("capture lock")[0].uri,
        "/api/docs/open-api/generate-schema"
    );
    assert_eq!(
        media.capture.0.lock().expect("capture lock")[0].uri,
        "/openapi.json"
    );
}

#[tokio::test]
async fn openapi_schema_merge_failures_fall_back_per_source() {
    let enter = SchemaAdapter {
        response: AdapterResponse::json(500, json!({"error": "unavailable"})),
        capture: Capture::default(),
    };
    let media = SchemaAdapter {
        response: AdapterResponse::new(200, b"not json"),
        capture: Capture::default(),
    };
    let gateway = app_with_extensions(
        local_config(),
        Arc::new(StaticAdapter),
        Arc::new(enter),
        Extensions {
            merge_schema: true,
            media_schema_adapter: Some(Arc::new(media)),
            job_store: None,
            realtime_adapter: None,
        },
    );
    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/openapi.json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let spec = body_json(response).await;
    assert_eq!(
        spec["x-schema-sources"],
        json!({"gen": true, "enter": false, "media": false})
    );
    assert!(spec["paths"].get("/v1/chat/completions").is_some());
    assert!(spec["paths"].get("/api/enter/quests").is_none());

    // The default app never merges remote schemas.
    let response = app(local_config())
        .oneshot(
            Request::builder()
                .uri("/openapi.json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let spec = body_json(response).await;
    assert_eq!(
        spec["x-schema-sources"],
        json!({"gen": true, "enter": false, "media": false})
    );
}

#[tokio::test]
async fn local_job_store_runs_async_media_jobs_with_owner_scoping() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let release = Arc::new(Notify::new());
        let gen = BlockingAdapter {
            release: release.clone(),
            capture: Capture::default(),
        };
        let gateway = app_with_adapters(
            local_config(),
            Arc::new(gen.clone()),
            Arc::new(StaticAdapter),
        );

        let response = gateway
            .clone()
            .oneshot(async_submit_request("owner-one"))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        assert_eq!(
            header_value(&response, "preference-applied").as_deref(),
            Some("respond-async")
        );
        assert_eq!(header_value(&response, "retry-after").as_deref(), Some("5"));
        let location = header_value(&response, header::LOCATION.as_str()).expect("location header");
        let id = location.rsplit('/').next().expect("job id").to_owned();
        assert_eq!(id.len(), 64);
        assert!(id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
        assert_eq!(body_json(response).await["status"], "pending");

        // Wait until the provider call is actually in flight.
        for _ in 0..100 {
            if gen.capture.0.lock().expect("capture lock").len() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(gen.capture.0.lock().expect("capture lock").len(), 1);

        // An identical same-owner submission deduplicates to the same job and
        // does not trigger a second provider call.
        let response = gateway
            .clone()
            .oneshot(async_submit_request("owner-one"))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        assert_eq!(
            header_value(&response, header::LOCATION.as_str()).as_deref(),
            Some(location.as_str())
        );
        body_bytes(response).await;
        assert_eq!(gen.capture.0.lock().expect("capture lock").len(), 1);

        // Other owners cannot observe the job or its result.
        let response = gateway
            .clone()
            .oneshot(authorized_request(
                "GET",
                &format!("/v1/jobs/{id}"),
                "owner-two",
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = gateway
            .clone()
            .oneshot(authorized_request(
                "GET",
                &format!("/v1/jobs/{id}/result"),
                "owner-two",
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        release.notify_one();
        let mut succeeded = false;
        for _ in 0..100 {
            let response = gateway
                .clone()
                .oneshot(authorized_request(
                    "GET",
                    &format!("/v1/jobs/{id}"),
                    "owner-one",
                ))
                .await
                .expect("response");
            assert_eq!(response.status(), StatusCode::OK);
            let record = body_json(response).await;
            if record["status"] == "succeeded" {
                assert!(record["result_url"]
                    .as_str()
                    .expect("result url")
                    .ends_with(&format!("/v1/jobs/{id}/result")));
                succeeded = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(succeeded, "job should reach succeeded state");

        // Stored results support full downloads, ranges, HEAD, and cache hits.
        let response = gateway
            .clone()
            .oneshot(authorized_request(
                "GET",
                &format!("/v1/jobs/{id}/result"),
                "owner-one",
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_value(&response, "cache-control").as_deref(),
            Some("private, no-store")
        );
        assert_eq!(
            header_value(&response, "vary").as_deref(),
            Some("Authorization")
        );
        assert_eq!(
            header_value(&response, "accept-ranges").as_deref(),
            Some("bytes")
        );
        assert_eq!(body_bytes(response).await, b"media-bytes");

        let mut range_request =
            authorized_request("GET", &format!("/v1/jobs/{id}/result"), "owner-one");
        range_request
            .headers_mut()
            .insert(header::RANGE, "bytes=0-3".parse().expect("range"));
        let response = gateway
            .clone()
            .oneshot(range_request)
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header_value(&response, "content-range").as_deref(),
            Some("bytes 0-3/11")
        );
        assert_eq!(body_bytes(response).await, b"medi");

        let response = gateway
            .clone()
            .oneshot(authorized_request(
                "HEAD",
                &format!("/v1/jobs/{id}/result"),
                "owner-one",
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_value(&response, "content-length").as_deref(),
            Some("11")
        );
        assert!(body_bytes(response).await.is_empty());

        let mut invalid_range =
            authorized_request("GET", &format!("/v1/jobs/{id}/result"), "owner-one");
        invalid_range
            .headers_mut()
            .insert(header::RANGE, "bytes=20-".parse().expect("range"));
        let response = gateway
            .clone()
            .oneshot(invalid_range)
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            header_value(&response, "content-range").as_deref(),
            Some("bytes */11")
        );

        // Once completed, an identical submission is served from the cache.
        let response = gateway
            .clone()
            .oneshot(async_submit_request("owner-one"))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header_value(&response, "x-cache").as_deref(), Some("HIT"));
        assert_eq!(body_bytes(response).await, b"media-bytes");
        assert_eq!(gen.capture.0.lock().expect("capture lock").len(), 1);
    })
    .await
    .expect("test timed out");
}

#[tokio::test]
async fn realtime_websocket_upgrade_uses_loopback_adapter() {
    let gateway = app_with_extensions(
        local_config(),
        Arc::new(StaticAdapter),
        Arc::new(StaticAdapter),
        Extensions {
            merge_schema: false,
            media_schema_adapter: None,
            job_store: None,
            realtime_adapter: Some(Arc::new(LoopbackWebSocketAdapter)),
        },
    );
    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/realtime")
                .header(header::AUTHORIZATION, "Bearer loopback")
                .header(header::CONNECTION, "Upgrade")
                .header(header::UPGRADE, "websocket")
                .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
                .header("sec-websocket-version", "13")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
    assert_eq!(
        header_value(&response, "sec-websocket-accept").as_deref(),
        Some("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    );
    assert_eq!(
        header_value(&response, "upgrade").as_deref(),
        Some("websocket")
    );
    assert_eq!(
        header_value(&response, "connection").as_deref(),
        Some("Upgrade")
    );

    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/v1/realtime")
                .header(header::AUTHORIZATION, "Bearer loopback")
                .header(header::UPGRADE, "websocket")
                .header("sec-websocket-version", "13")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn docs_serve_local_svg_assets_and_reference_logo() {
    let gateway = app(local_config());
    for path in ["/docs/logo.svg", "/docs/mark.svg"] {
        let response = gateway
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK, "path: {path}");
        assert_eq!(
            header_value(&response, header::CONTENT_TYPE.as_str()).as_deref(),
            Some("image/svg+xml")
        );
        let body = body_bytes(response).await;
        assert!(
            String::from_utf8_lossy(&body).contains("<svg"),
            "path: {path}"
        );
    }

    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/docs")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let html = String::from_utf8(body_bytes(response).await).expect("UTF-8");
    assert!(html.contains("/docs/logo.svg"));
}
