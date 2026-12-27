use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::Response,
    routing::any,
    Json, Router,
};
use http_body_util::BodyExt;
use pollinations_gen_gateway::{app, config::Config};
use serde_json::{json, Value};
use tokio::{net::TcpListener, task::JoinHandle};
use tower::ServiceExt;

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<Captured>>>);

struct Captured {
    method: String,
    uri: String,
    authorization: Option<String>,
    request_id: Option<String>,
    body: String,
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

async fn capture_request(State(capture): State<Capture>, request: Request) -> Json<Value> {
    let (parts, body) = request.into_parts();
    let body = body.collect().await.expect("request body").to_bytes();
    let captured = Captured {
        method: parts.method.to_string(),
        uri: parts.uri.to_string(),
        authorization: header_value(&parts.headers, "authorization"),
        request_id: header_value(&parts.headers, "x-request-id"),
        body: String::from_utf8_lossy(&body).into_owned(),
    };
    let response = json!({
        "method": captured.method.clone(),
        "uri": captured.uri.clone(),
        "authorization": captured.authorization.clone(),
        "request_id": captured.request_id.clone(),
        "body": captured.body.clone(),
    });
    capture.0.lock().expect("capture lock").push(captured);
    Json(response)
}

fn header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn spawn_upstream() -> MockUpstream {
    let capture = Capture::default();
    let router = Router::new()
        .fallback(any(capture_request))
        .with_state(capture.clone());
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock upstream");
    let address = listener.local_addr().expect("mock upstream address");
    let task = tokio::spawn(async move {
        axum::serve(listener, router)
            .await
            .expect("mock upstream server");
    });
    MockUpstream {
        url: format!("http://{address}"),
        capture,
        task,
    }
}

fn config(gen_upstream: &str, enter_upstream: &str) -> Config {
    Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        gen_upstream,
        enter_upstream,
        Some("https://gen.test"),
    )
    .expect("test config")
}

fn local_config() -> Config {
    config("http://127.0.0.1:9", "http://127.0.0.1:9")
}

async fn body_text(response: Response) -> String {
    String::from_utf8(
        response
            .into_body()
            .collect()
            .await
            .expect("response body")
            .to_bytes()
            .to_vec(),
    )
    .expect("UTF-8 response")
}

#[tokio::test]
async fn health_mints_a_request_id() {
    let response = app(local_config())
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .header("x-request-id", "spoofed")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");

    assert_eq!(response.status(), StatusCode::OK);
    let request_id = response
        .headers()
        .get("x-request-id")
        .expect("request id")
        .to_str()
        .expect("request id text");
    assert_ne!(request_id, "spoofed");
    uuid::Uuid::parse_str(request_id).expect("UUID request id");
    assert_eq!(
        response.headers().get("x-robots-tag").expect("noindex"),
        "noindex, nofollow"
    );
    let body: Value = serde_json::from_str(&body_text(response).await).expect("JSON body");
    assert_eq!(body, json!({ "status": "ok" }));
}

#[tokio::test]
async fn cors_preflight_reflects_requested_headers() {
    let response = app(local_config())
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/v1/chat/completions")
                .header(header::ORIGIN, "https://example.com")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(
                    header::ACCESS_CONTROL_REQUEST_HEADERS,
                    "Authorization, Content-Type, X-Pollinations-Test",
                )
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");

    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .expect("origin"),
        "*"
    );
    assert_eq!(
        response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .expect("headers"),
        "Authorization, Content-Type, X-Pollinations-Test"
    );
    assert_eq!(
        response
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .expect("expose"),
        "*"
    );
    assert!(response
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_METHODS)
        .expect("methods")
        .to_str()
        .expect("methods text")
        .contains("PATCH"));
}

#[tokio::test]
async fn proxy_forwards_body_query_and_credentials() {
    let upstream = spawn_upstream().await;
    let response = app(config(&upstream.url, "http://127.0.0.1:9"))
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/images/generations?stream=true")
                .header(header::AUTHORIZATION, "Bearer test-key")
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-request-id", "spoofed")
                .body(Body::from(r#"{"model":"test"}"#))
                .expect("request"),
        )
        .await
        .expect("response");

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers().get("x-robots-tag").expect("noindex"),
        "noindex, nofollow"
    );
    let body: Value = serde_json::from_str(&body_text(response).await).expect("JSON body");
    assert_eq!(body["method"], "POST");
    assert_eq!(body["uri"], "/v1/images/generations?stream=true");
    assert_eq!(body["authorization"], "Bearer test-key");
    assert_eq!(body["body"], r#"{"model":"test"}"#);
    assert_ne!(body["request_id"], "spoofed");
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);
}

#[tokio::test]
async fn account_forwarding_rewrites_paths_and_blocks_traversal() {
    let upstream = spawn_upstream().await;
    let gateway = app(config("http://127.0.0.1:9", &upstream.url));

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/account/keys?limit=10")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        upstream.capture.0.lock().expect("capture lock")[0].uri,
        "/api/account/keys?limit=10"
    );

    for path in [
        "/account/%2e%2e/x402/keys",
        "/account/%2E%2E/x402/keys",
        "/account/.%2e/x402/keys",
        "/account/../x402/keys",
    ] {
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
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "path: {path}");
    }
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);
}

#[tokio::test]
async fn quests_catalog_is_public_and_read_only() {
    let upstream = spawn_upstream().await;
    let gateway = app(config("http://127.0.0.1:9", &upstream.url));

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/quests/catalog?limit=1")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        upstream.capture.0.lock().expect("capture lock")[0].uri,
        "/api/quests/catalog?limit=1"
    );

    let response = gateway
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/quests/catalog")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);
}

#[tokio::test]
async fn robots_and_legacy_docs_are_handled_locally() {
    let gateway = app(local_config());

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/robots.txt")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get("x-robots-tag").is_none());
    assert!(body_text(response)
        .await
        .contains("Sitemap: https://gen.test/sitemap.xml"));

    let response = gateway
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/docs/open-api/generate-schema?format=json")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        response.headers().get(header::LOCATION).expect("location"),
        "https://gen.test/docs/open-api/generate-schema?format=json"
    );

    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/api/generate/v1/chat/completions")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

async fn get_response(gateway: Router, uri: &str, accept: Option<&str>) -> Response {
    let mut request = Request::builder().uri(uri);
    if let Some(accept) = accept {
        request = request.header(header::ACCEPT, accept);
    }
    gateway
        .oneshot(request.body(Body::empty()).expect("request"))
        .await
        .expect("response")
}

async fn get_json(gateway: Router, uri: &str) -> Value {
    let response = get_response(gateway, uri, None).await;
    assert_eq!(response.status(), StatusCode::OK, "uri: {uri}");
    serde_json::from_str(&body_text(response).await).expect("JSON response")
}

#[tokio::test]
async fn catalog_routes_serve_registry_json_and_resolve_aliases() {
    let gateway = app(local_config());
    let models = get_json(gateway.clone(), "/models?limit=2").await;
    let models = models.as_array().expect("model array");
    assert_eq!(models.len(), 2);
    assert!(models[0]["name"].is_string());
    assert!(models[0]["aliases"].is_array());
    assert!(models[0]["paid_only"].is_boolean());
    assert!(models[0]["health"]["success_rate"].is_null());
    assert_eq!(models[0]["health"]["status"], "unknown");

    let openai = get_json(gateway.clone(), "/v1/models?limit=1").await;
    assert_eq!(openai["object"], "list");
    let entry = &openai["data"][0];
    assert_eq!(entry["object"], "model");
    assert!(entry["top_provider"]["max_completion_tokens"].is_null());
    assert!(entry.get("max_completion_tokens").is_none());
    assert!(entry["required_safety"].is_array());
    assert!(entry["capabilities"].is_array());

    let all = get_json(gateway.clone(), "/v1/models?limit=500").await;
    let all_models = all["data"].as_array().expect("model array");
    let with_units = all_models
        .iter()
        .find(|model| model["pricing_units"].is_object())
        .expect("model with pricing units");
    for unit in with_units["pricing_units"]
        .as_object()
        .expect("units")
        .values()
    {
        if let Some(quantity) = unit.get("quantity") {
            assert!(quantity.is_number(), "quantity: {quantity}");
        }
    }
    let with_formats = all_models
        .iter()
        .find(|model| model["output_formats"].is_object())
        .expect("model with output formats");
    for format in with_formats["output_formats"]
        .as_object()
        .expect("output formats")
        .values()
    {
        assert!(format
            .get("frame_defaults")
            .is_none_or(|value| !value.is_null()));
    }
    let with_adjustments = all_models
        .iter()
        .find(|model| model["pricing_adjustments"].is_array())
        .expect("model with pricing adjustments");
    for adjustment in with_adjustments["pricing_adjustments"]
        .as_array()
        .expect("adjustments")
    {
        assert!(adjustment["quantity"].is_number());
    }

    let by_id = get_json(gateway.clone(), "/v1/models/openai/gpt-5-nano").await;
    let by_alias = get_json(gateway.clone(), "/v1/models/gpt-5-nano").await;
    let by_encoded_id = get_json(gateway.clone(), "/v1/models/openai%2Fgpt-5-nano").await;
    assert_eq!(by_id, by_alias);
    assert_eq!(by_id, by_encoded_id);
    assert_eq!(by_id["id"], "openai/gpt-5-nano");
    assert!(by_id["created"].is_number());
    assert!(by_id["supported_endpoints"]
        .as_array()
        .expect("endpoints")
        .iter()
        .any(|endpoint| endpoint == "/v1/responses"));

    for path in [
        "/v1/models/does-not-exist-xyz",
        "/v1/models/openai/gpt-5-nano:openai",
    ] {
        let response = get_response(gateway.clone(), path, None).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "path: {path}");
    }
}

#[tokio::test]
async fn catalog_filters_and_modality_routes_match_registry_categories() {
    let gateway = app(local_config());
    for (path, category) in [
        ("/text/models?category=decision&limit=1", "decision"),
        ("/text/models?category=safety&limit=1", "safety"),
        ("/image/models?category=video&limit=1", "video"),
        ("/video/models?limit=1", "video"),
        ("/3d/models?limit=1", "3d"),
        ("/audio/models?limit=1", "audio"),
        ("/embeddings/models?limit=1", "embedding"),
    ] {
        let models = get_json(gateway.clone(), path).await;
        let models = models.as_array().expect("model array");
        assert_eq!(models.len(), 1, "path: {path}");
        assert_eq!(models[0]["category"], category, "path: {path}");
    }

    let community = get_json(gateway.clone(), "/models?source=community").await;
    assert_eq!(community, json!([]));
    let official = get_json(gateway.clone(), "/models?source=official&limit=3").await;
    assert!(official
        .as_array()
        .expect("model array")
        .iter()
        .all(|model| model["community"] == false));
    let search = get_json(gateway.clone(), "/models?query=gpt-5-nano&limit=10").await;
    assert!(search
        .as_array()
        .expect("model array")
        .iter()
        .any(|model| model["name"] == "openai/gpt-5-nano"));
    let reasoning = get_json(gateway.clone(), "/models?capabilities=reasoning&limit=5").await;
    assert!(reasoning
        .as_array()
        .expect("model array")
        .iter()
        .all(|model| model["capabilities"]
            .as_array()
            .expect("capabilities")
            .iter()
            .any(|capability| capability == "reasoning")));

    for path in [
        "/models?source=other",
        "/models?reliability=other",
        "/models?category=other",
        "/models?capabilities=other",
        "/models?limit=0",
        "/models?min_success_rate=101",
    ] {
        let response = get_response(gateway.clone(), path, None).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "path: {path}");
    }
    for header_name in [
        "pollinations-model-source",
        "pollinations-model-reliability",
    ] {
        let response = gateway
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/models")
                    .header(header_name, "other")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn catalog_markdown_negotiates_only_detailed_lists() {
    let gateway = app(local_config());
    let response = get_response(gateway.clone(), "/models?limit=2", Some("text/markdown")).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get(header::CONTENT_TYPE)
        .expect("content type")
        .to_str()
        .expect("content type text")
        .contains("text/markdown"));
    assert_eq!(
        response.headers().get(header::VARY).expect("vary"),
        "Accept"
    );
    assert_eq!(
        response
            .headers()
            .get(header::CACHE_CONTROL)
            .expect("cache"),
        "no-store"
    );
    let markdown = body_text(response).await;
    assert!(markdown.contains("# Pollinations models"));
    assert!(markdown.contains("| model | aliases | publisher | rpm | pricing | flags |"));
    assert!(markdown.contains("https://gen.test/models"));

    let response = get_response(
        gateway.clone(),
        "/models?limit=1",
        Some("application/json, text/markdown;q=0.5"),
    )
    .await;
    assert!(response
        .headers()
        .get(header::CONTENT_TYPE)
        .expect("content type")
        .to_str()
        .expect("content type text")
        .contains("application/json"));
    assert!(serde_json::from_str::<Value>(&body_text(response).await).is_ok());

    let response = get_response(
        gateway.clone(),
        "/image/models?limit=1",
        Some("text/markdown"),
    )
    .await;
    assert!(body_text(response).await.contains("## image"));
    let response = get_response(gateway, "/v1/models?limit=1", Some("text/markdown")).await;
    assert!(response
        .headers()
        .get(header::CONTENT_TYPE)
        .expect("content type")
        .to_str()
        .expect("content type text")
        .contains("application/json"));
}

#[tokio::test]
async fn status_routes_validate_and_normalize_upstream_requests() {
    let upstream = spawn_upstream().await;
    let gateway = app(config(&upstream.url, "http://127.0.0.1:9"));

    let response = get_response(
        gateway.clone(),
        "/models/status?minutes=15&traffic=regular&token=x",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_str(&body_text(response).await).expect("JSON response");
    assert_eq!(body["uri"], "/models/status?traffic=regular&minutes=15");

    for path in [
        "/models/status?traffic=invalid",
        "/models/status?minutes=0",
        "/models/status?minutes=1.5",
        "/stats/app_top_weekly?limit=0",
        "/stats/weekly_health_stats?start_date=2026-02-30",
        "/stats/not-a-pipe",
    ] {
        let response = get_response(gateway.clone(), path, None).await;
        let expected = if path == "/stats/not-a-pipe" {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        assert_eq!(response.status(), expected, "path: {path}");
    }
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 1);

    let response = get_response(
        gateway.clone(),
        "/stats/app_top_weekly?limit=5&token=x&offset=9",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_str(&body_text(response).await).expect("JSON response");
    assert_eq!(body["uri"], "/stats/app_top_weekly?limit=5");

    let response = get_response(gateway, "/models/stats", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_str(&body_text(response).await).expect("JSON response");
    assert_eq!(body["uri"], "/models/stats");
    assert_eq!(upstream.capture.0.lock().expect("capture lock").len(), 3);
}

#[tokio::test]
async fn mcp_discovery_list_uses_registry_shape_and_origin() {
    let body = get_json(app(local_config()), "/mcp").await;
    let data = body["data"].as_array().expect("MCP server array");
    assert!(!data.is_empty());
    let pollinations = data
        .iter()
        .find(|server| server["id"] == "pollinations")
        .expect("pollinations server");
    assert_eq!(pollinations["name"], "Pollinations");
    assert_eq!(pollinations["url"], "https://gen.test/mcp/pollinations");
    assert!(data
        .iter()
        .all(|server| { server.get("alpha").is_none_or(Value::is_boolean) }));

    let ffmpeg = data
        .iter()
        .find(|server| server["id"] == "ffmpeg")
        .expect("ffmpeg server");
    let rate = &ffmpeg["pricing"]["rates"][0];
    assert_eq!(rate["quantity"], 1);
    assert_eq!(rate["price"], "0.00000778");
    assert!(rate.get("suffix").is_none());
}

#[tokio::test]
async fn mcp_server_cards_preserve_schema_alias_and_cache_headers() {
    let gateway = app(local_config());
    let response = get_response(gateway.clone(), "/mcp/ffmpeg/server-card", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/mcp-server-card+json; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    let etag = header_value(response.headers(), header::ETAG.as_str()).expect("card ETag");
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    let card: Value = serde_json::from_str(&body_text(response).await).expect("card JSON");
    assert_eq!(
        card["$schema"],
        "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
    );
    assert_eq!(card["version"], "1.0.0");
    assert_eq!(card["name"], "io.github.pollinations/ffmpeg");
    assert_eq!(card["remotes"][0]["url"], "https://gen.test/mcp/ffmpeg");

    let response = get_response(gateway.clone(), "/.well-known/mcp/server-card.json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let default_etag = header_value(response.headers(), header::ETAG.as_str());
    let default_card: Value =
        serde_json::from_str(&body_text(response).await).expect("default card JSON");
    assert_eq!(default_card["name"], "io.github.pollinations/pollinations");

    let response = get_response(gateway, "/mcp/pollinations/server-card", None).await;
    assert_eq!(
        header_value(response.headers(), header::ETAG.as_str()),
        default_etag
    );
}

#[tokio::test]
async fn mcp_unknown_server_card_is_not_found() {
    let response = get_response(app(local_config()), "/mcp/not-a-server/server-card", None).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(response.headers().get(header::ETAG).is_none());
    assert!(body_text(response).await.contains("MCP server not found"));
}

#[tokio::test]
async fn mcp_server_card_etag_handles_conditional_requests() {
    let gateway = app(local_config());
    let response = get_response(gateway.clone(), "/mcp/pollinations/server-card", None).await;
    let etag = header_value(response.headers(), header::ETAG.as_str()).expect("card ETag");

    for if_none_match in [etag.clone(), "*".to_owned()] {
        let response = gateway
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/mcp/pollinations/server-card")
                    .header(header::IF_NONE_MATCH, if_none_match)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            header_value(response.headers(), header::ETAG.as_str()),
            Some(etag.clone())
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("public, max-age=3600")
        );
        assert_eq!(body_text(response).await, "");
    }

    let response = gateway
        .oneshot(
            Request::builder()
                .uri("/mcp/pollinations/server-card")
                .header(header::IF_NONE_MATCH, "\"stale\"")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn mcp_discovery_uses_request_origin_without_public_override() {
    let config = Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config");
    let response = get_response(
        app(config),
        "https://request.test/mcp/pollinations/server-card",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let card: Value = serde_json::from_str(&body_text(response).await).expect("card JSON");
    assert_eq!(
        card["remotes"][0]["url"],
        "https://request.test/mcp/pollinations"
    );
    assert_eq!(
        card["websiteUrl"],
        "https://request.test/docs/tag/mcp-servers"
    );
}

#[tokio::test]
async fn ai_catalog_preserves_host_entries_and_headers() {
    let response = get_response(app(local_config()), "/.well-known/ai-catalog.json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/ai-catalog+json; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert!(response.headers().get(header::ETAG).is_some());
    let catalog: Value = serde_json::from_str(&body_text(response).await).expect("AI catalog JSON");
    assert_eq!(catalog["specVersion"], "1.0");
    assert_eq!(catalog["host"]["displayName"], "Pollinations.ai");
    assert_eq!(catalog["host"]["identifier"], "pollinations.ai");
    assert_eq!(
        catalog["host"]["documentationUrl"],
        "https://gen.test/docs/llm.txt"
    );
    let entries = catalog["entries"].as_array().expect("catalog entries");
    assert!(!entries.is_empty());
    let entry = entries
        .iter()
        .find(|entry| entry["identifier"] == "urn:air:pollinations.ai:mcp:pollinations")
        .expect("pollinations entry");
    assert_eq!(entry["displayName"], "Pollinations");
    assert_eq!(entry["type"], "application/mcp-server-card+json");
    assert_eq!(
        entry["url"],
        "https://gen.test/mcp/pollinations/server-card"
    );
}

#[tokio::test]
async fn ard_shares_catalog_entries_and_well_known_alias() {
    let gateway = app(local_config());
    let catalog = get_json(gateway.clone(), "/.well-known/ai-catalog.json").await;
    let response = get_response(gateway.clone(), "/ard.json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    let ard_etag = header_value(response.headers(), header::ETAG.as_str());
    let ard: Value = serde_json::from_str(&body_text(response).await).expect("ARD JSON");
    assert_eq!(ard["entries"], catalog["entries"]);

    let response = get_response(gateway, "/.well-known/ard.json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::ETAG.as_str()),
        ard_etag
    );
    let well_known: Value =
        serde_json::from_str(&body_text(response).await).expect("well-known ARD JSON");
    assert_eq!(well_known["entries"], catalog["entries"]);
}

#[tokio::test]
async fn discovery_documents_support_conditional_requests() {
    let gateway = app(local_config());
    for path in [
        "/.well-known/ai-catalog.json",
        "/ard.json",
        "/.well-known/ard.json",
    ] {
        let response = get_response(gateway.clone(), path, None).await;
        let etag = header_value(response.headers(), header::ETAG.as_str()).expect("document ETag");
        let response = gateway
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::IF_NONE_MATCH, etag.clone())
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "path: {path}");
        assert_eq!(
            header_value(response.headers(), header::ETAG.as_str()),
            Some(etag)
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("public, max-age=3600")
        );
        assert_eq!(body_text(response).await, "");
    }
}

#[tokio::test]
async fn discovery_documents_use_request_origin_without_override() {
    let config = Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config");
    let response = get_response(app(config), "https://request.test/ard.json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let document: Value = serde_json::from_str(&body_text(response).await).expect("ARD JSON");
    let entry = document["entries"][0].clone();
    assert!(entry["url"]
        .as_str()
        .expect("entry URL")
        .starts_with("https://request.test/mcp/"));
    assert!(entry["url"]
        .as_str()
        .expect("entry URL")
        .ends_with("/server-card"));
}

const AGENT_SKILL_CASES: &[(&str, &[u8], &str, &str)] = &[
    (
        "polli",
        include_bytes!("../assets/agent-skills/polli.md"),
        "Generate images, text, audio, video, and transcribe speech via the Pollinations API using the polli CLI. Use when asked to generate media, call pollinations.ai, check account balance, list models, manage API keys, inspect quests, manage agents or my-models, publish a static site, or run polli commands.",
        "sha256:6d871e446b56f41770f2a8d505a613608ebfad9da2ef24fa7a34505637902942",
    ),
    (
        "pollinations-api",
        include_bytes!("../assets/agent-skills/pollinations-api.md"),
        "Call the Pollinations API directly via REST without installing anything. Use when the polli CLI cannot be installed, when browser login steps are blocked, or when only curl or fetch is available. A first image needs no account; every other call uses POLLINATIONS_API_KEY, which the user can approve in their own browser, or an agent with a USDC wallet can buy a prepaid key over x402.",
        "sha256:c1037a812aac98f040c5502ac8adec5fa0693a56b21afd9920922026f047df87",
    ),
    (
        "bring-your-own-pollen",
        include_bytes!("../assets/agent-skills/bring-your-own-pollen.md"),
        "Add Pollinations Pay so each user can pay from their own balance. Use when building an app, CLI, extension or agent tool on Pollinations and you need the user-authorized sk_ key, when you must choose between the OAuth code flow, the fragment flow and the device flow, or when an app key's usage must be attributed and monetized.",
        "sha256:4d028a1aa88da430c30df1bf75ffa8ac55e76e219519a01ade945d58c26eafe8",
    ),
    (
        "quest-contributor",
        include_bytes!("../assets/agent-skills/quest-contributor.md"),
        "Contribute to Pollinations community quests and earn 🌱 Quest balance. Use when asked to find an open quest in pollinations/pollinations, submit a PR for it, or claim what you earned.",
        "sha256:cbc7973e94e3dbff34fe57e0162aa70397ce517077932dbbdf158a434b7fa787",
    ),
    (
        "pollinations-sdk",
        include_bytes!("../assets/agent-skills/pollinations-sdk.md"),
        "Use the official @pollinations/sdk npm package when writing JavaScript apps or scripts that call Pollinations. Covers installation, API-key authentication, and a first text or image request.",
        "sha256:8c9c73e4eda052d7258322f67457ab9d9e16e5916a46e338f33addf7b501ba19",
    ),
];

#[tokio::test]
async fn agent_skills_index_preserves_schema_order_descriptions_and_digests() {
    let response = get_response(
        app(local_config()),
        "/.well-known/agent-skills/index.json",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    let index: Value = serde_json::from_str(&body_text(response).await).expect("agent skills JSON");
    assert_eq!(
        index["$schema"],
        "https://schemas.agentskills.io/discovery/0.2.0/schema.json"
    );
    let skills = index["skills"].as_array().expect("skills array");
    assert_eq!(skills.len(), AGENT_SKILL_CASES.len());
    for (index, (name, _, description, digest)) in AGENT_SKILL_CASES.iter().enumerate() {
        let entry = &skills[index];
        assert_eq!(entry["name"], *name);
        assert_eq!(entry["type"], "skill-md");
        assert_eq!(entry["description"], *description);
        assert_eq!(
            entry["url"],
            format!("/.well-known/agent-skills/{name}/SKILL.md")
        );
        assert_eq!(entry["digest"], *digest);
    }
}

#[tokio::test]
async fn agent_skill_markdown_routes_serve_exact_assets_and_reject_unknown_names() {
    let gateway = app(local_config());
    for &(name, markdown, _, _) in AGENT_SKILL_CASES {
        let path = format!("/.well-known/agent-skills/{name}/SKILL.md");
        let response = get_response(gateway.clone(), &path, None).await;
        assert_eq!(response.status(), StatusCode::OK, "skill: {name}");
        assert_eq!(
            header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
            Some("text/markdown; charset=utf-8")
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("public, max-age=3600")
        );
        let body = response
            .into_body()
            .collect()
            .await
            .expect("response body")
            .to_bytes();
        assert_eq!(body.as_ref(), markdown, "skill: {name}");
    }

    let response = get_response(
        gateway,
        "/.well-known/agent-skills/not-a-skill/SKILL.md",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

fn expected_llms_txt(origin: &str, enter_origin: &str) -> String {
    include_str!("../assets/llms.txt.template")
        .replace("${origin}", origin)
        .replace("${enterOrigin}", enter_origin)
}

async fn assert_llms_txt_response(response: Response, origin: &str, enter_origin: &str) {
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert_eq!(
        body_text(response).await,
        expected_llms_txt(origin, enter_origin)
    );
}

#[tokio::test]
async fn llms_txt_preserves_exact_body_and_default_origin() {
    let response = get_response(app(local_config()), "/llms.txt", None).await;
    assert_llms_txt_response(
        response,
        "https://gen.test",
        "https://enter.pollinations.ai",
    )
    .await;
}

#[tokio::test]
async fn llms_txt_maps_request_and_sibling_origins() {
    let gateway = app(Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config"));
    for (uri, origin, enter_origin) in [
        (
            "https://request.test/llms.txt",
            "https://request.test",
            "https://enter.pollinations.ai",
        ),
        (
            "https://gen.pollinations.ai/llms.txt",
            "https://gen.pollinations.ai",
            "https://enter.pollinations.ai",
        ),
        (
            "https://gen.pollinations.dev/llms.txt",
            "https://gen.pollinations.dev",
            "https://enter.pollinations.dev",
        ),
        (
            "https://dev.gen.pollinations.ai/llms.txt",
            "https://dev.gen.pollinations.ai",
            "https://dev.enter.pollinations.ai",
        ),
        (
            "https://dev.gen.myceli.ai/llms.txt",
            "https://dev.gen.myceli.ai",
            "https://dev.enter.pollinations.ai",
        ),
        (
            "https://gen.myceli.ai/llms.txt",
            "https://gen.myceli.ai",
            "https://enter.pollinations.ai",
        ),
        (
            "https://unknown.test/llms.txt",
            "https://unknown.test",
            "https://enter.pollinations.ai",
        ),
    ] {
        let response = get_response(gateway.clone(), uri, None).await;
        assert_llms_txt_response(response, origin, enter_origin).await;
    }
}

#[tokio::test]
async fn llms_full_preserves_golden_body_and_headers() {
    let response = get_response(app(local_config()), "/llms-full.txt", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("text/plain; charset=UTF-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert_eq!(
        body_text(response).await,
        include_str!("../tests/golden/llms-full.txt")
    );
}

fn expected_llm_doc_text() -> String {
    let full = include_str!("../tests/golden/llms-full.txt");
    let prefix = "# Pollinations\n\n> Full Pollinations docs for agents in one file: the API guide, the polli CLI skill, and the CLI task recipes. Index: /llms.txt\n\n";
    full.strip_prefix(prefix)
        .expect("golden prefix")
        .rsplit_once("\n\n## Polli CLI Skill\n\n")
        .expect("golden CLI suffix")
        .0
        .to_owned()
}

fn expected_top_level_section(full: &str, heading: &str, next_heading: Option<&str>) -> String {
    let start = full.rfind(heading).expect("section heading");
    let end = next_heading
        .map(|next| full.rfind(next).expect("next section heading") - 2)
        .unwrap_or(full.len());
    full[start..end].to_owned()
}

#[tokio::test]
async fn docs_llm_preserves_exact_full_body_and_headers() {
    let gateway = app(local_config());
    let expected = expected_llm_doc_text();
    for uri in ["/docs/llm.txt", "/docs/llm.txt?section="] {
        let response = get_response(gateway.clone(), uri, None).await;
        assert_eq!(response.status(), StatusCode::OK, "uri: {uri}");
        assert_eq!(
            header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
            Some("text/plain; charset=UTF-8")
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("public, max-age=3600")
        );
        assert_eq!(body_text(response).await, expected.as_str(), "uri: {uri}");
    }
}

#[tokio::test]
async fn docs_llm_serves_every_section_and_alias_exactly() {
    let gateway = app(local_config());
    let full = expected_llm_doc_text();
    let api_end = full
        .rfind("## Pollinations Pay\n\n")
        .expect("wallet heading")
        - 2;
    let wallets = expected_top_level_section(
        &full,
        "## Pollinations Pay\n\n",
        Some("## Publish a Model\n\n"),
    );
    let publish_model = expected_top_level_section(
        &full,
        "## Publish a Model\n\n",
        Some("## Publish an Agent\n\n"),
    );
    let publish_agent =
        expected_top_level_section(&full, "## Publish an Agent\n\n", Some("## CLI\n\n"));
    let cli = expected_top_level_section(&full, "## CLI\n\n", Some("## Coding Harnesses\n\n"));
    let coding =
        expected_top_level_section(&full, "## Coding Harnesses\n\n", Some("## MCP Servers\n\n"));
    let mcp = expected_top_level_section(&full, "## MCP Servers\n\n", Some("## Sandboxes\n\n"));
    let sandboxes = expected_top_level_section(&full, "## Sandboxes\n\n", Some("## Sites\n\n"));
    let sites = expected_top_level_section(&full, "## Sites\n\n", None);
    let cases = [
        ("api", full[..api_end].to_owned()),
        ("pollinations-pay", wallets.clone()),
        ("byop", wallets),
        ("publish-a-model", publish_model),
        ("publish-an-agent", publish_agent),
        ("cli", cli),
        ("coding-harnesses", coding),
        ("mcp", mcp),
        (
            "media-storage",
            include_str!("../assets/llms-full/docs/media-storage.md")
                .trim()
                .to_owned(),
        ),
        ("sandboxes", sandboxes),
        ("sites", sites),
        (
            "x402",
            include_str!("../assets/llms-full/docs/x402-prepaid-keys.md")
                .trim()
                .to_owned(),
        ),
    ];
    for (section, expected) in cases {
        let response = get_response(
            gateway.clone(),
            &format!("/docs/llm.txt?section={section}"),
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "section: {section}");
        assert_eq!(
            header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
            Some("text/plain; charset=UTF-8"),
            "section: {section}"
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("public, max-age=3600"),
            "section: {section}"
        );
        assert_eq!(body_text(response).await, expected, "section: {section}");
    }
}

#[tokio::test]
async fn docs_llm_rejects_unknown_sections_with_headers() {
    let response = get_response(
        app(local_config()),
        "/docs/llm.txt?section=not-a-section",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("text/plain; charset=UTF-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert_eq!(body_text(response).await, "Section not found");
}

#[tokio::test]
async fn docs_llm_preserves_redirect_and_proxy_fallback() {
    let upstream = spawn_upstream().await;
    let gateway = app(config(&upstream.url, "http://127.0.0.1:9"));
    let response = get_response(gateway.clone(), "/docs/", None).await;
    assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        header_value(response.headers(), header::LOCATION.as_str()).as_deref(),
        Some("https://gen.test/docs")
    );
    assert_eq!(body_text(response).await, "");

    let response = get_response(gateway, "/docs/open-api/generate-schema?format=json", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        upstream.capture.0.lock().expect("capture lock")[0].uri,
        "/docs/open-api/generate-schema?format=json"
    );
}

const LANDING_DISCOVERY_LINKS: &str = "</openapi.json>; rel=\"service-desc\", </docs/llm.txt>; rel=\"service-doc\", </.well-known/api-catalog>; rel=\"api-catalog\", </.well-known/ai-catalog.json>; rel=\"describedby\"";

fn test_escape_attribute(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '"' => escaped.push_str("&quot;"),
            '<' => escaped.push_str("&lt;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn expected_landing_html(origin: &str) -> String {
    include_str!("../assets/landing.html.template")
        .replace("${escapedOrigin}", &test_escape_attribute(origin))
        .replace("${origin}", origin)
}

async fn assert_landing_response(
    response: Response,
    origin: &str,
    enter_origin: &str,
    markdown: bool,
) {
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::VARY.as_str()).as_deref(),
        Some("Accept")
    );
    assert_eq!(
        header_value(response.headers(), header::LINK.as_str()).as_deref(),
        Some(LANDING_DISCOVERY_LINKS)
    );
    if markdown {
        assert_eq!(
            header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
            Some("text/markdown; charset=utf-8")
        );
        assert_eq!(
            header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
            Some("private, max-age=3600")
        );
        assert_eq!(
            body_text(response).await,
            expected_llms_txt(origin, enter_origin)
        );
    } else {
        assert_eq!(
            header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
            Some("text/html; charset=UTF-8")
        );
        assert!(response.headers().get(header::CACHE_CONTROL).is_none());
        assert_eq!(body_text(response).await, expected_landing_html(origin));
    }
}

#[tokio::test]
async fn landing_negotiates_markdown_and_html_with_exact_bodies() {
    let gateway = app(local_config());
    for (accept, markdown) in [
        (None, false),
        (Some("text/html"), false),
        (Some("*/*"), false),
        (Some("text/markdown"), true),
        (Some("text/markdown;q=0.5, text/html;q=0.4"), true),
        (Some("text/markdown;q=0.4, text/html;q=0.5"), false),
        (Some("text/markdown;q=0.5, text/html;q=0.5"), true),
        (Some("text/markdown;q=invalid, text/html"), false),
        (Some("text/markdown;q=0.5, text/*;q=0.4"), true),
    ] {
        let response = get_response(gateway.clone(), "/", accept).await;
        assert_landing_response(
            response,
            "https://gen.test",
            "https://enter.pollinations.ai",
            markdown,
        )
        .await;
    }
}

#[tokio::test]
async fn landing_preserves_request_and_sibling_origins() {
    let gateway = app(Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config"));
    for (uri, origin, enter_origin) in [
        (
            "https://request.test/",
            "https://request.test",
            "https://enter.pollinations.ai",
        ),
        (
            "https://gen.pollinations.ai/",
            "https://gen.pollinations.ai",
            "https://enter.pollinations.ai",
        ),
        (
            "https://gen.pollinations.dev/",
            "https://gen.pollinations.dev",
            "https://enter.pollinations.dev",
        ),
        (
            "https://dev.gen.pollinations.ai/",
            "https://dev.gen.pollinations.ai",
            "https://dev.enter.pollinations.ai",
        ),
        (
            "https://dev.gen.myceli.ai/",
            "https://dev.gen.myceli.ai",
            "https://dev.enter.pollinations.ai",
        ),
        (
            "https://gen.myceli.ai/",
            "https://gen.myceli.ai",
            "https://enter.pollinations.ai",
        ),
        (
            "https://unknown.test/",
            "https://unknown.test",
            "https://enter.pollinations.ai",
        ),
    ] {
        for markdown in [false, true] {
            let accept = if markdown {
                Some("text/markdown")
            } else {
                Some("text/html")
            };
            let response = get_response(gateway.clone(), uri, accept).await;
            assert_landing_response(response, origin, enter_origin, markdown).await;
        }
    }
}

const EXPECTED_SITEMAP: &str = r##"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${origin}/docs</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/quick-start</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/authentication</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/x402-prepaid-keys</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/pollinations-pay</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/publish-a-model</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/community-models</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/publish-an-agent</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/community-agents</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/cli</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/coding-harnesses</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/mcp-servers</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/sandboxes</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/sandboxes-api</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/sites</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/errors</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/safety</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/text</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/image</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/video</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/jobs</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/realtime</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/3d</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/audio</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/embeddings</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/models</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/quests</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/media-storage</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/account</loc>
  </url>
  <url>
    <loc>${origin}/docs/tag/public-stats</loc>
  </url>
</urlset>"##;

fn expected_sitemap(origin: &str) -> String {
    EXPECTED_SITEMAP.replace("${origin}", origin)
}

async fn assert_sitemap_response(response: Response, origin: &str) {
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/xml; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert_eq!(body_text(response).await, expected_sitemap(origin));
}

#[tokio::test]
async fn sitemap_preserves_exact_xml_and_default_origin() {
    let response = get_response(app(local_config()), "/sitemap.xml", None).await;
    assert_sitemap_response(response, "https://gen.test").await;
}

#[tokio::test]
async fn sitemap_preserves_request_and_sibling_origins() {
    let gateway = app(Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config"));
    for (uri, origin) in [
        ("https://request.test/sitemap.xml", "https://request.test"),
        (
            "https://gen.pollinations.ai/sitemap.xml",
            "https://gen.pollinations.ai",
        ),
        (
            "https://gen.pollinations.dev/sitemap.xml",
            "https://gen.pollinations.dev",
        ),
        (
            "https://dev.gen.pollinations.ai/sitemap.xml",
            "https://dev.gen.pollinations.ai",
        ),
        (
            "https://dev.gen.myceli.ai/sitemap.xml",
            "https://dev.gen.myceli.ai",
        ),
        ("https://gen.myceli.ai/sitemap.xml", "https://gen.myceli.ai"),
        ("https://unknown.test/sitemap.xml", "https://unknown.test"),
    ] {
        let response = get_response(gateway.clone(), uri, None).await;
        assert_sitemap_response(response, origin).await;
    }
}

#[tokio::test]
async fn static_seo_routes_preserve_manifest_and_connect_redirect() {
    let response = get_response(app(local_config()), "/manifest.webmanifest", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/manifest+json; charset=utf-8")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    let body = body_text(response).await;
    assert!(body.starts_with("{\n    \"name\":"));
    assert!(body.ends_with("}\n"));
    let manifest: Value = serde_json::from_str(&body).expect("manifest JSON");
    assert_eq!(manifest["short_name"], "Docs");
    assert_eq!(manifest["start_url"], "/docs");
    assert_eq!(manifest["icons"].as_array().expect("icons").len(), 3);
    assert_eq!(manifest["theme_color"], "#fef8eb");

    let response = get_response(app(local_config()), "/connect.js", None).await;
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(
        header_value(response.headers(), header::LOCATION.as_str()).as_deref(),
        Some("https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.41/dist/connect.js")
    );
    assert_eq!(body_text(response).await, "");

    let response = get_response(app(local_config()), "/docs/", None).await;
    assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        header_value(response.headers(), header::LOCATION.as_str()).as_deref(),
        Some("https://gen.test/docs")
    );
    assert_eq!(body_text(response).await, "");
}

#[tokio::test]
async fn api_catalog_and_oauth_metadata_preserve_headers_and_origin() {
    let gateway = app(local_config());
    let response = get_response(gateway.clone(), "/.well-known/api-catalog", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/linkset+json; profile=\"https://www.rfc-editor.org/info/rfc9727\"")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    assert_eq!(
        header_value(response.headers(), header::LINK.as_str()).as_deref(),
        Some("<https://gen.test/.well-known/api-catalog>; rel=\"api-catalog\"")
    );
    let catalog: Value =
        serde_json::from_str(&body_text(response).await).expect("API catalog JSON");
    let entry = &catalog["linkset"][0];
    assert_eq!(entry["anchor"], "https://gen.test");
    assert_eq!(
        entry["service-desc"][0]["href"],
        "https://gen.test/openapi.json"
    );
    assert_eq!(
        entry["service-doc"][0]["href"],
        "https://gen.test/docs/llm.txt"
    );

    let response = get_response(gateway, "/.well-known/oauth-protected-resource", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        header_value(response.headers(), header::CONTENT_TYPE.as_str()).as_deref(),
        Some("application/json")
    );
    assert_eq!(
        header_value(response.headers(), header::CACHE_CONTROL.as_str()).as_deref(),
        Some("public, max-age=3600")
    );
    let metadata: Value =
        serde_json::from_str(&body_text(response).await).expect("OAuth metadata JSON");
    assert_eq!(metadata["resource"], "https://gen.test");
    assert_eq!(
        metadata["authorization_servers"],
        json!(["https://enter.pollinations.ai"])
    );
    assert_eq!(
        metadata["scopes_supported"],
        json!(["generate", "profile", "usage", "keys", "machines"])
    );
    assert_eq!(metadata["bearer_methods_supported"], json!(["header"]));
    assert_eq!(metadata["resource_name"], "Pollinations API");
    assert_eq!(
        metadata["resource_documentation"],
        "https://gen.test/docs/llm.txt"
    );
}

#[tokio::test]
async fn oauth_metadata_maps_dev_and_staging_sibling_origins() {
    let config = Config::new(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config");
    let gateway = app(config);
    for (uri, expected) in [
        (
            "https://dev.gen.pollinations.ai/.well-known/oauth-protected-resource",
            "https://dev.enter.pollinations.ai",
        ),
        (
            "https://gen.pollinations.dev/.well-known/oauth-protected-resource",
            "https://enter.pollinations.dev",
        ),
    ] {
        let response = get_response(gateway.clone(), uri, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let metadata: Value =
            serde_json::from_str(&body_text(response).await).expect("OAuth metadata JSON");
        assert_eq!(metadata["authorization_servers"], json!([expected]));
    }
}
