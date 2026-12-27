use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::Response,
};
use pollinations_registry::{
    get_mcp_server_definition, MCP_USAGE_HEADERS, MCP_USER_GITHUB_HEADER, MCP_USER_ID_HEADER,
};
use serde_json::{json, Value};

use crate::{
    adapters::{adapter_error, request_from_axum, AdapterResponse},
    auth::{require_api_key, strip_key_query},
    text, AppState,
};

const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

pub async fn dispatch(
    State(state): State<AppState>,
    Path(server_id): Path<String>,
    request: Request,
) -> Response {
    let Some(server) = get_mcp_server_definition(&server_id) else {
        return text::error_response(StatusCode::NOT_FOUND, "MCP server not found");
    };
    let mut request = match request_from_axum(request, MAX_BODY_BYTES).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    let api_key = match require_api_key(&request) {
        Ok(key) => key,
        Err(response) => return response.into_response(),
    };

    if request.method != "GET" && request.method != "HEAD" {
        if let Err(response) = validate_json_rpc(&request.body) {
            return response.into_response();
        }
    }

    request.path = strip_key_query(&request.path);
    request.remove_header("authorization");
    request.remove_header("x-api-key");
    request.remove_header("cookie");
    request.remove_header(MCP_USER_ID_HEADER);
    request.remove_header(MCP_USER_GITHUB_HEADER);
    for (_, name) in MCP_USAGE_HEADERS {
        request.remove_header(name);
    }
    if server.forward_authorization == Some(true) {
        request.set_header("authorization", format!("Bearer {api_key}"));
    }

    match state.gen_adapter.send(request).await {
        Ok(mut response) => {
            for (_, name) in MCP_USAGE_HEADERS {
                response.remove_header(name);
            }
            response.into_response()
        }
        Err(error) => adapter_error(error).into_response(),
    }
}

fn validate_json_rpc(body: &[u8]) -> Result<(), AdapterResponse> {
    let value: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => return Err(json_rpc_error(Value::Null, -32700, "Parse error")),
    };
    if value.is_array() {
        return Err(AdapterResponse::json(
            StatusCode::BAD_REQUEST.as_u16(),
            json!({
                "error": "invalid_request",
                "message": "MCP batch requests are not supported"
            }),
        ));
    }
    let Some(object) = value.as_object() else {
        return Err(json_rpc_error(Value::Null, -32600, "Invalid Request"));
    };
    let id = object.get("id").cloned().unwrap_or(Value::Null);
    let valid_id = object
        .get("id")
        .is_none_or(|id| id.is_null() || id.is_string() || id.is_number());
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || object
            .get("method")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || !valid_id
    {
        return Err(json_rpc_error(id, -32600, "Invalid Request"));
    }
    if object.get("method").and_then(Value::as_str) == Some("tools/call") {
        let params = object.get("params");
        let valid_name = params
            .and_then(|params| params.get("name"))
            .and_then(Value::as_str)
            .is_some_and(|name| !name.is_empty());
        let valid_arguments = params
            .and_then(|params| params.get("arguments"))
            .is_none_or(Value::is_object);
        if !valid_name || !valid_arguments {
            return Err(json_rpc_error(id, -32602, "Invalid params"));
        }
    }
    Ok(())
}

fn json_rpc_error(id: Value, code: i64, message: &str) -> AdapterResponse {
    AdapterResponse::json(
        StatusCode::BAD_REQUEST.as_u16(),
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": code, "message": message}
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_single_json_rpc_requests() {
        assert!(validate_json_rpc(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).is_ok());
        assert!(validate_json_rpc(br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{}}}"#).is_ok());
        assert!(validate_json_rpc(br#"{"jsonrpc":"2.0","id":true,"method":"ping"}"#).is_err());
        assert!(validate_json_rpc(b"[]").is_err());
        assert!(validate_json_rpc(b"not json").is_err());
    }
}
