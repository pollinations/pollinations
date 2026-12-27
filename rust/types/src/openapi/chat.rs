use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{
    default_stream_field, default_text_model, validate_safe_field, AudioFormat, BuiltInToolType,
    CacheControl, FunctionType, Modality, PromptCacheBreakpoint, PromptCacheOptions,
    PromptCacheRetention, ReasoningEffort,
};
use crate::safety::SafeValue;
use crate::{require, Field, JsonObject, ValidationResult};

pub use crate::schema_runtime::{
    parse_chat_completion_tool_call, transform_chat_completion_tool_call,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextContentPartType {
    #[serde(rename = "text")]
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageContentPartType {
    #[serde(rename = "image_url")]
    ImageUrl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VideoContentPartType {
    #[serde(rename = "video_url")]
    VideoUrl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AudioContentPartType {
    #[serde(rename = "input_audio")]
    InputAudio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileContentPartType {
    #[serde(rename = "file")]
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextContentPart {
    #[serde(rename = "type")]
    pub r#type: TextContentPartType,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageDetail {
    Auto,
    Low,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageUrlContent {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<ImageDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageContentPart {
    #[serde(rename = "type")]
    pub r#type: ImageContentPartType,
    pub image_url: ImageUrlContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoUrlContent {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoContentPart {
    #[serde(rename = "type")]
    pub r#type: VideoContentPartType,
    pub video_url: VideoUrlContent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputAudioContent {
    pub data: String,
    pub format: AudioFormat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioContentPart {
    #[serde(rename = "type")]
    pub r#type: AudioContentPartType,
    pub input_audio: InputAudioContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileContent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileContentPart {
    #[serde(rename = "type")]
    pub r#type: FileContentPartType,
    pub file: FileContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OtherContentPart {
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContentPart {
    Text(TextContentPart),
    Image(ImageContentPart),
    Video(VideoContentPart),
    Audio(AudioContentPart),
    File(FileContentPart),
    Other(OtherContentPart),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatMessageContent {
    String(String),
    Parts(Vec<MessageContentPart>),
}

impl ChatMessageContent {
    pub fn validate(&self) -> ValidationResult {
        if let Self::Parts(parts) = self {
            require(!parts.is_empty(), "message content parts must not be empty")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThinkingContentPartType {
    #[serde(rename = "thinking")]
    Thinking,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThinkingContentPart {
    #[serde(rename = "type")]
    pub r#type: ThinkingContentPartType,
    pub thinking: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RedactedThinkingContentPartType {
    #[serde(rename = "redacted_thinking")]
    RedactedThinking,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedactedThinkingContentPart {
    #[serde(rename = "type")]
    pub r#type: RedactedThinkingContentPartType,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatCompletionMessageContentBlock {
    Text(TextContentPart),
    Image(ImageContentPart),
    Thinking(ThinkingContentPart),
    RedactedThinking(RedactedThinkingContentPart),
    Other(OtherContentPart),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FunctionObject {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub strict: Field<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FunctionTool {
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub function: FunctionObject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GeminiBuiltInTool {
    #[serde(rename = "type")]
    pub r#type: BuiltInToolType,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatCompletionTool {
    Function(FunctionTool),
    BuiltIn(GeminiBuiltInTool),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatCompletionFunction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<JsonObject>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FunctionCallString {
    None,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionFunctionCallOption {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatCompletionFunctionCall {
    String(FunctionCallString),
    Named(ChatCompletionFunctionCallOption),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolChoiceString {
    None,
    Auto,
    Required,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionNamedToolChoiceFunction {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionNamedToolChoice {
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub function: ChatCompletionNamedToolChoiceFunction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatCompletionToolChoice {
    String(ToolChoiceString),
    Named(ChatCompletionNamedToolChoice),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFormatTextType {
    #[serde(rename = "text")]
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFormatJsonObjectType {
    #[serde(rename = "json_object")]
    JsonObject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFormatJsonSchemaType {
    #[serde(rename = "json_schema")]
    JsonSchema,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseFormatText {
    #[serde(rename = "type")]
    pub r#type: ResponseFormatTextType,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseFormatJsonObject {
    #[serde(rename = "type")]
    pub r#type: ResponseFormatJsonObjectType,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct JsonSchema {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub schema: JsonObject,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub strict: Field<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseFormatJsonSchema {
    #[serde(rename = "type")]
    pub r#type: ResponseFormatJsonSchemaType,
    pub json_schema: JsonSchema,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponseFormat {
    Text(ResponseFormatText),
    JsonSchema(ResponseFormatJsonSchema),
    JsonObject(ResponseFormatJsonObject),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionStreamOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_usage: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SystemMessageRole {
    #[serde(rename = "system")]
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeveloperMessageRole {
    #[serde(rename = "developer")]
    Developer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UserMessageRole {
    #[serde(rename = "user")]
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AssistantMessageRole {
    #[serde(rename = "assistant")]
    Assistant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolMessageRole {
    #[serde(rename = "tool")]
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FunctionMessageRole {
    #[serde(rename = "function")]
    Function,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestSystemMessage {
    pub content: ChatMessageContent,
    pub role: SystemMessageRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestDeveloperMessage {
    pub content: ChatMessageContent,
    pub role: DeveloperMessageRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestUserMessage {
    pub content: ChatMessageContent,
    pub role: UserMessageRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionCall {
    pub arguments: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtraContentGoogle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtraContent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub google: Option<ExtraContentGoogle>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionToolCallFunction {
    pub name: String,
    pub arguments: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionMessageToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub function: ChatCompletionToolCallFunction,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub extra_content: Field<ExtraContent>,
}

impl ChatCompletionMessageToolCall {
    pub fn thought_signature(&self) -> Option<&str> {
        self.function
            .thought_signature
            .as_deref()
            .or_else(|| match &self.extra_content {
                Field::Value(extra) => extra
                    .google
                    .as_ref()
                    .and_then(|google| google.thought_signature.as_deref()),
                _ => None,
            })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestAssistantMessage {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub content: Field<ChatMessageContent>,
    pub role: AssistantMessageRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ChatCompletionMessageToolCall>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub function_call: Field<FunctionCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestToolMessage {
    pub role: ToolMessageRole,
    pub content: Field<ChatMessageContent>,
    pub tool_call_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheControl>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionRequestFunctionMessage {
    pub role: FunctionMessageRole,
    pub content: Field<String>,
    pub name: String,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChatCompletionRequestMessage {
    System(ChatCompletionRequestSystemMessage),
    Developer(ChatCompletionRequestDeveloperMessage),
    User(ChatCompletionRequestUserMessage),
    Assistant(ChatCompletionRequestAssistantMessage),
    Tool(ChatCompletionRequestToolMessage),
    Function(ChatCompletionRequestFunctionMessage),
}

impl ChatCompletionRequestMessage {
    pub fn validate(&self) -> ValidationResult {
        match self {
            Self::System(message) => message.content.validate(),
            Self::Developer(message) => message.content.validate(),
            Self::User(message) => message.content.validate(),
            Self::Assistant(message) => {
                if let Field::Value(content) = &message.content {
                    content.validate()?;
                }
                Ok(())
            }
            Self::Tool(message) => {
                if let Field::Value(content) = &message.content {
                    content.validate()?;
                }
                Ok(())
            }
            Self::Function(_) => Ok(()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioVoice {
    Alloy,
    Echo,
    Fable,
    Onyx,
    Nova,
    Shimmer,
    Coral,
    Verse,
    Ballad,
    Ash,
    Sage,
    Amuch,
    Dan,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionAudio {
    pub voice: AudioVoice,
    pub format: AudioFormat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WebSearchContextSize {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchOptions {
    pub search_context_size: WebSearchContextSize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Stop {
    String(String),
    Strings(Vec<String>),
}

fn default_null_logit_bias() -> Field<BTreeMap<String, i64>> {
    Field::Null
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateChatCompletionRequest {
    pub messages: Vec<ChatCompletionRequestMessage>,
    #[serde(default = "default_text_model")]
    pub model: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub system: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub metadata: Field<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modalities: Option<Vec<Modality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<ChatCompletionAudio>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub frequency_penalty: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub repetition_penalty: Field<f64>,
    #[serde(default = "default_null_logit_bias")]
    pub logit_bias: Field<BTreeMap<String, i64>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub logprobs: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub top_logprobs: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_completion_tokens: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub presence_penalty: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<ResponseFormat>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub seed: Field<i64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub stop: Field<Stop>,
    #[serde(default = "default_stream_field")]
    pub stream: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub stream_options: Field<ChatCompletionStreamOptions>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub safe: Field<SafeValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_search_options: Option<WebSearchOptions>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub temperature: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub top_p: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ChatCompletionTool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ChatCompletionToolChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_options: Option<PromptCacheOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_retention: Option<PromptCacheRetention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function_call: Option<ChatCompletionFunctionCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub functions: Option<Vec<ChatCompletionFunction>>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl CreateChatCompletionRequest {
    pub fn validate(&self) -> ValidationResult {
        require(!self.model.is_empty(), "model must not be empty")?;
        for message in &self.messages {
            message.validate()?;
        }
        field_number_in_range(&self.frequency_penalty, -2.0, 2.0, "frequency_penalty")?;
        field_number_in_range(&self.repetition_penalty, 0.0, 2.0, "repetition_penalty")?;
        field_number_in_range(&self.presence_penalty, -2.0, 2.0, "presence_penalty")?;
        field_number_in_range(&self.temperature, 0.0, 2.0, "temperature")?;
        field_number_in_range(&self.top_p, 0.0, 1.0, "top_p")?;
        if let Field::Value(top) = self.top_logprobs {
            require(top <= 20, "top_logprobs must be 0-20")?;
        }
        if let Field::Value(seed) = self.seed {
            require((-1..=2_147_483_647).contains(&seed), "seed is out of range")?;
        }
        if let Field::Value(Stop::Strings(stop)) = &self.stop {
            require(
                (1..=4).contains(&stop.len()),
                "stop must contain 1-4 sequences",
            )?;
        }
        if let Some(functions) = &self.functions {
            require(
                (1..=128).contains(&functions.len()),
                "functions must contain 1-128 entries",
            )?;
        }
        if matches!(
            &self.tool_choice,
            Some(ChatCompletionToolChoice::String(ToolChoiceString::Required))
        ) && self.tools.as_ref().map_or(0, Vec::len) == 0
        {
            return Err(crate::ValidationError::new(
                "tool_choice required requires at least one tool",
            ));
        }
        validate_safe_field(&self.safe)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_request_defaults_and_cross_field_validation() {
        let request: CreateChatCompletionRequest =
            serde_json::from_str(r#"{"messages":[{"role":"user","content":"hello"}]}"#).unwrap();
        assert_eq!(request.model, super::super::DEFAULT_TEXT_MODEL);
        assert!(matches!(request.stream, Field::Value(false)));
        assert!(matches!(request.logit_bias, Field::Null));
        request.validate().unwrap();
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["stream"], false);
        assert!(json.get("logit_bias").is_some());

        let invalid: CreateChatCompletionRequest =
            serde_json::from_str(r#"{"messages":[],"model":"x","tool_choice":"required"}"#)
                .unwrap();
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn provider_content_parts_are_retained() {
        let part: MessageContentPart =
            serde_json::from_str(r#"{"type":"future_part","value":{"x":1}}"#).unwrap();
        assert!(matches!(part, MessageContentPart::Other(_)));
        let json = serde_json::to_value(part).unwrap();
        assert_eq!(json["value"]["x"], 1);
    }
}
