use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct GetEarningsHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl GetEarningsHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for GetEarningsHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let days = parse_days(arguments)?;
        context.require_api_key()?;
        let params = match days {
            Some(days) => vec![("days", json!(days))],
            None => Vec::new(),
        };
        let url = build_url(&self.api_base_url, "/account/earnings", &params)?;
        let earnings = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&earnings)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

fn parse_days(arguments: &Value) -> Result<Option<u64>, ToolError> {
    let arguments = arguments
        .as_object()
        .ok_or_else(|| ToolError::new("Tool arguments must be a JSON object"))?;
    let Some(value) = arguments.get("days") else {
        return Ok(None);
    };
    let number = value.as_f64().ok_or_else(invalid_days)?;
    if !number.is_finite() || number.fract() != 0.0 || number < 1.0 || number > u64::MAX as f64 {
        return Err(invalid_days());
    }
    Ok(Some(number as u64))
}

fn invalid_days() -> ToolError {
    ToolError::new("days must be an integer greater than or equal to 1")
}

pub fn get_earnings_definition() -> ToolDefinition {
    ToolDefinition::new(
        "getEarnings",
        "Show developer earnings from apps using Pollinations Pay and community models, per day and per entity (`polli earnings`). Requires 'account:usage' permission.",
        json!({
            "type": "object",
            "properties": {
                "days": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Rolling window in days"
                }
            }
        }),
    )
}
