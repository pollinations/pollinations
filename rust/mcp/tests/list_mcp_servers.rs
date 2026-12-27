use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    list_mcp_servers_definition, ContentBlock, Dispatcher, GatewayAdapter, GatewayRequest,
    GatewayResponse, HttpAdapter, HttpRequest, ListMcpServersHandler, RequestContext,
    StatelessHttp, ToolError, ToolHandler, DEFAULT_API_BASE_URL,
};
use serde_json::{json, Value};

struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
}

impl MockGateway {
    fn new(responses: Vec<GatewayResponse>) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(VecDeque::from(responses)),
        }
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

fn handler(gateway: &Arc<MockGateway>) -> ListMcpServersHandler {
    ListMcpServersHandler::new(gateway.clone(), DEFAULT_API_BASE_URL)
}

fn list_mcp_servers_request(token: &str) -> HttpRequest {
    HttpRequest::new(
        "POST",
        "/",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "listMcpServers", "arguments": {} }
        })
        .to_string(),
    )
    .with_header("Authorization", format!("Bearer {token}"))
    .with_header("Content-Type", "application/json")
}

#[test]
fn list_mcp_servers_shapes_request_and_preserves_response() {
    let payload = json!({ "data": [{ "id": "ffmpeg", "name": "FFmpeg" }] });
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(
        200,
        payload.clone(),
    )]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let result = handler.handle(&json!({}), &context).unwrap();
    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].url, "https://gen.pollinations.ai/mcp");
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    drop(requests);

    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), payload);
}

#[test]
fn list_mcp_servers_rejects_non_object_arguments_before_gateway() {
    let gateway = Arc::new(MockGateway::new(Vec::new()));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let error = handler.handle(&json!([]), &context).unwrap_err();
    assert_eq!(error.message(), "Tool arguments must be a JSON object");
    assert!(gateway.requests.lock().unwrap().is_empty());
}

#[test]
fn list_mcp_servers_maps_gateway_errors() {
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(
        403,
        json!({ "error": { "message": "Account is banned" } }),
    )]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let error = handler.handle(&json!({}), &context).unwrap_err();
    assert_eq!(error.message(), "Account is banned");
}

#[test]
fn list_mcp_servers_http_requests_isolate_bearer_tokens() {
    let gateway = Arc::new(MockGateway::new(vec![
        GatewayResponse::json(200, json!({ "data": [{ "id": "first" }] })),
        GatewayResponse::json(200, json!({ "data": [{ "id": "second" }] })),
    ]));
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(list_mcp_servers_definition(), handler(&gateway))
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    for (token, id) in [("pk_first", "first"), ("sk_second", "second")] {
        let response = HttpAdapter::handle(&http, list_mcp_servers_request(token));
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_str(&response.body).unwrap();
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        assert_eq!(payload["data"][0]["id"], id);
    }

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].header("authorization"), Some("Bearer pk_first"));
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk_second")
    );
    assert!(requests
        .iter()
        .all(|request| request.url == "https://gen.pollinations.ai/mcp"));
}
