use serde_json::{Map, Value};

use crate::dispatch::{RequestContext, ToolError};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolResult};
use crate::registry::{validate_model, ModelKind, RegistryAdapter};

pub(crate) fn arguments_object(arguments: &Value) -> Result<&Map<String, Value>, ToolError> {
    arguments
        .as_object()
        .ok_or_else(|| ToolError::new("Tool arguments must be a JSON object"))
}

pub(crate) fn json_result(value: &Value) -> Result<ToolResult, ToolError> {
    let text =
        serde_json::to_string_pretty(value).map_err(|error| ToolError::new(error.to_string()))?;
    Ok(ToolResult::success(vec![ContentBlock::text(text)]))
}

pub(crate) fn text_result(text: impl Into<String>) -> ToolResult {
    ToolResult::success(vec![ContentBlock::text(text)])
}

pub(crate) fn get_json(
    gateway: &dyn GatewayAdapter,
    base: &str,
    path: &str,
    params: &[(&str, Value)],
    context: &RequestContext,
) -> Result<Value, ToolError> {
    let url = build_url(base, path, params)?;
    fetch_json_with_auth(gateway, GatewayRequest::new(url, "GET"), Some(context))
}

pub(crate) fn post_json(
    gateway: &dyn GatewayAdapter,
    base: &str,
    path: &str,
    body: Value,
    context: &RequestContext,
) -> Result<Value, ToolError> {
    let url = build_url(base, path, &[])?;
    let body = serde_json::to_vec(&body).map_err(|error| ToolError::new(error.to_string()))?;
    fetch_json_with_auth(
        gateway,
        GatewayRequest::new(url, "POST")
            .with_header("Content-Type", "application/json")
            .with_body(body),
        Some(context),
    )
}

pub(crate) fn query_params(
    arguments: &Map<String, Value>,
    names: &[&'static str],
) -> Vec<(&'static str, Value)> {
    names
        .iter()
        .filter_map(|name| {
            arguments
                .get(*name)
                .filter(|value| !value.is_null())
                .map(|value| (*name, value.clone()))
        })
        .collect()
}

pub(crate) fn without_nulls(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub(crate) fn encode_uri_component(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut encoded = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    encoded
}

pub(crate) fn validate_optional_model(
    registry: Option<&dyn RegistryAdapter>,
    kind: ModelKind,
    model: Option<&str>,
    context: &RequestContext,
) -> Result<(), ToolError> {
    let Some(registry) = registry else {
        return Ok(());
    };
    let Some(model) = model.filter(|model| !model.is_empty()) else {
        return Ok(());
    };
    let validation = validate_model(registry, kind, model, Some(context))?;
    if validation.valid {
        return Ok(());
    }
    let suggestions = validation.suggestions.unwrap_or_default().join(", ");
    Err(ToolError::new(format!(
        "{} Did you mean: {}? Use listModels to see available models.",
        validation
            .error
            .unwrap_or_else(|| "Unknown model.".to_owned()),
        suggestions
    )))
}

pub(crate) fn required_string<'a>(
    arguments: &'a Map<String, Value>,
    name: &str,
) -> Result<&'a str, ToolError> {
    arguments
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ToolError::new(format!("{name} must be a non-empty string")))
}
