use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct GetModelStatusHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl GetModelStatusHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for GetModelStatusHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let minutes = parse_minutes(arguments)?;
        let params = match minutes {
            Some(minutes) => vec![("minutes", json!(minutes))],
            None => Vec::new(),
        };
        let url = build_url(&self.api_base_url, "/models/status", &params)?;
        let status = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&status)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

fn parse_minutes(arguments: &Value) -> Result<Option<u32>, ToolError> {
    let arguments = arguments
        .as_object()
        .ok_or_else(|| ToolError::new("Tool arguments must be a JSON object"))?;
    let Some(value) = arguments.get("minutes") else {
        return Ok(None);
    };
    let number = value.as_f64().ok_or_else(invalid_minutes)?;
    if !number.is_finite() || number.fract() != 0.0 || number < 1.0 || number > 10080.0 {
        return Err(invalid_minutes());
    }
    Ok(Some(number as u32))
}

fn invalid_minutes() -> ToolError {
    ToolError::new("minutes must be an integer between 1 and 10080")
}

pub fn get_model_status_definition() -> ToolDefinition {
    ToolDefinition::new(
        "getModelStatus",
        "Return recent per-model and per-route request counts, errors, fallback rescues, and latency from GET /models/status.",
        json!({
            "type": "object",
            "properties": {
                "minutes": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 10080,
                    "description": "Rolling window in minutes (default: 60)"
                }
            }
        }),
    )
}
