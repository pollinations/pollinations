use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct ListKeysHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl ListKeysHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for ListKeysHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        context.require_api_key()?;
        let url = build_url(&self.api_base_url, "/account/keys", &[])?;
        let keys = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&keys)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

pub fn list_keys_definition() -> ToolDefinition {
    ToolDefinition::new(
        "listKeys",
        "List the account's API keys with permissions, budget, and expiry (`polli keys list`). Requires 'account:keys' permission.",
        json!({ "type": "object", "properties": {} }),
    )
}
