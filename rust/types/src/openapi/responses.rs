use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    default_false, default_text_model, js_len, validate_safe_field, FunctionType,
    PromptCacheOptions, PromptCacheRetention,
};
use crate::safety::SafeValue;
use crate::{require, Field, JsonObject, ValidationResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StatelessResponseInclude {
    #[serde(rename = "reasoning.encrypted_content")]
    ReasoningEncryptedContent,
    #[serde(rename = "web_search_call.action.sources")]
    WebSearchCallActionSources,
    #[serde(rename = "code_interpreter_call.outputs")]
    CodeInterpreterCallOutputs,
    #[serde(rename = "computer_call_output.output.image_url")]
    ComputerCallOutputImageUrl,
    #[serde(rename = "file_search_call.results")]
    FileSearchCallResults,
    #[serde(rename = "message.input_image.image_url")]
    MessageInputImageImageUrl,
    #[serde(rename = "message.output_text.logprobs")]
    MessageOutputTextLogprobs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseFunctionTool {
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub name: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub description: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub parameters: Field<JsonObject>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub strict: Field<bool>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponseInput {
    String(String),
    Items(Vec<Value>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResponseStreamOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_obfuscation: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Truncation {
    Auto,
    Disabled,
}

fn field_number_in_range(
    field: &Field<f64>,
    minimum: f64,
    maximum: f64,
    name: &str,
) -> ValidationResult {
    if let Field::Value(value) = field {
        require(
            (minimum..=maximum).contains(value),
            format!("{name} must be {minimum}-{maximum}"),
        )?;
    }
    Ok(())
}

fn require_null_or_undefined(field: &Field<Value>, name: &str) -> ValidationResult {
    match field {
        Field::Undefined | Field::Null => Ok(()),
        Field::Value(_) => Err(crate::ValidationError::new(format!(
            "{name} must be null when present"
        ))),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateResponseRequest {
    #[serde(default = "default_text_model")]
    pub model: String,
    pub input: ResponseInput,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub instructions: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning: Field<JsonObject>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_output_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_tool_calls: Field<u64>,
    #[serde(default = "default_false")]
    pub stream: bool,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub stream_options: Field<ResponseStreamOptions>,
    #[serde(default = "default_false")]
    pub store: bool,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub previous_response_id: Field<Value>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub conversation: Field<Value>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub background: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub include: Field<Vec<StatelessResponseInclude>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub context_management: Field<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt: Field<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ResponseFunctionTool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub metadata: Field<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub client_metadata: Field<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_options: Option<PromptCacheOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_retention: Option<PromptCacheRetention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub temperature: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub top_p: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub top_logprobs: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub frequency_penalty: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub presence_penalty: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub truncation: Field<Truncation>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub safe: Field<SafeValue>,
}

impl CreateResponseRequest {
    pub fn validate(&self) -> ValidationResult {
        require(!self.model.is_empty(), "model must not be empty")?;
        if matches!(&self.input, ResponseInput::Items(items) if items.is_empty()) {
            return Err(crate::ValidationError::new(
                "input must contain at least one item",
            ));
        }
        if let Field::Value(value) = self.max_output_tokens {
            require(value > 0, "max_output_tokens must be positive")?;
        }
        if let Field::Value(value) = self.max_tool_calls {
            require(value > 0, "max_tool_calls must be positive")?;
        }
        require(!self.store, "store must be false")?;
        require_null_or_undefined(&self.previous_response_id, "previous_response_id")?;
        require_null_or_undefined(&self.conversation, "conversation")?;
        require_null_or_undefined(&self.prompt, "prompt")?;
        match &self.background {
            Field::Undefined | Field::Null | Field::Value(false) => {}
            Field::Value(true) => {
                return Err(crate::ValidationError::new(
                    "background must be false when present",
                ));
            }
        }
        if let Field::Value(items) = &self.context_management {
            require(items.is_empty(), "context_management must be empty")?;
        }
        if let Some(identifier) = &self.safety_identifier {
            require(
                js_len(identifier) <= 64,
                "safety_identifier must be at most 64 characters",
            )?;
        }
        field_number_in_range(&self.temperature, 0.0, 2.0, "temperature")?;
        field_number_in_range(&self.top_p, 0.0, 1.0, "top_p")?;
        field_number_in_range(&self.frequency_penalty, -2.0, 2.0, "frequency_penalty")?;
        field_number_in_range(&self.presence_penalty, -2.0, 2.0, "presence_penalty")?;
        if let Field::Value(top) = self.top_logprobs {
            require(top <= 20, "top_logprobs must be 0-20")?;
        }
        validate_safe_field(&self.safe)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponseInputTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_write_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub video_tokens: Field<u64>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponseOutputTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub accepted_prediction_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub rejected_prediction_tokens: Field<u64>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseUsage {
    pub input_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_tokens_details: Field<ResponseInputTokensDetails>,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_tokens_details: Field<ResponseOutputTokensDetails>,
    pub total_tokens: u64,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseObject {
    #[serde(rename = "response")]
    Response,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateResponseStatus {
    Completed,
    Failed,
    InProgress,
    Cancelled,
    Queued,
    Incomplete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseOutput {
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateResponseResponse {
    pub id: String,
    pub object: ResponseObject,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub model: String,
    pub status: CreateResponseStatus,
    pub output: Vec<ResponseOutput>,
    pub usage: Field<ResponseUsage>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl CreateResponseResponse {
    pub fn validate(&self) -> ValidationResult {
        if self.usage.is_undefined() {
            return Err(crate::ValidationError::new("usage is required"));
        }
        if matches!(
            self.status,
            CreateResponseStatus::Completed | CreateResponseStatus::Incomplete
        ) && !matches!(&self.usage, Field::Value(_))
        {
            return Err(crate::ValidationError::new(
                "Successful Responses must include valid usage",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseTerminalEventType {
    #[serde(rename = "response.completed")]
    Completed,
    #[serde(rename = "response.incomplete")]
    Incomplete,
    #[serde(rename = "response.failed")]
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseTerminalResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub usage: Field<ResponseUsage>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseTerminalEvent {
    #[serde(rename = "type")]
    pub r#type: ResponseTerminalEventType,
    pub response: ResponseTerminalResponse,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl ResponseTerminalEvent {
    pub fn validate(&self) -> ValidationResult {
        if self.response.usage.is_undefined() {
            return Err(crate::ValidationError::new("response.usage is required"));
        }
        if self.r#type != ResponseTerminalEventType::Failed
            && !matches!(&self.response.usage, Field::Value(_))
        {
            return Err(crate::ValidationError::new(
                "Successful Responses must include valid usage",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_request_defaults_and_inert_fields() {
        let request: CreateResponseRequest =
            serde_json::from_str(r#"{"input":"hello","store":false,"previous_response_id":null}"#)
                .unwrap();
        assert!(!request.stream);
        assert!(!request.store);
        request.validate().unwrap();
        let invalid: CreateResponseRequest =
            serde_json::from_str(r#"{"input":[],"store":true}"#).unwrap();
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn successful_response_requires_usage() {
        let response: CreateResponseResponse = serde_json::from_str(
            r#"{"id":"r","object":"response","model":"m","status":"completed","output":[],"usage":null}"#,
        )
        .unwrap();
        assert!(response.validate().is_err());
    }

    #[test]
    fn failed_terminal_event_may_have_null_usage() {
        let event: ResponseTerminalEvent =
            serde_json::from_str(r#"{"type":"response.failed","response":{"usage":null}}"#)
                .unwrap();
        event.validate().unwrap();
    }
}
