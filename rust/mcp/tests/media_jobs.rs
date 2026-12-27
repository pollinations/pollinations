use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    GatewayAdapter, GatewayRequest, GatewayResponse, Generate3DHandler, GenerateAudioHandler,
    GetGenerationJobHandler, RequestContext, ToolError, ToolHandler,
};
use serde_json::json;

#[derive(Default)]
struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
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

fn media_response(content_type: &str, url: &str) -> GatewayResponse {
    let mut response = GatewayResponse::new(200, "");
    response
        .headers
        .insert("Content-Type".to_owned(), content_type.to_owned());
    response
        .headers
        .insert("Link".to_owned(), format!("<{url}>; rel=\"enclosure\""));
    response
}

#[test]
fn audio_and_3d_handlers_use_their_routes_and_links() {
    let gateway = Arc::new(MockGateway {
        requests: Mutex::new(Vec::new()),
        responses: Mutex::new(VecDeque::from(vec![
            media_response("audio/mpeg", "https://media.example/audio"),
            media_response("model/gltf-binary", "https://media.example/model"),
        ])),
    });
    let context = RequestContext::from_token("sk_test");
    let audio = GenerateAudioHandler::new(gateway.clone(), "http://loopback");
    let audio_result = audio
        .handle(&json!({ "text": "hello", "model": "speech" }), &context)
        .unwrap();
    assert!(matches!(
        &audio_result.content[0],
        pollinations_mcp::ContentBlock::ResourceLink { uri, .. }
            if uri == "https://media.example/audio"
    ));
    let model = Generate3DHandler::new(gateway.clone(), "http://loopback");
    let model_result = model
        .handle(&json!({ "prompt": "a bee" }), &context)
        .unwrap();
    assert!(matches!(
        &model_result.content[0],
        pollinations_mcp::ContentBlock::ResourceLink { uri, .. }
            if uri == "https://media.example/model"
    ));
    let requests = gateway.requests.lock().unwrap();
    assert!(requests[0].url.contains("/audio/hello?model=speech"));
    assert!(requests[1].url.contains("/3d/a%20bee"));
}

#[test]
fn generation_jobs_poll_and_fetch_the_result_link() {
    let id = "a".repeat(64);
    let gateway = Arc::new(MockGateway {
        requests: Mutex::new(Vec::new()),
        responses: Mutex::new(VecDeque::from(vec![
            GatewayResponse::json(200, json!({ "status": "pending" })),
            GatewayResponse::json(
                200,
                json!({ "status": "succeeded", "result_url": "http://loopback/result" }),
            ),
            media_response("image/png", "https://media.example/job"),
        ])),
    });
    let handler = GetGenerationJobHandler::new(gateway.clone(), "http://loopback");
    let context = RequestContext::from_token("sk_test");
    let pending = handler
        .handle(&json!({ "id": id.clone() }), &context)
        .unwrap();
    assert!(pending.content[0].text().contains("pending"));
    let succeeded = handler
        .handle(&json!({ "id": id.clone() }), &context)
        .unwrap();
    assert!(matches!(
        &succeeded.content[0],
        pollinations_mcp::ContentBlock::ResourceLink { uri, .. }
            if uri == "https://media.example/job"
    ));
    let requests = gateway.requests.lock().unwrap();
    assert!(requests[0].url.ends_with(&format!("/v1/jobs/{id}")));
    assert_eq!(requests[2].url, "http://loopback/result");
    assert!(requests
        .iter()
        .all(|request| { request.header("authorization") == Some("Bearer sk_test") }));
}

#[test]
fn job_ids_are_lowercase_hex_and_required() {
    let gateway = Arc::new(MockGateway::default());
    let handler = GetGenerationJobHandler::new(gateway.clone(), "http://loopback");
    let error = handler
        .handle(
            &json!({ "id": "A".repeat(64) }),
            &RequestContext::from_token("sk_test"),
        )
        .unwrap_err();
    assert!(error.message().contains("64-character"));
    assert!(gateway.requests.lock().unwrap().is_empty());
}

trait ContentExt {
    fn text(&self) -> &str;
}

impl ContentExt for pollinations_mcp::ContentBlock {
    fn text(&self) -> &str {
        match self {
            Self::Text { text } => text,
            _ => panic!("expected text block"),
        }
    }
}
