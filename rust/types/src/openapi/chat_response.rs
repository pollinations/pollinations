use serde::{Deserialize, Serialize};

use super::chat::{ChatCompletionMessageContentBlock, ChatCompletionMessageToolCall, FunctionCall};
use crate::Field;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionAudioResponse {
    pub transcript: String,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AssistantResponseRole {
    #[serde(rename = "assistant")]
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionResponseMessage {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub content: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub refusal: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub tool_calls: Field<Vec<ChatCompletionMessageToolCall>>,
    pub role: AssistantResponseRole,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub function_call: Field<FunctionCall>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub content_blocks: Field<Vec<ChatCompletionMessageContentBlock>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio: Field<ChatCompletionAudioResponse>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_content: Field<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionTokenTopLogprob {
    pub token: String,
    pub logprob: f64,
    pub bytes: Field<Vec<i64>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionTokenLogprob {
    pub token: String,
    pub logprob: f64,
    pub bytes: Field<Vec<i64>>,
    pub top_logprobs: Vec<ChatCompletionTokenTopLogprob>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionChoiceLogprobs {
    pub content: Field<Vec<ChatCompletionTokenLogprob>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CompletionTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub accepted_prediction_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub rejected_prediction_tokens: Field<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PromptTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_write_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_creation_input_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_type: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub video_tokens: Field<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompletionUsage {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_input_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_creation_input_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_read_input_tokens: Field<u64>,
    pub completion_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_tokens_details: Field<CompletionTokensDetails>,
    pub prompt_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_tokens_details: Field<PromptTokensDetails>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<u64>,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContentFilterSeverity {
    Safe,
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentFilterSeverityResult {
    pub filtered: bool,
    pub severity: ContentFilterSeverity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentFilterDetectedResult {
    pub filtered: bool,
    pub detected: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentFilterResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hate: Option<ContentFilterSeverityResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_harm: Option<ContentFilterSeverityResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sexual: Option<ContentFilterSeverityResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub violence: Option<ContentFilterSeverityResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jailbreak: Option<ContentFilterDetectedResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected_material_text: Option<ContentFilterDetectedResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected_material_code: Option<ContentFilterDetectedResult>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptFilterResultItem {
    pub prompt_index: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_filter_results: Option<ContentFilterResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompletionChoice {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub finish_reason: Field<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<ChatCompletionResponseMessage>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub logprobs: Field<ChatCompletionChoiceLogprobs>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub content_filter_results: Field<ContentFilterResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatCompletionObject {
    #[serde(rename = "chat.completion")]
    ChatCompletion,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateChatCompletionResponse {
    pub id: String,
    pub choices: Vec<CompletionChoice>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_filter_results: Field<Vec<PromptFilterResultItem>>,
    pub created: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub system_fingerprint: Field<String>,
    pub object: ChatCompletionObject,
    pub usage: CompletionUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_usage_accepts_nullable_detail_fields() {
        let usage: CompletionUsage = serde_json::from_str(
            r#"{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3,"prompt_tokens_details":{"cached_tokens":null}}"#,
        )
        .unwrap();
        assert!(matches!(usage.prompt_tokens_details, Field::Value(_)));
        let json = serde_json::to_value(usage).unwrap();
        assert!(json["prompt_tokens_details"].get("cached_tokens").is_some());
    }

    #[test]
    fn response_message_keeps_explicit_null_content() {
        let message: ChatCompletionResponseMessage =
            serde_json::from_str(r#"{"role":"assistant","content":null}"#).unwrap();
        assert!(matches!(message.content, Field::Null));
        assert!(message.tool_calls.is_undefined());
    }
}
