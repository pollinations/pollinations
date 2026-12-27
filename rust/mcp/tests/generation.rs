use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    build_dispatcher, create_embeddings_definition, generate_text_definition,
    CreateEmbeddingsHandler, Dispatcher, GatewayAdapter, GatewayRequest, GatewayResponse,
    GenerateImageHandler, GenerateTextHandler, GenerateVideoHandler, HttpRequest,
    ListModelsHandler, RequestContext, StatelessHttp, ToolError, ToolHandler,
};
use serde_json::{json, Value};
use url::Url;

#[derive(Default)]
struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
}

impl MockGateway {
    fn with_responses(responses: Vec<GatewayResponse>) -> Arc<Self> {
        Arc::new(Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(VecDeque::from(responses)),
        })
    }
}

impl GatewayAdapter for MockGateway {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.requests.lock().unwrap().push(request);
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("mock response missing"))
    }
}

fn context() -> RequestContext {
    RequestContext::from_token("sk_test")
}

#[test]
fn discovery_and_embeddings_shape_requests_and_preserve_auth() {
    let gateway = MockGateway::with_responses(vec![
        GatewayResponse::json(200, json!([{ "name": "speech-test" }])),
        GatewayResponse::json(200, json!({ "data": [{ "embedding": [0.5] }] })),
    ]);
    let list = ListModelsHandler::new(gateway.clone(), "http://loopback");
    let result = list
        .handle(
            &json!({
                "type": "audio",
                "community": false,
                "capabilities": ["tool_calling", "reasoning"],
                "limit": 5
            }),
            &context(),
        )
        .unwrap();
    assert!(result.content[0].text().contains("speech-test"));
    let embeddings = CreateEmbeddingsHandler::new(gateway.clone(), "http://loopback");
    embeddings
        .handle(&json!({ "input": "hello" }), &context())
        .unwrap();

    let requests = gateway.requests.lock().unwrap();
    let list_url = Url::parse(&requests[0].url).unwrap();
    assert_eq!(list_url.path(), "/audio/models");
    let query = list_url
        .query_pairs()
        .into_owned()
        .collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(query["community"], "false");
    assert_eq!(query["capabilities"], "tool_calling,reasoning");
    assert_eq!(query["limit"], "5");
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    assert_eq!(requests[1].method, "POST");
    assert_eq!(
        serde_json::from_slice::<Value>(requests[1].body.as_ref().unwrap()).unwrap(),
        json!({ "input": "hello" })
    );
}

#[test]
fn text_generation_supports_buffered_and_sse_calls() {
    let gateway = MockGateway::with_responses(vec![
        GatewayResponse::json(
            200,
            json!({
                "model": "openai",
                "choices": [{
                    "message": { "role": "assistant", "content": "hello" },
                    "finish_reason": "stop"
                }],
                "usage": { "completion_tokens": 1 }
            }),
        ),
        GatewayResponse::new(200, "data: {\"text\":\"hello\"}\n\ndata: [DONE]\n\n"),
    ]);
    let handler = GenerateTextHandler::new(gateway.clone(), "http://loopback");
    let arguments = json!({
        "model": "openai",
        "unknown": "drop",
        "messages": [
            { "role": "user", "content": "hi" },
            { "role": "assistant", "content": null }
        ]
    });
    let result = handler.handle(&arguments, &context()).unwrap();
    assert_eq!(result.content[0].text(), "hello");
    let mut stream = handler.handle_streaming(&arguments, &context()).unwrap();
    assert_eq!(stream.next().unwrap().unwrap().data, "{\"text\":\"hello\"}");
    assert_eq!(stream.next().unwrap().unwrap().data, "[DONE]");
    assert!(stream.next().is_none());

    let requests = gateway.requests.lock().unwrap();
    let body: Value = serde_json::from_slice(requests[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(body["model"], "openai");
    assert!(body["messages"][1]["content"].is_null());
    assert!(body.get("stream").is_none());
    assert!(body.get("unknown").is_none());
    let stream_body: Value = serde_json::from_slice(requests[1].body.as_ref().unwrap()).unwrap();
    assert_eq!(stream_body["stream"], true);
}

#[test]
fn image_and_video_return_resource_links_without_downloading_media() {
    let mut video_response = GatewayResponse::new(200, "");
    video_response
        .headers
        .insert("Content-Type".to_owned(), "video/mp4".to_owned());
    video_response.headers.insert(
        "Link".to_owned(),
        "<https://media.example/video>; rel=\"enclosure\"".to_owned(),
    );
    let gateway = MockGateway::with_responses(vec![
        GatewayResponse::json(
            200,
            json!({ "data": [{ "url": "https://media.example/image", "media_type": "image/png" }] }),
        ),
        video_response,
    ]);
    let image = GenerateImageHandler::new(gateway.clone(), "http://loopback");
    let image_result = image
        .handle(&json!({ "prompt": "a bee", "async": true }), &context())
        .unwrap();
    assert_eq!(image_result.content[0].uri(), "https://media.example/image");
    let video = GenerateVideoHandler::new(gateway.clone(), "http://loopback");
    let video_result = video
        .handle(&json!({ "prompt": "a bee" }), &context())
        .unwrap();
    assert_eq!(video_result.content[0].uri(), "https://media.example/video");

    let requests = gateway.requests.lock().unwrap();
    let image_body: Value = serde_json::from_slice(requests[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(image_body["response_format"], "url");
    assert!(requests[0].header("prefer").is_some());
    assert!(requests[1].url.contains("/video/a%20bee?model=veo"));
}

#[test]
fn stateless_http_streaming_preserves_the_json_rpc_envelope() {
    let http = StatelessHttp::new(Dispatcher::new());
    let request = HttpRequest::new(
        "POST",
        "/",
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string(),
    )
    .with_header("Authorization", "Bearer sk_test");
    let mut response = http.handle_streaming(request).unwrap();
    let event = response.next().unwrap().unwrap();
    let body: Value = serde_json::from_str(&event.data).unwrap();
    assert_eq!(body["jsonrpc"], "2.0");
    assert_eq!(body["id"], 1);
    assert!(body["result"]["tools"].is_array());
    assert!(response.next().is_none());
}

#[test]
fn factory_lists_non_credential_tools_only() {
    let gateway = MockGateway::with_responses(Vec::new());
    let dispatcher = build_dispatcher(gateway, "http://loopback");
    let names = dispatcher
        .definitions()
        .into_iter()
        .map(|definition| definition.name)
        .collect::<Vec<_>>();
    assert!(names.contains(&"generateText".to_owned()));
    assert!(names.contains(&"listModels".to_owned()));
    assert!(names.contains(&"getGenerationJob".to_owned()));
    assert!(!names.contains(&"createKey".to_owned()));
    assert!(!names.contains(&"revokeKey".to_owned()));
    assert_eq!(names.len(), 24);
    assert_eq!(generate_text_definition().name, "generateText");
    assert_eq!(create_embeddings_definition().name, "createEmbeddings");
}

trait ContentExt {
    fn text(&self) -> &str;
    fn uri(&self) -> &str;
}

impl ContentExt for pollinations_mcp::ContentBlock {
    fn text(&self) -> &str {
        match self {
            Self::Text { text } => text,
            _ => panic!("expected text block"),
        }
    }

    fn uri(&self) -> &str {
        match self {
            Self::ResourceLink { uri, .. } => uri,
            _ => panic!("expected resource link"),
        }
    }
}
