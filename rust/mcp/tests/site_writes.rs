use std::sync::{Arc, Mutex};

use pollinations_mcp::{
    delete_site_definition, deploy_site_definition, DeleteSiteHandler, DeploySiteHandler,
    Dispatcher, GatewayAdapter, GatewayRequest, GatewayResponse, HttpAdapter, HttpRequest,
    RequestContext, StatelessHttp, ToolError, ToolHandler, DEFAULT_API_BASE_URL,
};
use serde_json::{json, Value};

#[derive(Default)]
struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
}

impl GatewayAdapter for MockGateway {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.requests.lock().unwrap().push(request);
        Ok(GatewayResponse::json(200, json!({ "ok": true })))
    }
}

fn site_request(token: &str, tool: &str, arguments: Value) -> HttpRequest {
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
fn deploy_site_shapes_put_encoded_path_and_json_body() {
    let gateway = Arc::new(MockGateway::default());
    let handler = DeploySiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL);
    let context = RequestContext::from_token("sk_test");
    let files = json!([
        { "file": "index.html", "data": "<h1>Hi</h1>" },
        { "file": "assets/app.js", "data": "Y29uc29sZQ==", "encoding": "base64" }
    ]);

    handler
        .handle(
            &json!({ "name": "my app/β", "files": files.clone() }),
            &context,
        )
        .unwrap();

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    assert_eq!(request.method, "PUT");
    assert_eq!(
        request.url,
        "https://gen.pollinations.ai/account/sites/my%20app%2F%CE%B2"
    );
    assert_eq!(request.header("content-type"), Some("application/json"));
    assert_eq!(request.header("authorization"), Some("Bearer sk_test"));
    let body: Value = serde_json::from_slice(request.body.as_ref().unwrap()).unwrap();
    assert_eq!(body, json!({ "files": files }));
}

#[test]
fn delete_site_shapes_delete_encoded_path_without_body() {
    let gateway = Arc::new(MockGateway::default());
    let handler = DeleteSiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL);
    let context = RequestContext::from_token("sk_test");

    handler
        .handle(&json!({ "name": "delete/me" }), &context)
        .unwrap();

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    assert_eq!(request.method, "DELETE");
    assert_eq!(
        request.url,
        "https://gen.pollinations.ai/account/sites/delete%2Fme"
    );
    assert!(request.body.is_none());
    assert_eq!(request.header("content-type"), None);
    assert_eq!(request.header("authorization"), Some("Bearer sk_test"));
}

#[test]
fn site_writes_validate_arguments_and_require_key_before_gateway() {
    let gateway = Arc::new(MockGateway::default());
    let deploy = DeploySiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL);
    let delete = DeleteSiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL);
    let context = RequestContext::from_token("sk_test");
    let valid_file = json!({ "file": "index.html", "data": "<h1>Hi</h1>" });
    let invalid_deploy = [
        json!([]),
        json!({}),
        json!({ "name": 1, "files": [valid_file.clone()] }),
        json!({ "name": "my-app" }),
        json!({ "name": "my-app", "files": [] }),
        json!({ "name": "my-app", "files": {} }),
        json!({ "name": "my-app", "files": [null] }),
        json!({ "name": "my-app", "files": [{}] }),
        json!({ "name": "my-app", "files": [{ "file": 1, "data": "x" }] }),
        json!({ "name": "my-app", "files": [{ "file": "index.html", "data": 1 }] }),
        json!({ "name": "my-app", "files": [{ "file": "index.html", "data": "x", "encoding": "binary" }] }),
        json!({ "name": "my-app", "files": [{ "file": "index.html", "data": "x", "encoding": null }] }),
    ];
    for arguments in invalid_deploy {
        assert!(deploy.handle(&arguments, &context).is_err());
    }
    for arguments in [json!([]), json!({}), json!({ "name": 1 })] {
        assert!(delete.handle(&arguments, &context).is_err());
    }

    let valid_deploy = json!({ "name": "my-app", "files": [valid_file] });
    let missing_key = deploy
        .handle(&valid_deploy, &RequestContext::default())
        .unwrap_err();
    assert!(missing_key.message().contains("API key required"));
    let missing_key = delete
        .handle(&json!({ "name": "my-app" }), &RequestContext::default())
        .unwrap_err();
    assert!(missing_key.message().contains("API key required"));
    assert!(gateway.requests.lock().unwrap().is_empty());
}

#[test]
fn site_writes_http_requests_isolate_request_tokens() {
    let gateway = Arc::new(MockGateway::default());
    let mut dispatcher = Dispatcher::new();
    dispatcher
        .register(
            deploy_site_definition(),
            DeploySiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL),
        )
        .unwrap();
    dispatcher
        .register(
            delete_site_definition(),
            DeleteSiteHandler::new(gateway.clone(), DEFAULT_API_BASE_URL),
        )
        .unwrap();
    let http = StatelessHttp::new(dispatcher);

    let first = HttpAdapter::handle(
        &http,
        site_request(
            "pk_first",
            "deploySite",
            json!({
                "name": "first",
                "files": [{ "file": "index.html", "data": "first" }]
            }),
        ),
    );
    assert_eq!(first.status, 200);
    let second = HttpAdapter::handle(
        &http,
        site_request("sk_second", "deleteSite", json!({ "name": "second" })),
    );
    assert_eq!(second.status, 200);

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].header("authorization"), Some("Bearer pk_first"));
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk_second")
    );
}
