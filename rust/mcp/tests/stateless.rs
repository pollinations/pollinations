use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    read_bearer_token, ContentBlock, Dispatcher, HttpRequest, RequestContext, StatelessHttp,
    ToolDefinition, ToolError, ToolResult, MAX_BODY_BYTES,
};
use serde_json::{json, Value};

fn definition(name: &str) -> ToolDefinition {
    ToolDefinition::new(
        name,
        "Local mock tool",
        json!({ "type": "object", "properties": {} }),
    )
}

fn rpc_request(token: &str, body: Value) -> HttpRequest {
    HttpRequest::new("POST", "/", body.to_string())
        .with_header("Authorization", format!("Bearer {token}"))
        .with_header("Content-Type", "application/json")
}

#[test]
fn content_blocks_use_mcp_wire_names() {
    let block = ContentBlock::resource_link(
        "https://media.pollinations.ai/abc",
        "Generated image",
        "image/png",
    );
    assert_eq!(
        serde_json::to_value(block).unwrap(),
        json!({
            "type": "resource_link",
            "uri": "https://media.pollinations.ai/abc",
            "name": "Generated image",
            "mimeType": "image/png",
        })
    );
    assert_eq!(
        serde_json::to_value(ToolResult::error("failed")).unwrap(),
        json!({ "content": [{ "type": "text", "text": "failed" }], "isError": true })
    );
}

#[test]
fn dispatcher_lists_and_calls_registered_tools() {
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(
            definition("echo"),
            |arguments: &Value, _context: &RequestContext| {
                Ok(ToolResult::text(
                    arguments["text"].as_str().unwrap_or_default().to_owned(),
                ))
            },
        )
        .unwrap();
    let context = RequestContext::from_token("sk_test");

    let list = dispatcher
        .handle_request(
            serde_json::from_value(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list"
            }))
            .unwrap(),
            &context,
        )
        .unwrap();
    assert_eq!(list.result.unwrap()["tools"][0]["name"], "echo");

    let call = dispatcher
        .handle_request(
            serde_json::from_value(json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "echo", "arguments": { "text": "hello" } }
            }))
            .unwrap(),
            &context,
        )
        .unwrap();
    assert_eq!(
        call.result.unwrap()["content"][0],
        json!({ "type": "text", "text": "hello" })
    );
}

#[test]
fn http_serves_health_and_requires_bearer_auth() {
    let http = StatelessHttp::new(Dispatcher::new());
    let health = http.handle(HttpRequest::new("GET", "/health", ""));
    assert_eq!(health.status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&health.body).unwrap()["stateless"],
        true
    );

    let unauthorized = http.handle(HttpRequest::new("POST", "/", "{}"));
    assert_eq!(unauthorized.status, 401);
    assert_eq!(
        unauthorized.header("www-authenticate"),
        Some("Bearer realm=\"mcp.pollinations.ai\"")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&unauthorized.body).unwrap()["error"],
        "unauthorized"
    );
    assert_eq!(http.handle(HttpRequest::new("GET", "/mcp", "")).status, 404);
}

#[test]
fn http_rejects_batches_and_oversized_bodies() {
    let http = StatelessHttp::new(Dispatcher::new());
    let batch = http.handle(rpc_request(
        "sk_test",
        json!([{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }]),
    ));
    assert_eq!(batch.status, 400);
    assert_eq!(
        serde_json::from_str::<Value>(&batch.body).unwrap()["message"],
        "Batch requests are not supported."
    );

    let oversized = HttpRequest::new("POST", "/", "x".repeat(MAX_BODY_BYTES + 1))
        .with_header("Authorization", "Bearer sk_test");
    assert_eq!(http.handle(oversized).status, 413);
}

#[test]
fn bearer_parser_matches_request_scoped_auth_rules() {
    assert_eq!(
        read_bearer_token(Some("  Bearer sk_test  ")),
        Some("sk_test".to_owned())
    );
    assert_eq!(
        read_bearer_token(Some("bearer pk_test")),
        Some("pk_test".to_owned())
    );
    assert_eq!(read_bearer_token(Some("Basic sk_test")), None);
    assert_eq!(read_bearer_token(Some("Bearer")), None);
    assert_eq!(read_bearer_token(None), None);
}

#[test]
fn each_http_request_passes_its_own_token_to_the_handler() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let handler_seen = Arc::clone(&seen);
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(
            definition("whoami"),
            move |_arguments: &Value, context: &RequestContext| {
                handler_seen
                    .lock()
                    .unwrap()
                    .push(context.api_key().unwrap_or("missing").to_owned());
                Ok(ToolResult::text("ok"))
            },
        )
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    for token in ["pk_first", "sk_second"] {
        let response = http.handle(rpc_request(
            token,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "whoami", "arguments": {} }
            }),
        ));
        assert_eq!(response.status, 200);
    }
    assert_eq!(
        *seen.lock().unwrap(),
        vec!["pk_first".to_owned(), "sk_second".to_owned()]
    );
}

#[test]
fn handler_failures_are_mcp_tool_errors() {
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(
            definition("fail"),
            |_arguments: &Value, _context: &RequestContext| {
                Err(ToolError::new("Chat completion failed"))
            },
        )
        .unwrap();
    let http = StatelessHttp::new(dispatcher);
    let response = http.handle(rpc_request(
        "sk_test",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "fail", "arguments": {} }
        }),
    ));
    let body: Value = serde_json::from_str(&response.body).unwrap();
    assert_eq!(body["result"]["isError"], true);
    assert_eq!(
        body["result"]["content"][0]["text"],
        "Chat completion failed"
    );
}

#[test]
fn null_id_is_not_a_notification() {
    let dispatcher = Dispatcher::new();
    let context = RequestContext::default();
    let response = dispatcher
        .handle_request(
            serde_json::from_value(json!({
                "jsonrpc": "2.0",
                "id": null,
                "method": "ping"
            }))
            .unwrap(),
            &context,
        )
        .unwrap();
    assert_eq!(response.id, Value::Null);

    let notification = dispatcher.handle_request(
        serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "method": "ping"
        }))
        .unwrap(),
        &context,
    );
    assert!(notification.is_none());
}

#[test]
fn request_context_requires_and_forwards_its_own_key() {
    let anonymous = RequestContext::default();
    assert!(anonymous.auth_headers().is_empty());
    assert_eq!(
        anonymous.require_api_key().unwrap_err().message(),
        "API key required. Send it as an Authorization bearer token. Get your key at https://enter.pollinations.ai/keys"
    );

    let context = RequestContext::from_token("sk_test");
    assert_eq!(context.require_api_key().unwrap(), "sk_test");
    assert_eq!(
        context
            .auth_headers()
            .get("Authorization")
            .map(String::as_str),
        Some("Bearer sk_test")
    );
    assert!(!format!("{context:?}").contains("sk_test"));
}

#[test]
fn initialize_uses_the_clients_protocol_version() {
    let dispatcher = Dispatcher::new();
    let context = RequestContext::default();
    let response = dispatcher
        .handle_request(
            serde_json::from_value(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-06-18" }
            }))
            .unwrap(),
            &context,
        )
        .unwrap();
    assert_eq!(response.result.unwrap()["protocolVersion"], "2025-06-18");

    let missing = dispatcher
        .handle_request(
            serde_json::from_value(json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": {}
            }))
            .unwrap(),
            &context,
        )
        .unwrap();
    assert_eq!(
        missing.error.unwrap().code,
        pollinations_mcp::protocol::INVALID_PARAMS
    );
}
