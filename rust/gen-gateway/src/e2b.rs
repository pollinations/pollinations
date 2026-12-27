use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{json, Value};

use crate::{
    adapters::{adapter_error, request_from_axum, AdapterResponse},
    auth::{require_api_key, strip_key_query},
    AppState,
};

const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const UNAVAILABLE: &str = "This E2B endpoint is not available through Pollinations.";

pub async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let mut request = match request_from_axum(request, MAX_BODY_BYTES).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    let path = request
        .path
        .split('?')
        .next()
        .unwrap_or(&request.path)
        .to_owned();
    if !allowed(&request.method, &path) {
        return error(StatusCode::FORBIDDEN, UNAVAILABLE);
    }
    let public_pricing = request.method == "GET" && path == "/alpha/e2b/pricing";
    if !public_pricing {
        if let Err(response) = require_api_key(&request) {
            return response.into_response();
        }
        request.path = strip_key_query(&request.path);
    }
    if matches!(request.method.as_str(), "POST" | "PUT" | "PATCH") && !request.body.is_empty() {
        let value: Value = match serde_json::from_slice(&request.body) {
            Ok(value) => value,
            Err(_) => return error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
        };
        if path.ends_with("/sandboxes") && request.method == "POST" {
            if let Some(object) = value.as_object() {
                let unsupported_iam = object.get("iam").is_some_and(|value| !value.is_null());
                let unsupported_volumes = object
                    .get("volumeMounts")
                    .and_then(Value::as_array)
                    .is_some_and(|values| !values.is_empty());
                if unsupported_iam || unsupported_volumes {
                    return error(
                        StatusCode::BAD_REQUEST,
                        "iam and volumeMounts are not supported.",
                    );
                }
            }
        }
    }

    match state.gen_adapter.send(request).await {
        Ok(response) => response.into_response(),
        Err(error) => adapter_error(error).into_response(),
    }
}

fn allowed(method: &str, path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/alpha/e2b") else {
        return false;
    };
    let rest = rest.trim_matches('/');
    if rest == "pricing" {
        return method == "GET";
    }
    let segments = rest.split('/').collect::<Vec<_>>();
    matches!(
        (method, segments.as_slice()),
        ("POST", ["sandboxes"])
            | ("POST", ["v2", "sandboxes"])
            | ("GET", ["v2", "sandboxes"])
            | ("GET", ["sandboxes", _])
            | ("DELETE", ["sandboxes", _])
            | ("GET", ["sandboxes", _, "metrics"])
            | ("GET", ["sandboxes", _, "logs"])
            | ("POST", ["sandboxes", _, "pause"])
            | ("PUT", ["sandboxes", _, "network"])
            | ("POST", ["sandboxes", _, "timeout"])
            | ("POST", ["sandboxes", _, "connect"])
            | ("POST", ["v2", "sandboxes", _, "connect"])
            | ("PUT", ["sandboxes", _, "ports", _])
            | ("DELETE", ["sandboxes", _, "ports", _])
    )
}

fn error(status: StatusCode, message: &str) -> Response {
    AdapterResponse::json(
        status.as_u16(),
        json!({"code": status.as_u16(), "message": message}),
    )
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_reviewed_sandbox_routes_are_allowed() {
        assert!(allowed("POST", "/alpha/e2b/sandboxes"));
        assert!(allowed("GET", "/alpha/e2b/v2/sandboxes"));
        assert!(allowed("DELETE", "/alpha/e2b/sandboxes/abc"));
        assert!(allowed("PUT", "/alpha/e2b/sandboxes/abc/ports/8080"));
        assert!(!allowed("GET", "/alpha/e2b/sandboxes"));
        assert!(!allowed("POST", "/alpha/e2b/templates"));
        assert!(!allowed("GET", "/alpha/e2b/volumes"));
    }
}
