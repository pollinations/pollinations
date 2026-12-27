use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{
    build_url, fetch_media_link, read_media_link, request_media, GatewayAdapter, GatewayRequest,
    MediaRequestOutcome,
};
use crate::handler_utils::{
    arguments_object, encode_uri_component, get_json, json_result, required_string,
    validate_optional_model,
};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};
use crate::registry::{ModelKind, RegistryAdapter};

pub struct GenerateImageHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
    registry: Option<Arc<dyn RegistryAdapter>>,
}

impl GenerateImageHandler {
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

impl ToolHandler for GenerateImageHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let arguments = arguments_object(arguments)?;
        context.require_api_key()?;
        let prompt = required_string(arguments, "prompt")?;
        let model = arguments.get("model").and_then(Value::as_str);
        if arguments.contains_key("model") && model.is_none() {
            return Err(ToolError::new("model must be a string"));
        }
        validate_optional_model(self.registry.as_deref(), ModelKind::Image, model, context)?;
        let async_flag = parse_async(arguments)?;
        let names = [
            "prompt",
            "model",
            "n",
            "size",
            "resolution",
            "quality",
            "user",
            "image",
            "safe",
            "seed",
            "transparent",
            "guidance_scale",
        ];
        let mut body = Map::new();
        for name in names {
            if let Some(value) = arguments.get(name).filter(|value| !value.is_null()) {
                body.insert(name.to_owned(), value.clone());
            }
        }
        body.insert("prompt".to_owned(), Value::String(prompt.to_owned()));
        body.insert(
            "response_format".to_owned(),
            Value::String("url".to_owned()),
        );
        let url = build_url(&self.api_base_url, "/v1/images/generations", &[])?;
        let request = GatewayRequest::new(url, "POST")
            .with_header("Content-Type", "application/json")
            .with_body(
                serde_json::to_vec(&Value::Object(body))
                    .map_err(|error| ToolError::new(error.to_string()))?,
            );
        match request_media(self.gateway.as_ref(), request, Some(context), async_flag)? {
            MediaRequestOutcome::Job(job) => json_result(&job),
            MediaRequestOutcome::Response(response) => {
                let result: Value = serde_json::from_slice(&response.body)
                    .map_err(|error| ToolError::new(error.to_string()))?;
                let image = result
                    .get("data")
                    .and_then(Value::as_array)
                    .and_then(|data| data.first());
                let media_url = image
                    .and_then(|image| image.get("url"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| ToolError::new("Image API returned no image URL"))?;
                let mime_type = image
                    .and_then(|image| image.get("media_type"))
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream");
                Ok(ToolResult::success(vec![
                    ContentBlock::resource_link(media_url, "Generated image", mime_type),
                    ContentBlock::text(pretty(&result)),
                ]))
            }
        }
    }
}

macro_rules! path_media_handler {
    ($handler:ident, $definition:ident, $tool:literal, $path:literal, $label:literal, $prompt:literal, $kind:expr, $default_model:expr, $validate:expr) => {
        pub struct $handler {
            gateway: Arc<dyn GatewayAdapter>,
            api_base_url: String,
            registry: Option<Arc<dyn RegistryAdapter>>,
        }

        impl $handler {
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

        impl ToolHandler for $handler {
            fn handle(
                &self,
                arguments: &Value,
                context: &RequestContext,
            ) -> Result<ToolResult, ToolError> {
                let arguments = arguments_object(arguments)?;
                context.require_api_key()?;
                let prompt = required_string(arguments, $prompt)?;
                let async_flag = parse_async(arguments)?;
                let mut options = arguments.clone();
                options.remove($prompt);
                options.remove("async");
                if let Some(default_model) = $default_model {
                    if !options.contains_key("model") {
                        options.insert(
                            "model".to_owned(),
                            Value::String(default_model.to_owned()),
                        );
                    }
                }
                let model = options.get("model").and_then(Value::as_str);
                if options.contains_key("model") && model.is_none() {
                    return Err(ToolError::new("model must be a string"));
                }
                if $validate {
                    validate_optional_model(
                        self.registry.as_deref(),
                        $kind,
                        model,
                        context,
                    )?;
                }
                let params = options
                    .iter()
                    .filter(|(_, value)| !value.is_null())
                    .map(|(name, value)| (name.as_str(), value.clone()))
                    .collect::<Vec<_>>();
                let path = format!("/{}/{}", $path, encode_uri_component(prompt));
                let url = build_url(&self.api_base_url, &path, &params)?;
                let outcome = request_media(
                    self.gateway.as_ref(),
                    GatewayRequest::new(url, "GET"),
                    Some(context),
                    async_flag,
                )?;
                match outcome {
                    MediaRequestOutcome::Job(job) => json_result(&job),
                    MediaRequestOutcome::Response(response) => {
                        let link = read_media_link(&response)?;
                        let metadata = media_metadata(
                            $prompt,
                            prompt,
                            &Value::Object(options),
                            &link.media_url,
                            &link.content_type,
                            $tool == "generateAudio",
                        );
                        Ok(ToolResult::success(vec![
                            ContentBlock::resource_link(
                                link.media_url,
                                $label,
                                link.content_type,
                            ),
                            ContentBlock::text(pretty(&metadata)),
                        ]))
                    }
                }
            }
        }

        pub fn $definition() -> ToolDefinition {
            ToolDefinition::new(
                $tool,
                concat!($label, " generation through the Pollinations gateway."),
                json!({
                    "type": "object",
                    "properties": {
                        "model": { "type": "string" },
                        "async": { "type": "boolean" }
                    },
                    "required": [$prompt]
                }),
            )
        }
    };
}

path_media_handler!(
    GenerateVideoHandler,
    generate_video_definition,
    "generateVideo",
    "video",
    "Generated video",
    "prompt",
    ModelKind::Video,
    Some("veo"),
    true
);
path_media_handler!(
    GenerateAudioHandler,
    generate_audio_definition,
    "generateAudio",
    "audio",
    "Generated audio",
    "text",
    ModelKind::Audio,
    None::<&str>,
    false
);
path_media_handler!(
    Generate3DHandler,
    generate_3d_definition,
    "generate3D",
    "3d",
    "Generated 3D model",
    "prompt",
    ModelKind::Model3d,
    None::<&str>,
    true
);

pub type Generate3dHandler = Generate3DHandler;

pub struct GetGenerationJobHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl GetGenerationJobHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for GetGenerationJobHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let arguments = arguments_object(arguments)?;
        context.require_api_key()?;
        let id = required_string(arguments, "id")?;
        if id.len() != 64
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(ToolError::new(
                "Job id must be the 64-character hex id returned by an async generation",
            ));
        }
        let job = get_json(
            self.gateway.as_ref(),
            &self.api_base_url,
            &format!("/v1/jobs/{id}"),
            &[],
            context,
        )?;
        if job.get("status").and_then(Value::as_str) != Some("succeeded") {
            return json_result(&job);
        }
        let result_url = job
            .get("result_url")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::new("Generation job returned no result_url"))?;
        let link = fetch_media_link(
            self.gateway.as_ref(),
            GatewayRequest::new(result_url, "GET"),
            Some(context),
        )?;
        Ok(ToolResult::success(vec![
            ContentBlock::resource_link(link.media_url, "Generated media", link.content_type),
            ContentBlock::text(pretty(&job)),
        ]))
    }
}

pub fn get_generation_job_definition() -> ToolDefinition {
    ToolDefinition::new(
        "getGenerationJob",
        "Poll an async media generation and return its public resource link when it succeeds.",
        json!({
            "type": "object",
            "properties": { "id": { "type": "string", "pattern": "^[0-9a-f]{64}$" } },
            "required": ["id"]
        }),
    )
}

pub fn generate_image_definition() -> ToolDefinition {
    ToolDefinition::new(
        "generateImage",
        "Generate or edit an image and return its public resource link.",
        json!({
            "type": "object",
            "properties": {
                "prompt": { "type": "string" },
                "model": { "type": "string" },
                "async": { "type": "boolean" }
            },
            "required": ["prompt"]
        }),
    )
}

fn parse_async(arguments: &Map<String, Value>) -> Result<bool, ToolError> {
    match arguments.get("async") {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(ToolError::new("async must be a boolean")),
    }
}

fn media_metadata(
    prompt_field: &str,
    prompt: &str,
    options: &Value,
    media_url: &str,
    content_type: &str,
    include_mime: bool,
) -> Value {
    let mut metadata = options.as_object().cloned().unwrap_or_default();
    metadata.insert("url".to_owned(), Value::String(media_url.to_owned()));
    metadata.insert(prompt_field.to_owned(), Value::String(prompt.to_owned()));
    if include_mime {
        metadata.insert(
            "mimeType".to_owned(),
            Value::String(content_type.to_owned()),
        );
    }
    Value::Object(metadata)
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_owned())
}
