use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::Next,
    response::Response,
};
use uuid::Uuid;

use crate::AppState;

const REQUEST_ID: &str = "x-request-id";
const NOINDEX: &str = "noindex, nofollow";

pub async fn gateway(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let origin = request_origin(&state, &request);
    let request_id = Uuid::new_v4().to_string();
    if let Ok(value) = HeaderValue::from_str(&request_id) {
        request.headers_mut().insert(REQUEST_ID, value);
    }

    if is_preflight(&request) {
        let mut response = preflight_response(request.headers());
        finalize_response(&mut response, &path, &origin, &request_id, false);
        return response;
    }

    let mut response = next.run(request).await;
    finalize_response(&mut response, &path, &origin, &request_id, true);
    response
}

pub fn request_origin(state: &AppState, request: &Request) -> String {
    if let Some(origin) = &state.public_origin {
        return origin.clone();
    }

    if let (Some(scheme), Some(authority)) = (request.uri().scheme_str(), request.uri().authority())
    {
        return format!("{scheme}://{authority}");
    }

    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("localhost");
    format!("http://{host}")
}

fn is_preflight(request: &Request) -> bool {
    request.method() == axum::http::Method::OPTIONS
        && request
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD)
}

fn preflight_response(request_headers: &axum::http::HeaderMap) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::NO_CONTENT;
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    if let Some(value) = request_headers.get(header::ACCESS_CONTROL_REQUEST_HEADERS) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, value.clone());
    }
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    response
}

fn finalize_response(
    response: &mut Response,
    path: &str,
    origin: &str,
    request_id: &str,
    apply_cors: bool,
) {
    let status = response.status();
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(request_id) {
        headers.insert(REQUEST_ID, value);
    }
    if apply_cors {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        );
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("*"),
        );
    }
    if should_noindex(path) {
        headers.insert("x-robots-tag", HeaderValue::from_static(NOINDEX));
    }
    if status == StatusCode::UNAUTHORIZED {
        if let Ok(value) = HeaderValue::from_str(&format!(
            "Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource\""
        )) {
            headers.insert(header::WWW_AUTHENTICATE, value);
        }
    }
}

fn should_noindex(path: &str) -> bool {
    if path == "/"
        || path == "/robots.txt"
        || path == "/sitemap.xml"
        || path == "/llms.txt"
        || path == "/llms-full.txt"
        || path == "/manifest.webmanifest"
        || path == "/connect.js"
        || path == "/openapi.json"
        || path == "/docs"
        || path.starts_with("/docs/")
    {
        return false;
    }
    true
}
