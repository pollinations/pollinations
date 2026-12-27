use axum::{
    extract::{Request, State},
    http::{header, HeaderValue, Method},
    response::Response,
    Json,
};
use serde_json::json;

use crate::{
    middleware::request_origin,
    proxy::{forward, not_found, with_query},
    AppState,
};

pub async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

pub async fn robots(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let body = format!(
        "User-agent: *\nAllow: /docs\nAllow: /docs/llm.txt\nDisallow: /image/\nDisallow: /text/\nDisallow: /video/\nDisallow: /audio/\nDisallow: /embeddings/\nDisallow: /mcp/\nDisallow: /v1/\nDisallow: /api/\nContent-Signal: search=yes, ai-input=yes, ai-train=yes\n\nSitemap: {origin}/sitemap.xml\n"
    );
    let mut response = Response::new(axum::body::Body::from(body));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    response
}

pub async fn quests_catalog(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return not_found();
    }

    let target_path = with_query("/api/quests/catalog", request.uri().query());
    let target = state.enter_upstream.url(&target_path);
    forward(&state, request, target).await
}
