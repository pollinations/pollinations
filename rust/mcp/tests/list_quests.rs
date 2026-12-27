use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    list_quests_definition, ContentBlock, Dispatcher, GatewayAdapter, GatewayRequest,
    GatewayResponse, HttpAdapter, HttpRequest, ListQuestsHandler, RequestContext, StatelessHttp,
    ToolError, ToolHandler, DEFAULT_API_BASE_URL,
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

fn handler(gateway: &Arc<MockGateway>) -> ListQuestsHandler {
    ListQuestsHandler::new(gateway.clone(), DEFAULT_API_BASE_URL)
}

fn list_quests_request(token: &str, include_arguments: bool) -> HttpRequest {
    let params = if include_arguments {
        json!({ "name": "listQuests", "arguments": {} })
    } else {
        json!({ "name": "listQuests" })
    };
    HttpRequest::new(
        "POST",
        "/",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": params
        })
        .to_string(),
    )
    .with_header("Authorization", format!("Bearer {token}"))
    .with_header("Content-Type", "application/json")
}

#[test]
fn list_quests_shapes_fixed_request_and_preserves_response() {
    let payload = json!({ "quests": [{ "id": "quest-1", "claimed": false }] });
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
    assert_eq!(
        requests[0].url,
        "https://gen.pollinations.ai/account/quests"
    );
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    drop(requests);

    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), payload);
}

#[test]
fn list_quests_requires_api_key_and_rejects_invalid_arguments() {
    let gateway = Arc::new(MockGateway::new(Vec::new()));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let missing_key = handler
        .handle(&json!({}), &RequestContext::default())
        .unwrap_err();
    assert_eq!(
        missing_key.message(),
        "API key required. Send it as an Authorization bearer token. Get your key at https://enter.pollinations.ai/keys"
    );
    let invalid_arguments = handler.handle(&json!([]), &context).unwrap_err();
    assert_eq!(
        invalid_arguments.message(),
        "Tool arguments must be a JSON object"
    );
    assert!(gateway.requests.lock().unwrap().is_empty());
}

#[test]
fn list_quests_passes_through_api_permission_errors() {
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(
        403,
        json!({ "error": { "message": "API key missing 'account:usage' permission" } }),
    )]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let error = handler.handle(&json!({}), &context).unwrap_err();
    assert_eq!(
        error.message(),
        "API key missing 'account:usage' permission"
    );
}

#[test]
fn list_quests_http_requests_default_missing_arguments_and_isolate_tokens() {
    let gateway = Arc::new(MockGateway::new(vec![
        GatewayResponse::json(200, json!({ "quests": [{ "id": "first" }] })),
        GatewayResponse::json(200, json!({ "quests": [{ "id": "second" }] })),
    ]));
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(list_quests_definition(), handler(&gateway))
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    for (token, id, include_arguments) in
        [("pk_first", "first", false), ("sk_second", "second", true)]
    {
        let response = HttpAdapter::handle(&http, list_quests_request(token, include_arguments));
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_str(&response.body).unwrap();
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        assert_eq!(payload["quests"][0]["id"], id);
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
        .all(|request| request.url == "https://gen.pollinations.ai/account/quests"));
}
