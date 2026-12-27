use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, GatewayAdapter, GatewayRequest};
use crate::handler_utils::{arguments_object, post_json, validate_optional_model, without_nulls};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};
use crate::registry::{ModelKind, RegistryAdapter};
use crate::streaming::{CancellationToken, SseResponse};

const TEXT_BODY_FIELDS: &[&str] = &[
    "messages",
    "system",
    "metadata",
    "model",
    "temperature",
    "max_tokens",
    "max_completion_tokens",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "repetition_penalty",
    "seed",
    "stop",
    "response_format",
    "reasoning_effort",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "functions",
    "function_call",
    "modalities",
    "audio",
    "logprobs",
    "top_logprobs",
    "logit_bias",
    "user",
    "safe",
    "prompt_cache_key",
    "prompt_cache_options",
    "prompt_cache_retention",
];

pub struct GenerateTextHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
    registry: Option<Arc<dyn RegistryAdapter>>,
}

impl GenerateTextHandler {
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

    pub fn handle_streaming(
        &self,
        arguments: &Value,
        context: &RequestContext,
    ) -> Result<SseResponse, ToolError> {
        self.handle_streaming_with_cancellation(arguments, context, CancellationToken::new())
    }

    pub fn handle_streaming_with_cancellation(
        &self,
        arguments: &Value,
        context: &RequestContext,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        let prepared = self.prepare(arguments, context, true)?;
        let url = build_url(&self.api_base_url, "/v1/chat/completions", &[])?;
        let body = serde_json::to_vec(&prepared.body)
            .map_err(|error| ToolError::new(error.to_string()))?;
        let mut request = GatewayRequest::new(url, "POST")
            .with_header("Content-Type", "application/json")
            .with_body(body);
        for (name, value) in context.auth_headers() {
            request = request.with_header(name, value);
        }
        self.gateway.send_streaming(request, cancellation)
    }

    fn prepare(
        &self,
        arguments: &Value,
        context: &RequestContext,
        streaming: bool,
    ) -> Result<PreparedText, ToolError> {
        let arguments = arguments_object(arguments)?;
        context.require_api_key()?;
        let messages = match arguments.get("messages") {
            Some(Value::Array(messages)) if !messages.is_empty() => messages,
            _ => {
                return Err(ToolError::new(
                    "Messages array is required and must not be empty",
                ));
            }
        };
        for message in messages {
            let message = message
                .as_object()
                .ok_or_else(|| ToolError::new("Each message must be an object"))?;
            let role = message
                .get("role")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::new("Each message must have a string role"))?;
            if !matches!(
                role,
                "system" | "user" | "assistant" | "tool" | "function" | "developer"
            ) {
                return Err(ToolError::new(format!("Unsupported message role: {role}")));
            }
        }
        let model = match arguments.get("model") {
            None => "openai",
            Some(Value::String(model)) => model.as_str(),
            Some(_) => return Err(ToolError::new("model must be a string")),
        };
        validate_optional_model(
            self.registry.as_deref(),
            ModelKind::Text,
            Some(model),
            context,
        )?;
        let audio_format = arguments
            .get("audio")
            .and_then(Value::as_object)
            .and_then(|audio| audio.get("format"))
            .and_then(Value::as_str)
            .unwrap_or("mp3")
            .to_owned();
        let mut body = Map::new();
        for field in TEXT_BODY_FIELDS {
            if let Some(value) = arguments.get(*field).filter(|value| !value.is_null()) {
                body.insert((*field).to_owned(), value.clone());
            }
        }
        if streaming {
            body.insert("stream".to_owned(), Value::Bool(true));
            if let Some(options) = arguments
                .get("stream_options")
                .filter(|value| !value.is_null())
            {
                body.insert("stream_options".to_owned(), options.clone());
            }
        }
        if !arguments.contains_key("model") {
            body.insert("model".to_owned(), Value::String(model.to_owned()));
        }
        Ok(PreparedText {
            body: without_nulls(&Value::Object(body)),
            audio_format,
        })
    }
}

struct PreparedText {
    body: Value,
    audio_format: String,
}

impl ToolHandler for GenerateTextHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let prepared = self.prepare(arguments, context, false)?;
        let result = post_json(
            self.gateway.as_ref(),
            &self.api_base_url,
            "/v1/chat/completions",
            prepared.body,
            context,
        )?;
        shape_text_response(&result, &prepared.audio_format)
    }
}

fn shape_text_response(result: &Value, audio_format: &str) -> Result<ToolResult, ToolError> {
    if let Some(error) = result.get("error").filter(|error| !error.is_null()) {
        let message = error
            .as_str()
            .map(str::to_owned)
            .or_else(|| {
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "Chat completion failed".to_owned());
        return Err(ToolError::new(message));
    }
    let choices = result.get("choices").and_then(Value::as_array);
    if choices
        .into_iter()
        .flatten()
        .any(|choice| choice.get("finish_reason").and_then(Value::as_str) == Some("error"))
    {
        return Err(ToolError::new("Chat completion failed"));
    }
    let choice = choices.and_then(|choices| choices.first());
    let message = choice.and_then(|choice| choice.get("message"));
    let mut content = Vec::new();
    if let Some(message) = message {
        if let Some(text) = message.get("content").filter(|value| !value.is_null()) {
            if text.as_str() != Some("") {
                content.push(ContentBlock::text(match text {
                    Value::String(text) => text.clone(),
                    other => pretty(other),
                }));
            }
        }
        if let Some(refusal) = message
            .get("refusal")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            content.push(ContentBlock::text(refusal));
        }
        if let Some(reasoning) = message.get("reasoning_content").filter(|v| !v.is_null()) {
            content.push(ContentBlock::text(pretty(&json!({
                "reasoning": reasoning
            }))));
        }
        if let Some(tool_calls) = message
            .get("tool_calls")
            .and_then(Value::as_array)
            .filter(|calls| !calls.is_empty())
        {
            content.push(ContentBlock::text(pretty(&json!({
                "tool_calls": tool_calls
            }))));
        }
        if let Some(function_call) = message.get("function_call").filter(|v| !v.is_null()) {
            content.push(ContentBlock::text(pretty(&json!({
                "function_call": function_call
            }))));
        }
        if let Some(audio) = message.get("audio").and_then(Value::as_object) {
            if let Some(data) = audio.get("data").and_then(Value::as_str) {
                let format = audio_format;
                let mime_type = match format {
                    "mp3" => "audio/mpeg".to_owned(),
                    "pcm16" => "audio/pcm".to_owned(),
                    other => format!("audio/{other}"),
                };
                content.push(ContentBlock::Audio {
                    data: data.to_owned(),
                    mime_type,
                });
                if let Some(transcript) = audio.get("transcript").filter(|v| !v.is_null()) {
                    content.push(ContentBlock::text(pretty(&json!({
                        "audio_transcript": transcript
                    }))));
                }
            }
        }
    }
    if let Some(citations) = result
        .get("citations")
        .and_then(Value::as_array)
        .filter(|citations| !citations.is_empty())
    {
        content.push(ContentBlock::text(pretty(&json!({
            "citations": citations
        }))));
    }
    let mut metadata = Map::new();
    if let Some(model) = result.get("model").filter(|value| !value.is_null()) {
        metadata.insert("model".to_owned(), model.clone());
    }
    if let Some(usage) = result.get("usage").filter(|value| !value.is_null()) {
        metadata.insert("usage".to_owned(), usage.clone());
    }
    if let Some(choice) = choice {
        if let Some(finish_reason) = choice.get("finish_reason").filter(|v| !v.is_null()) {
            metadata.insert("finish_reason".to_owned(), finish_reason.clone());
        }
        if let Some(logprobs) = choice.get("logprobs").filter(|v| !v.is_null()) {
            metadata.insert("logprobs".to_owned(), logprobs.clone());
        }
    }
    content.push(ContentBlock::text(pretty(&Value::Object(metadata))));
    Ok(ToolResult::success(content))
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_owned())
}

pub fn generate_text_definition() -> ToolDefinition {
    ToolDefinition::new(
        "generateText",
        "Run a completion through a text model or agent. Use listModels first for named models.",
        json!({
            "type": "object",
            "properties": {
                "messages": { "type": "array", "minItems": 1 },
                "model": { "type": "string" },
                "temperature": { "type": "number" },
                "max_tokens": { "type": "integer" },
                "max_completion_tokens": { "type": "integer" },
                "safe": {},
                "tools": { "type": "array" }
            },
            "required": ["messages"]
        }),
    )
}
