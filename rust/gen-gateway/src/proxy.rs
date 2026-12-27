use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};
use futures_util::StreamExt;
use http_body::Body as _;
use percent_encoding::percent_decode_str;

use crate::{middleware::request_origin, AppState};

pub async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let path = request.uri().path().to_owned();

    if path == "/account" || path == "/account/" || path.starts_with("/account/") {
        return account(&state, request).await;
    }

    if path == "/api/docs" || path.starts_with("/api/docs/") {
        return legacy_docs_redirect(&state, &request);
    }

    if path == "/api" || path.starts_with("/api/") {
        return not_found();
    }

    let path_and_query = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    let target = state.gen_upstream.url(path_and_query);
    forward(&state, request, target).await
}

async fn account(state: &AppState, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let Some(target_path) = account_target(&path) else {
        return not_found();
    };
    let target_path = with_query(&target_path, request.uri().query());
    let target = state.enter_upstream.url(&target_path);
    forward(state, request, target).await
}

pub async fn forward(state: &AppState, request: Request, target: String) -> Response {
    let (parts, body) = request.into_parts();
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let request_headers = filtered_headers(&parts.headers, true);
    let request_body = if body.size_hint().exact() == Some(0) {
        reqwest::Body::from(bytes::Bytes::new())
    } else {
        reqwest::Body::wrap_stream(
            body.into_data_stream()
                .map(|chunk| chunk.map_err(|error| std::io::Error::other(error.to_string()))),
        )
    };

    let result = state
        .client
        .request(method, target)
        .headers(request_headers)
        .body(request_body)
        .send()
        .await;

    match result {
        Ok(response) => upstream_response(response),
        Err(error) => {
            tracing::warn!(%error, "upstream request failed");
            bad_gateway()
        }
    }
}

fn upstream_response(response: reqwest::Response) -> Response {
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let headers = filtered_headers(response.headers(), false);
    let body = Body::from_stream(response.bytes_stream());
    let mut result = Response::new(body);
    *result.status_mut() = status;
    *result.headers_mut() = headers;
    result
}

fn filtered_headers(source: &HeaderMap, request: bool) -> HeaderMap {
    let mut result = HeaderMap::new();
    for (name, value) in source.iter() {
        if is_hop_by_hop(name.as_str())
            || (request && matches!(name.as_str(), "host" | "content-length"))
        {
            continue;
        }
        result.append(name.clone(), value.clone());
    }
    result
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

pub fn account_target(path: &str) -> Option<String> {
    if path == "/account" || path == "/account/" {
        return Some(path.to_owned());
    }
    if !path.starts_with("/account/") || has_unsafe_segments(path) {
        return None;
    }

    let trimmed = path.trim_end_matches('/');
    Some(format!("/api{trimmed}"))
}

fn has_unsafe_segments(path: &str) -> bool {
    path.split('/').any(|segment| {
        let decoded = percent_decode_str(segment).decode_utf8_lossy();
        decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\\')
    })
}

pub fn with_query(path: &str, query: Option<&str>) -> String {
    match query {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    }
}

fn legacy_docs_redirect(state: &AppState, request: &Request) -> Response {
    let path = request.uri().path();
    let docs_path = if path == "/api/docs" {
        "/docs".to_owned()
    } else {
        format!("/docs{}", &path["/api/docs".len()..])
    };
    let docs_path = if docs_path.len() > 1 {
        docs_path.trim_end_matches('/').to_owned()
    } else {
        docs_path
    };
    let location = format!(
        "{}{}{}",
        request_origin(state, request),
        docs_path,
        request
            .uri()
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default()
    );
    let Ok(location) = HeaderValue::from_str(&location) else {
        return not_found();
    };

    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
    response.headers_mut().insert(header::LOCATION, location);
    response
}

pub fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

fn bad_gateway() -> Response {
    let mut response = Response::new(Body::from(
        r#"{"error":{"code":"bad_gateway","message":"Upstream request failed"}}"#,
    ));
    *response.status_mut() = StatusCode::BAD_GATEWAY;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
}
