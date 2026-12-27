use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::GatewayAdapter;
use crate::handler_utils::{arguments_object, get_json, json_result, query_params};
use crate::protocol::{ToolDefinition, ToolResult};
use crate::registry::ModelKind;

pub struct ListModelsHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl ListModelsHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for ListModelsHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let arguments = arguments_object(arguments)?;
        let type_name = match arguments.get("type") {
            None => "all",
            Some(Value::String(value)) => value.as_str(),
            Some(_) => return Err(ToolError::new("type must be a string")),
        };
        let catalog_category = matches!(type_name, "realtime" | "decision" | "safety");
        let kind = if catalog_category {
            ModelKind::All
        } else {
            ModelKind::from_name(type_name)
                .ok_or_else(|| ToolError::new(format!("Unknown model type: {type_name}")))?
        };
        let mut params = query_params(arguments, &["community", "free", "agent", "query", "limit"]);
        if let Some(capabilities) = arguments.get("capabilities") {
            let capabilities = capabilities
                .as_array()
                .ok_or_else(|| ToolError::new("capabilities must be an array of strings"))?;
            let mut values = Vec::with_capacity(capabilities.len());
            for capability in capabilities {
                values.push(
                    capability.as_str().ok_or_else(|| {
                        ToolError::new("capabilities must be an array of strings")
                    })?,
                );
            }
            params.push(("capabilities", Value::String(values.join(","))));
        }
        if catalog_category {
            params.push(("category", Value::String(type_name.to_owned())));
        }
        if let Some(limit) = arguments.get("limit") {
            let number = limit
                .as_f64()
                .filter(|number| number.is_finite() && number.fract() == 0.0)
                .ok_or_else(|| ToolError::new("limit must be an integer between 1 and 500"))?;
            if !(1.0..=500.0).contains(&number) {
                return Err(ToolError::new("limit must be an integer between 1 and 500"));
            }
        }
        let models = get_json(
            self.gateway.as_ref(),
            &self.api_base_url,
            kind.path(),
            &params,
            context,
        )?;
        json_result(&models)
    }
}

pub fn list_models_definition() -> ToolDefinition {
    ToolDefinition::new(
        "listModels",
        "Call before claiming that a named model or agent is unavailable. Returns live canonical names, aliases, capabilities, voices, endpoints, and pricing.",
        json!({
            "type": "object",
            "properties": {
                "type": {
                    "type": "string",
                    "enum": ["all", "text", "image", "video", "audio", "embedding", "3d", "realtime", "decision", "safety"]
                },
                "community": { "type": "boolean" },
                "free": { "type": "boolean" },
                "agent": { "type": "boolean" },
                "query": { "type": "string" },
                "capabilities": { "type": "array", "items": { "type": "string" } },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500 }
            }
        }),
    )
}
