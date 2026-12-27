use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct GetUsageHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl GetUsageHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for GetUsageHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let args = parse_usage_args(arguments)?;
        context.require_api_key()?;
        let UsageArgs {
            daily,
            days,
            limit,
            models,
            api_key_ids,
        } = args;
        let mut params: Vec<(&str, Value)> = Vec::new();
        if let Some(days) = days {
            params.push(("days", json!(days)));
        }
        if daily {
            if let Some(api_key_ids) = api_key_ids {
                params.push(("api_key_ids", Value::String(api_key_ids)));
            }
        } else {
            params.push(("limit", json!(limit)));
            if let Some(models) = models {
                params.push(("models", Value::String(models)));
            }
            if let Some(api_key_ids) = api_key_ids {
                params.push(("api_key_ids", Value::String(api_key_ids)));
            }
        }
        let path = if daily {
            "/account/usage/daily"
        } else {
            "/account/usage"
        };
        let url = build_url(&self.api_base_url, path, &params)?;
        let usage = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&usage)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

struct UsageArgs {
    daily: bool,
    days: Option<u64>,
    limit: u64,
    models: Option<String>,
    api_key_ids: Option<String>,
}

fn parse_usage_args(arguments: &Value) -> Result<UsageArgs, ToolError> {
    let arguments = arguments
        .as_object()
        .ok_or_else(|| ToolError::new("Tool arguments must be a JSON object"))?;
    let daily = match arguments.get("daily") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(ToolError::new("daily must be a boolean")),
    };
    let days = match arguments.get("days") {
        None => None,
        Some(value) => {
            let message = "days must be an integer between 1 and 90";
            let number = parse_integer(value, message)?;
            if number < 1.0 || number > 90.0 {
                return Err(ToolError::new(message));
            }
            Some(number as u64)
        }
    };
    let limit = match arguments.get("limit") {
        None => 20,
        Some(value) => {
            let message = "limit must be an integer greater than or equal to 1";
            let number = parse_integer(value, message)?;
            if number < 1.0 || number > u64::MAX as f64 {
                return Err(ToolError::new(message));
            }
            number as u64
        }
    };
    let models = parse_joined_strings(arguments.get("model"), "model")?;
    let api_key_ids = parse_joined_strings(arguments.get("key"), "key")?;
    Ok(UsageArgs {
        daily,
        days,
        limit,
        models,
        api_key_ids,
    })
}

fn parse_integer(value: &Value, message: &str) -> Result<f64, ToolError> {
    let number = value.as_f64().ok_or_else(|| ToolError::new(message))?;
    if !number.is_finite() || number.fract() != 0.0 {
        return Err(ToolError::new(message));
    }
    Ok(number)
}

fn parse_joined_strings(value: Option<&Value>, name: &str) -> Result<Option<String>, ToolError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let message = format!("{name} must be an array of strings");
    let values = value
        .as_array()
        .ok_or_else(|| ToolError::new(message.clone()))?;
    let mut strings = Vec::with_capacity(values.len());
    for value in values {
        let Some(value) = value.as_str() else {
            return Err(ToolError::new(message));
        };
        strings.push(value.to_owned());
    }
    Ok(Some(strings.join(",")))
}

pub fn get_usage_definition() -> ToolDefinition {
    ToolDefinition::new(
        "getUsage",
        "List recent requests with model, tokens, and cost (like `polli usage --history`), or set daily=true for a per-day summary (`polli usage --daily`). A call to an agent is listed under the models the agent called, not under the agent. Requires 'account:usage' permission.",
        json!({
            "type": "object",
            "properties": {
                "daily": {
                    "type": "boolean",
                    "description": "Daily summary by date, key, and model"
                },
                "days": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 90,
                    "description": "Rolling window in days, max 90"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "default": 20,
                    "description": "Number of requests to return (history only)"
                },
                "model": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Only these model ids (history only)"
                },
                "key": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Only these API key ids, from listKeys"
                }
            }
        }),
    )
}
