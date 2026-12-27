use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct ListSitesHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl ListSitesHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for ListSitesHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        context.require_api_key()?;
        let url = build_url(&self.api_base_url, "/account/sites", &[])?;
        let sites = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let text = serde_json::to_string_pretty(&sites)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

pub fn list_sites_definition() -> ToolDefinition {
    ToolDefinition::new(
        "listSites",
        "List the account's static sites at https://<name>.pollinations.app and the site limits (`polli sites list`). Requires 'account:machines' permission.",
        json!({ "type": "object", "properties": {} }),
    )
}
