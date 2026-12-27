use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    create_key_definition, revoke_key_definition, ContentBlock, CreateKeyHandler, Dispatcher,
    GatewayAdapter, GatewayRequest, GatewayResponse, HttpAdapter, HttpRequest, RequestContext,
    RevokeKeyHandler, StatelessHttp, ToolError, ToolHandler, ToolResult,
};
use serde_json::{json, Value};

const BASE_URL: &str = "http://127.0.0.1";

#[derive(Default)]
struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
}

impl MockGateway {
    fn new(responses: Vec<GatewayResponse>) -> Arc<Self> {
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
            .unwrap_or_else(|| GatewayResponse::json(200, json!({}))))
    }
}

fn create_handler(gateway: &Arc<MockGateway>) -> CreateKeyHandler {
    CreateKeyHandler::new(gateway.clone(), BASE_URL)
}

fn revoke_handler(gateway: &Arc<MockGateway>) -> RevokeKeyHandler {
    RevokeKeyHandler::new(gateway.clone(), BASE_URL)
}

fn result_payload(result: &ToolResult) -> Value {
    let ContentBlock::Text { text } = &result.content[0] else {
        panic!("expected text content");
    };
    serde_json::from_str(text).unwrap()
}

fn key_request(token: &str, tool: &str, arguments: Value) -> HttpRequest {
    HttpRequest::new(
        "POST",
        "/",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": arguments }
        })
        .to_string(),
    )
    .with_header("Authorization", format!("Bearer {token}"))
    .with_header("Content-Type", "application/json")
}

#[test]
fn create_key_shapes_fixed_request_and_preserves_response() {
    let payload = json!({ "key": "mock-only-key", "id": "key-1" });
    let gateway = MockGateway::new(vec![
        GatewayResponse::json(200, payload.clone()),
        GatewayResponse::json(200, json!({ "ok": true })),
    ]);
    let handler = create_handler(&gateway);
    let context = RequestContext::from_token("sk_test");
    let result = handler
        .handle(
            &json!({
                "name": "bot",
                "type": "publishable",
                "expiresIn": 3600,
                "models": ["openai"],
                "budget": 0,
                "permissions": ["usage"],
                "questPollenOnly": true,
                "redirectUri": ["http://127.0.0.1/cb"],
                "earnings": true,
                "unknown": "not-forwarded"
            }),
            &context,
        )
        .unwrap();
    assert_eq!(result_payload(&result), payload);

    handler
        .handle(&json!({ "name": "minimal" }), &context)
        .unwrap();

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].url, "http://127.0.0.1/account/keys");
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    assert_eq!(requests[0].header("content-type"), Some("application/json"));
    let body: Value = serde_json::from_slice(requests[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(
        body,
        json!({
            "name": "bot",
            "type": "publishable",
            "expiresIn": 3600,
            "allowedModels": ["openai"],
            "pollenBudget": 0,
            "accountPermissions": ["usage"],
            "questPollenOnly": true,
            "redirectUris": ["http://127.0.0.1/cb"],
            "earningsEnabled": true
        })
    );
    let minimal: Value = serde_json::from_slice(requests[1].body.as_ref().unwrap()).unwrap();
    assert_eq!(minimal, json!({ "name": "minimal" }));
}

#[test]
fn revoke_key_shapes_encoded_delete_and_preserves_response() {
    let payload = json!({ "revoked": true });
    let gateway = MockGateway::new(vec![GatewayResponse::json(200, payload.clone())]);
    let result = revoke_handler(&gateway)
        .handle(
            &json!({ "id": "delete/me β" }),
            &RequestContext::from_token("sk_test"),
        )
        .unwrap();
    assert_eq!(result_payload(&result), payload);

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "DELETE");
    assert_eq!(
        requests[0].url,
        "http://127.0.0.1/account/keys/delete%2Fme%20%CE%B2"
    );
    assert!(requests[0].body.is_none());
    assert_eq!(requests[0].header("content-type"), None);
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
}

#[test]
fn key_writes_validate_arguments_and_require_key_before_gateway() {
    let gateway = MockGateway::new(Vec::new());
    let create = create_handler(&gateway);
    let revoke = revoke_handler(&gateway);
    let context = RequestContext::from_token("sk_test");
    let invalid_create = [
        json!([]),
        json!({}),
        json!({ "name": 1 }),
        json!({ "name": "" }),
        json!({ "name": "bot", "type": "other" }),
        json!({ "name": "bot", "expiresIn": 0 }),
        json!({ "name": "bot", "expiresIn": 1.5 }),
        json!({ "name": "bot", "models": "openai" }),
        json!({ "name": "bot", "models": [1] }),
        json!({ "name": "bot", "budget": -1 }),
        json!({ "name": "bot", "budget": "0" }),
        json!({ "name": "bot", "permissions": [false] }),
        json!({ "name": "bot", "questPollenOnly": "yes" }),
        json!({ "name": "bot", "redirectUri": "http://127.0.0.1/cb" }),
        json!({ "name": "bot", "earnings": 1 }),
        json!({ "name": "bot", "budget": null }),
    ];
    for arguments in invalid_create {
        assert!(create.handle(&arguments, &context).is_err());
    }
    for arguments in [
        json!([]),
        json!({}),
        json!({ "id": 1 }),
        json!({ "id": "" }),
        json!({ "id": null }),
    ] {
        assert!(revoke.handle(&arguments, &context).is_err());
    }

    let missing_key = create
        .handle(&json!({ "name": "bot" }), &RequestContext::default())
        .unwrap_err();
    assert!(missing_key.message().contains("API key required"));
    let missing_key = revoke
        .handle(&json!({ "id": "key-1" }), &RequestContext::default())
        .unwrap_err();
    assert!(missing_key.message().contains("API key required"));
    assert!(gateway.requests.lock().unwrap().is_empty());
}

#[test]
fn key_writes_pass_through_api_permission_errors() {
    let gateway = MockGateway::new(vec![
        GatewayResponse::json(
            403,
            json!({ "error": { "message": "API key missing 'account:keys' permission" } }),
        ),
        GatewayResponse::json(
            403,
            json!({ "error": { "message": "API key missing 'account:keys' permission" } }),
        ),
    ]);
    let create_error = create_handler(&gateway)
        .handle(
            &json!({ "name": "bot" }),
            &RequestContext::from_token("sk_test"),
        )
        .unwrap_err();
    assert_eq!(
        create_error.message(),
        "API key missing 'account:keys' permission"
    );
    let revoke_error = revoke_handler(&gateway)
        .handle(
            &json!({ "id": "key-1" }),
            &RequestContext::from_token("sk_test"),
        )
        .unwrap_err();
    assert_eq!(
        revoke_error.message(),
        "API key missing 'account:keys' permission"
    );
}

#[test]
fn key_writes_http_requests_isolate_two_tokens() {
    let gateway = MockGateway::new(vec![
        GatewayResponse::json(200, json!({ "key": "mock-first" })),
        GatewayResponse::json(200, json!({ "revoked": "second/id" })),
    ]);
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(create_key_definition(), create_handler(&gateway))
        .unwrap();
    dispatcher
        .register(revoke_key_definition(), revoke_handler(&gateway))
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    let first = HttpAdapter::handle(
        &http,
        key_request("pk_first", "createKey", json!({ "name": "first" })),
    );
    assert_eq!(first.status, 200);
    let first_body: Value = serde_json::from_str(&first.body).unwrap();
    let first_text = first_body["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(first_text).unwrap()["key"],
        "mock-first"
    );

    let second = HttpAdapter::handle(
        &http,
        key_request("sk_second", "revokeKey", json!({ "id": "second/id" })),
    );
    assert_eq!(second.status, 200);

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].header("authorization"), Some("Bearer pk_first"));
    assert_eq!(requests[1].method, "DELETE");
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk_second")
    );
    assert!(requests[1].url.ends_with("/account/keys/second%2Fid"));
}
