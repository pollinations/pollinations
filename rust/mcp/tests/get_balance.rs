use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    get_balance_definition, ContentBlock, Dispatcher, GatewayAdapter, GatewayRequest,
    GatewayResponse, GetBalanceHandler, HttpAdapter, HttpRequest, RequestContext, StatelessHttp,
    ToolError, ToolHandler, BALANCE_NOTE, DEFAULT_API_BASE_URL,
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

fn handler(gateway: &Arc<MockGateway>) -> GetBalanceHandler {
    GetBalanceHandler::new(gateway.clone(), DEFAULT_API_BASE_URL)
}

fn get_balance_request(token: &str, include_arguments: bool) -> HttpRequest {
    let params = if include_arguments {
        json!({ "name": "getBalance", "arguments": {} })
    } else {
        json!({ "name": "getBalance" })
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
fn get_balance_shapes_fixed_request_and_maps_response_exactly() {
    let account_balance = json!({ "total": 12, "tier": 12, "paid": 0 });
    let payload = json!({ "balance": 12, "accountBalance": account_balance.clone() });
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(200, payload)]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let result = handler.handle(&json!({}), &context).unwrap();
    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(
        requests[0].url,
        "https://gen.pollinations.ai/account/balance"
    );
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    drop(requests);

    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    let mapped: Value = serde_json::from_str(text).unwrap();
    assert_eq!(
        mapped,
        json!({ "pollen": 12, "accountBalance": account_balance, "note": BALANCE_NOTE })
    );
}

#[test]
fn get_balance_omits_missing_account_balance() {
    let gateway = Arc::new(MockGateway::new(vec![GatewayResponse::json(
        200,
        json!({ "balance": 5 }),
    )]));
    let handler = handler(&gateway);
    let context = RequestContext::from_token("sk_test");

    let result = handler.handle(&json!({}), &context).unwrap();
    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    let mapped: Value = serde_json::from_str(text).unwrap();
    assert_eq!(mapped, json!({ "pollen": 5, "note": BALANCE_NOTE }));
    assert!(mapped.get("accountBalance").is_none());
}

#[test]
fn get_balance_requires_api_key_and_rejects_invalid_arguments() {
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
fn get_balance_passes_through_api_permission_errors() {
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
fn get_balance_http_requests_default_arguments_and_isolate_tokens() {
    let gateway = Arc::new(MockGateway::new(vec![
        GatewayResponse::json(200, json!({ "balance": 1 })),
        GatewayResponse::json(200, json!({ "balance": 2 })),
    ]));
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(get_balance_definition(), handler(&gateway))
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    for (token, balance, include_arguments) in [("pk_first", 1, false), ("sk_second", 2, true)] {
        let response = HttpAdapter::handle(&http, get_balance_request(token, include_arguments));
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_str(&response.body).unwrap();
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        let mapped: Value = serde_json::from_str(text).unwrap();
        assert_eq!(mapped["pollen"], balance);
        assert_eq!(mapped["note"], BALANCE_NOTE);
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
        .all(|request| request.url == "https://gen.pollinations.ai/account/balance"));
}
