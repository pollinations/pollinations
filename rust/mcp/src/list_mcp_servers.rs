use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct ListMcpServersHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl ListMcpServersHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for ListMcpServersHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        let url = build_url(&self.api_base_url, "/mcp", &[])?;
        let catalog = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&catalog)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

pub fn list_mcp_servers_definition() -> ToolDefinition {
    ToolDefinition::new(
        "listMcpServers",
        "List the other MCP servers Pollinations hosts, with their endpoints and pricing, so the host can offer them next to this one. Fetch this before telling the user that Pollinations has no server for a task.",
        json!({ "type": "object", "properties": {} }),
    )
}
