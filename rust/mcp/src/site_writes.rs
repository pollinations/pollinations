use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct DeploySiteHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl DeploySiteHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for DeploySiteHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let (name, files) = parse_deploy_arguments(arguments)?;
        call_site(
            self.gateway.as_ref(),
            &self.api_base_url,
            &name,
            "PUT",
            Some(json!({ "files": files })),
            context,
        )
    }
}

pub struct DeleteSiteHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl DeleteSiteHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for DeleteSiteHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let name = parse_delete_arguments(arguments)?;
        call_site(
            self.gateway.as_ref(),
            &self.api_base_url,
            &name,
            "DELETE",
            None,
            context,
        )
    }
}

fn call_site(
    gateway: &dyn GatewayAdapter,
    api_base_url: &str,
    name: &str,
    method: &str,
    body: Option<Value>,
    context: &RequestContext,
) -> Result<ToolResult, ToolError> {
    context.require_api_key()?;
    let url = build_url(api_base_url, &site_path(name), &[])?;
    let mut request = GatewayRequest::new(url, method);
    if let Some(body) = body {
        let body = serde_json::to_vec(&body).map_err(|error| ToolError::new(error.to_string()))?;
        request = request
            .with_header("Content-Type", "application/json")
            .with_body(body);
    }
    let data = fetch_json_with_auth(gateway, request, Some(context))?;
    let text =
        serde_json::to_string_pretty(&data).map_err(|error| ToolError::new(error.to_string()))?;
    Ok(ToolResult::success(vec![ContentBlock::text(text)]))
}

fn arguments_object(arguments: &Value) -> Result<&Map<String, Value>, ToolError> {
    arguments
        .as_object()
        .ok_or_else(|| ToolError::new("Tool arguments must be a JSON object"))
}

fn parse_site_name(arguments: &Map<String, Value>) -> Result<String, ToolError> {
    arguments
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| ToolError::new("name must be a string"))
}

fn parse_deploy_arguments(arguments: &Value) -> Result<(String, Value), ToolError> {
    let arguments = arguments_object(arguments)?;
    let name = parse_site_name(arguments)?;
    let files = arguments.get("files").cloned().ok_or_else(invalid_files)?;
    validate_files(&files)?;
    Ok((name, files))
}

fn parse_delete_arguments(arguments: &Value) -> Result<String, ToolError> {
    let arguments = arguments_object(arguments)?;
    parse_site_name(arguments)
}

fn validate_files(files: &Value) -> Result<(), ToolError> {
    let files = files.as_array().ok_or_else(invalid_files)?;
    if files.is_empty() {
        return Err(invalid_files());
    }
    for file in files {
        let file = file.as_object().ok_or_else(invalid_file)?;
        if !matches!(file.get("file"), Some(Value::String(_)))
            || !matches!(file.get("data"), Some(Value::String(_)))
        {
            return Err(invalid_file());
        }
        if let Some(encoding) = file.get("encoding") {
            let valid = encoding
                .as_str()
                .map(|encoding| matches!(encoding, "utf-8" | "base64"))
                .unwrap_or(false);
            if !valid {
                return Err(invalid_encoding());
            }
        }
    }
    Ok(())
}

fn invalid_files() -> ToolError {
    ToolError::new("files must be a non-empty array")
}

fn invalid_file() -> ToolError {
    ToolError::new("each file must be an object with string file and data fields")
}

fn invalid_encoding() -> ToolError {
    ToolError::new("file encoding must be 'utf-8' or 'base64'")
}

fn site_path(name: &str) -> String {
    format!("/account/sites/{}", encode_uri_component(name))
}

fn encode_uri_component(value: &str) -> String {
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

pub fn deploy_site_definition() -> ToolDefinition {
    ToolDefinition::new(
        "deploySite",
        "Publish a static site at https://<name>.pollinations.app, replacing what was there (`polli sites deploy`). Send every file inline; index.html is required. The REST API accepts up to 5 MB inline, but the MCP transport caps the request body at 4 MiB, so use `polli sites deploy` or the site upload API for larger sites. The first deploy claims the name. Requires 'account:machines' permission.",
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Site name: 3-32 lowercase letters, digits and hyphens, starting with a letter"
                },
                "files": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "properties": {
                            "file": {
                                "type": "string",
                                "description": "Path, e.g. index.html or assets/app.js"
                            },
                            "data": { "type": "string", "description": "File content" },
                            "encoding": {
                                "type": "string",
                                "enum": ["utf-8", "base64"],
                                "description": "utf-8 (default) for text, base64 for images and other binary files"
                            }
                        },
                        "required": ["file", "data"]
                    }
                }
            },
            "required": ["name", "files"]
        }),
    )
}

pub fn delete_site_definition() -> ToolDefinition {
    ToolDefinition::new(
        "deleteSite",
        "Take a site offline and free its name (`polli sites delete`). Requires 'account:machines' permission.",
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Site name: 3-32 lowercase letters, digits and hyphens, starting with a letter"
                }
            },
            "required": ["name"]
        }),
    )
}
