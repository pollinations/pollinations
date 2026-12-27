use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    get_usage_definition, ContentBlock, Dispatcher, GatewayAdapter, GatewayRequest,
    GatewayResponse, GetUsageHandler, HttpAdapter, HttpRequest, RequestContext, StatelessHttp,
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

fn handler(gateway: &Arc<MockGateway>) -> GetUsageHandler {
    GetUsageHandler::new(gateway.clone(), DEFAULT_API_BASE_URL)
}

fn get_usage_request(token: &str, params: Value) -> HttpRequest {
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
fn get_usage_history_shapes_query_and_preserves_response() {
    let payload = json!({ "requests": [{ "id": "request-1" }] });
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(
        200,
        payload.clone(),
    )]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let result = handler
        .handle(
            &json!({
                "daily": false,
                "days": 7,
                "limit": 5,
                "model": ["openai", "flux"],
                "key": ["k1", "k2"]
            }),
            &context,
        )
        .unwrap();
    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(
        requests[0].url,
        "https://gen.pollinations.ai/account/usage?days=7&limit=5&models=openai%2Cflux&api_key_ids=k1%2Ck2"
    );
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    drop(requests);

    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), payload);
}

#[test]
fn get_usage_daily_and_default_urls_match_contract() {
    let gateway = Arc::new(MockGateway::new(vec![
        GatewayResponse::json(200, json!({})),
        GatewayResponse::json(200, json!({})),
        GatewayResponse::json(200, json!({})),
    ]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    handler
        .handle(
            &json!({
                "daily": true,
                "days": 14,
                "limit": 99,
                "model": ["ignored"],
                "key": ["k1", "k2"]
            }),
            &context,
        )
        .unwrap();
    handler.handle(&json!({}), &context).unwrap();
    handler.handle(&json!({ "daily": true }), &context).unwrap();

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].url,
        "https://gen.pollinations.ai/account/usage/daily?days=14&api_key_ids=k1%2Ck2"
    );
    assert_eq!(
        requests[1].url,
        "https://gen.pollinations.ai/account/usage?limit=20"
    );
    assert_eq!(
        requests[2].url,
        "https://gen.pollinations.ai/account/usage/daily"
    );
}

#[test]
fn get_usage_rejects_invalid_arguments_and_missing_key_before_gateway() {
    let gateway = Arc::new(MockGateway::new(Vec::new()));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");
    let invalid_arguments = [
        json!([]),
        json!({ "daily": "true" }),
        json!({ "days": 0 }),
        json!({ "days": 91 }),
        json!({ "days": 1.5 }),
        json!({ "limit": 0 }),
        json!({ "limit": 1.5 }),
        json!({ "daily": true, "limit": 0 }),
        json!({ "model": "openai" }),
        json!({ "model": [1] }),
        json!({ "daily": true, "model": [1] }),
        json!({ "key": [null] }),
    ];

    for arguments in invalid_arguments {
        assert!(handler.handle(&arguments, &context).is_err());
    }
    let missing_key = handler
        .handle(&json!({}), &RequestContext::default())
        .unwrap_err();
    assert_eq!(
        missing_key.message(),
        "API key required. Send it as an Authorization bearer token. Get your key at https://enter.pollinations.ai/keys"
    );
    assert!(gateway.requests.lock().unwrap().is_empty());
}

#[test]
fn get_usage_passes_through_api_permission_errors() {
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
fn get_usage_http_requests_default_arguments_and_isolate_tokens() {
    let gateway = Arc::new(MockGateway::new(vec![
        GatewayResponse::json(200, json!({ "requests": [{ "id": "first" }] })),
        GatewayResponse::json(200, json!({ "requests": [{ "id": "second" }] })),
    ]));
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(get_usage_definition(), handler(&gateway))
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    let first = HttpAdapter::handle(
        &http,
        get_usage_request("pk_first", json!({ "name": "getUsage", "arguments": {} })),
    );
    assert_eq!(first.status, 200);
    let second = HttpAdapter::handle(
        &http,
        get_usage_request("sk_second", json!({ "name": "getUsage" })),
    );
    assert_eq!(second.status, 200);

    for (response, id) in [(first, "first"), (second, "second")] {
        let body: Value = serde_json::from_str(&response.body).unwrap();
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        assert_eq!(payload["requests"][0]["id"], id);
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
        .all(|request| request.url == "https://gen.pollinations.ai/account/usage?limit=20"));
}
