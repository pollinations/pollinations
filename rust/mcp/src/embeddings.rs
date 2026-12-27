use std::sync::Arc;

use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::GatewayAdapter;
use crate::handler_utils::{
    arguments_object, json_result, post_json, validate_optional_model, without_nulls,
};
use crate::protocol::{ToolDefinition, ToolResult};
use crate::registry::{ModelKind, RegistryAdapter};

pub struct CreateEmbeddingsHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
    registry: Option<Arc<dyn RegistryAdapter>>,
}

impl CreateEmbeddingsHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
            registry: None,
        }
    }

    pub fn with_registry(mut self, registry: Arc<dyn RegistryAdapter>) -> Self {
        self.registry = Some(registry);
        self
    }

    pub fn new_with_registry(
        gateway: Arc<dyn GatewayAdapter>,
        registry: Arc<dyn RegistryAdapter>,
        api_base_url: impl Into<String>,
    ) -> Self {
        Self::new(gateway, api_base_url).with_registry(registry)
    }
}

impl ToolHandler for CreateEmbeddingsHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let arguments = arguments_object(arguments)?;
        context.require_api_key()?;
        if !valid_input(arguments.get("input")) {
            return Err(ToolError::new(
                "input must be text, a content part, or a non-empty array",
            ));
        }
        let model = match arguments.get("model") {
            None => None,
            Some(Value::String(model)) if !model.is_empty() => Some(model.as_str()),
            Some(_) => return Err(ToolError::new("model must be a non-empty string")),
        };
        if let Some(dimensions) = arguments.get("dimensions") {
            let valid = dimensions
                .as_f64()
                .map(|number| {
                    number.is_finite()
                        && number.fract() == 0.0
                        && (128.0..=4096.0).contains(&number)
                })
                .unwrap_or(false);
            if !valid {
                return Err(ToolError::new(
                    "dimensions must be an integer between 128 and 4096",
                ));
            }
        }
        validate_optional_model(
            self.registry.as_deref(),
            ModelKind::Embedding,
            model,
            context,
        )?;
        let result = post_json(
            self.gateway.as_ref(),
            &self.api_base_url,
            "/v1/embeddings",
            without_nulls(&Value::Object(arguments.clone())),
            context,
        )?;
        json_result(&result)
    }
}

fn valid_input(value: Option<&Value>) -> bool {
    match value {
        Some(Value::String(input)) => !input.is_empty(),
        Some(value @ Value::Object(_)) => valid_content_part(value),
        Some(Value::Array(inputs)) if !inputs.is_empty() => {
            let strings = inputs.iter().all(|input| {
                input
                    .as_str()
                    .map(|input| !input.is_empty())
                    .unwrap_or(false)
            });
            (strings && inputs.len() <= 32) || inputs.iter().all(valid_content_part)
        }
        _ => false,
    }
}

fn valid_content_part(value: &Value) -> bool {
    let Some(part) = value.as_object() else {
        return false;
    };
    match part.get("type").and_then(Value::as_str) {
        Some("text") => part
            .get("text")
            .and_then(Value::as_str)
            .map(|text| !text.is_empty())
            .unwrap_or(false),
        Some("image_url") => valid_url(part.get("image_url")),
        Some("input_audio") => {
            let Some(audio) = part.get("input_audio").and_then(Value::as_object) else {
                return false;
            };
            ["data", "format"].iter().all(|field| {
                audio
                    .get(*field)
                    .and_then(Value::as_str)
                    .map(|value| !value.is_empty())
                    .unwrap_or(false)
            })
        }
        Some("video_url") => {
            valid_url(part.get("video_url"))
                && part
                    .get("video_url")
                    .and_then(Value::as_object)
                    .and_then(|video| video.get("mime_type"))
                    .map(|mime| mime.is_string())
                    .unwrap_or(true)
        }
        _ => false,
    }
}

fn valid_url(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_object)
        .and_then(|value| value.get("url"))
        .and_then(Value::as_str)
        .map(|url| !url.is_empty())
        .unwrap_or(false)
}

pub fn create_embeddings_definition() -> ToolDefinition {
    ToolDefinition::new(
        "createEmbeddings",
        "Create OpenAI-compatible text or multimodal embeddings through POST /v1/embeddings.",
        json!({
            "type": "object",
            "properties": {
                "input": {},
                "model": { "type": "string" },
                "dimensions": { "type": "integer", "minimum": 128, "maximum": 4096 },
                "task_type": { "type": "string" },
                "input_type": { "type": "string", "enum": ["query", "document"] },
                "encoding_format": { "type": "string", "enum": ["float", "base64"] }
            },
            "required": ["input"]
        }),
    )
}
