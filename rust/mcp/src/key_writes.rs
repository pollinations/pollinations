use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::handler_utils::{arguments_object, encode_uri_component, json_result};
use crate::protocol::{ToolDefinition, ToolResult};

pub struct CreateKeyHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl CreateKeyHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for CreateKeyHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let body = parse_create_arguments(arguments)?;
        call_key(
            self.gateway.as_ref(),
            &self.api_base_url,
            "/account/keys",
            "POST",
            Some(body),
            context,
        )
    }
}

pub struct RevokeKeyHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl RevokeKeyHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for RevokeKeyHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let id = parse_revoke_arguments(arguments)?;
        let path = format!("/account/keys/{}", encode_uri_component(&id));
        call_key(
            self.gateway.as_ref(),
            &self.api_base_url,
            &path,
            "DELETE",
            None,
            context,
        )
    }
}

fn call_key(
    gateway: &dyn GatewayAdapter,
    api_base_url: &str,
    path: &str,
    method: &str,
    body: Option<Value>,
    context: &RequestContext,
) -> Result<ToolResult, ToolError> {
    context.require_api_key()?;
    let url = build_url(api_base_url, path, &[])?;
    let mut request = GatewayRequest::new(url, method);
    if let Some(body) = body {
        let body = serde_json::to_vec(&body).map_err(|error| ToolError::new(error.to_string()))?;
        request = request
            .with_header("Content-Type", "application/json")
            .with_body(body);
    }
    let data = fetch_json_with_auth(gateway, request, Some(context))?;
    json_result(&data)
}

fn parse_create_arguments(arguments: &Value) -> Result<Value, ToolError> {
    let arguments = arguments_object(arguments)?;
    let mut body = Map::new();
    let name = arguments
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| ToolError::new("name must be a non-empty string"))?;
    body.insert("name".to_owned(), Value::String(name.to_owned()));

    if let Some(value) = arguments.get("type") {
        let key_type = value
            .as_str()
            .ok_or_else(|| ToolError::new("type must be 'secret' or 'publishable'"))?;
        if !matches!(key_type, "secret" | "publishable") {
            return Err(ToolError::new("type must be 'secret' or 'publishable'"));
        }
        body.insert("type".to_owned(), Value::String(key_type.to_owned()));
    }
    if let Some(value) = arguments.get("expiresIn") {
        body.insert(
            "expiresIn".to_owned(),
            json!(positive_integer(value, "expiresIn")?),
        );
    }
    if let Some(values) = string_array(arguments, "models")? {
        body.insert("allowedModels".to_owned(), Value::Array(values.clone()));
    }
    if let Some(value) = arguments.get("budget") {
        body.insert(
            "pollenBudget".to_owned(),
            nonnegative_number(value, "budget")?,
        );
    }
    if let Some(values) = string_array(arguments, "permissions")? {
        body.insert(
            "accountPermissions".to_owned(),
            Value::Array(values.clone()),
        );
    }
    if let Some(value) = optional_bool(arguments, "questPollenOnly")? {
        body.insert("questPollenOnly".to_owned(), Value::Bool(value));
    }
    if let Some(values) = string_array(arguments, "redirectUri")? {
        body.insert("redirectUris".to_owned(), Value::Array(values.clone()));
    }
    if let Some(value) = optional_bool(arguments, "earnings")? {
        body.insert("earningsEnabled".to_owned(), Value::Bool(value));
    }
    Ok(Value::Object(body))
}

fn parse_revoke_arguments(arguments: &Value) -> Result<String, ToolError> {
    let arguments = arguments_object(arguments)?;
    arguments
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ToolError::new("id must be a non-empty string"))
}

fn string_array<'a>(
    arguments: &'a Map<String, Value>,
    name: &str,
) -> Result<Option<&'a Vec<Value>>, ToolError> {
    match arguments.get(name) {
        None => Ok(None),
        Some(Value::Array(values)) if values.iter().all(|value| value.is_string()) => {
            Ok(Some(values))
        }
        Some(_) => Err(ToolError::new(format!(
            "{name} must be an array of strings"
        ))),
    }
}

fn optional_bool(arguments: &Map<String, Value>, name: &str) -> Result<Option<bool>, ToolError> {
    match arguments.get(name) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ToolError::new(format!("{name} must be a boolean"))),
    }
}

fn positive_integer(value: &Value, name: &str) -> Result<u64, ToolError> {
    let message = format!("{name} must be a positive integer");
    let number = value
        .as_f64()
        .ok_or_else(|| ToolError::new(message.clone()))?;
    if !number.is_finite() || number.fract() != 0.0 || number < 1.0 || number > u64::MAX as f64 {
        return Err(ToolError::new(message));
    }
    Ok(number as u64)
}

fn nonnegative_number(value: &Value, name: &str) -> Result<Value, ToolError> {
    let valid = value
        .as_f64()
        .map(|number| number.is_finite() && number >= 0.0)
        .unwrap_or(false);
    if !valid {
        return Err(ToolError::new(format!(
            "{name} must be a nonnegative number"
        )));
    }
    Ok(value.clone())
}

pub fn create_key_definition() -> ToolDefinition {
    ToolDefinition::new(
        "createKey",
        "Create an API key (`polli keys create`). The full key is returned once; show it to the user and never store it. Requires 'account:keys' permission.",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "type": { "type": "string", "enum": ["secret", "publishable"] },
                "expiresIn": { "type": "integer", "minimum": 1 },
                "models": { "type": "array", "items": { "type": "string" } },
                "budget": { "type": "number", "minimum": 0 },
                "permissions": { "type": "array", "items": { "type": "string" } },
                "questPollenOnly": { "type": "boolean" },
                "redirectUri": { "type": "array", "items": { "type": "string" } },
                "earnings": { "type": "boolean" }
            },
            "required": ["name"]
        }),
    )
}

pub fn revoke_key_definition() -> ToolDefinition {
    ToolDefinition::new(
        "revokeKey",
        "Revoke an API key by id (`polli keys revoke`). Requires 'account:keys' permission.",
        json!({
            "type": "object",
            "properties": {
                "id": { "type": "string" }
            },
            "required": ["id"]
        }),
    )
}
