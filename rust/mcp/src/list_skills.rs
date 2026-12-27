use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub struct ListSkillsHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl ListSkillsHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for ListSkillsHandler {
    fn handle(
        &self,
        arguments: &Value,
        _context: &RequestContext,
    ) -> Result<ToolResult, ToolError> {
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        let url = build_url(
            &self.api_base_url,
            "/.well-known/agent-skills/index.json",
            &[],
        )?;
        let index =
            fetch_json_with_auth(self.gateway.as_ref(), GatewayRequest::new(url, "GET"), None)?;
        let text = serde_json::to_string_pretty(&index)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

pub fn list_skills_definition() -> ToolDefinition {
    ToolDefinition::new(
        "listSkills",
        "List Pollinations' published Agent Skills with their descriptions, artifact URLs, and SHA-256 digests.",
        json!({ "type": "object", "properties": {} }),
    )
}
