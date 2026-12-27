use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{AssistantRole, FunctionType, ReasoningEffort};
use crate::{require, Field, JsonObject, ValidationResult};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesFunctionTool {
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub strict: Field<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesFunctionCallType {
    #[serde(rename = "function_call")]
    FunctionCall,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesFunctionCall {
    #[serde(rename = "type")]
    pub r#type: ResponsesFunctionCallType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesFunctionCallOutputType {
    #[serde(rename = "function_call_output")]
    FunctionCallOutput,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesFunctionCallOutputValue {
    String(String),
    Parts(Vec<Value>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesFunctionCallOutput {
    #[serde(rename = "type")]
    pub r#type: ResponsesFunctionCallOutputType,
    pub call_id: String,
    pub output: ResponsesFunctionCallOutputValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesOutputMessageType {
    #[serde(rename = "message")]
    Message,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesOutputTextType {
    #[serde(rename = "output_text")]
    OutputText,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesOutputText {
    #[serde(rename = "type")]
    pub r#type: ResponsesOutputTextType,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesRefusalType {
    #[serde(rename = "refusal")]
    Refusal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesRefusal {
    #[serde(rename = "type")]
    pub r#type: ResponsesRefusalType,
    pub refusal: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesOutputContent {
    Text(ResponsesOutputText),
    Refusal(ResponsesRefusal),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesOutputMessage {
    #[serde(rename = "type")]
    pub r#type: ResponsesOutputMessageType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub role: AssistantRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub content: Vec<ResponsesOutputContent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesReasoningType {
    #[serde(rename = "reasoning")]
    Reasoning,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesReasoning {
    #[serde(rename = "type")]
    pub r#type: ResponsesReasoningType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub encrypted_content: Field<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesOutputItem {
    Message(ResponsesOutputMessage),
    FunctionCall(ResponsesFunctionCall),
    FunctionCallOutput(ResponsesFunctionCallOutput),
    Reasoning(ResponsesReasoning),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesInputMessageType {
    #[serde(rename = "message")]
    Message,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponsesInputRole {
    User,
    Assistant,
    System,
    Developer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesInputTextPartType {
    #[serde(rename = "input_text")]
    InputText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesInputTextPart {
    #[serde(rename = "type")]
    pub r#type: ResponsesInputTextPartType,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesInputImagePartType {
    #[serde(rename = "input_image")]
    InputImage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesInputImagePart {
    #[serde(rename = "type")]
    pub r#type: ResponsesInputImagePartType,
    pub image_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesInputContentPart {
    Text(ResponsesInputTextPart),
    Image(ResponsesInputImagePart),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesInputContent {
    String(String),
    Parts(Vec<ResponsesInputContentPart>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesInputMessage {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<ResponsesInputMessageType>,
    pub role: ResponsesInputRole,
    pub content: ResponsesInputContent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesInputItem {
    Input(ResponsesInputMessage),
    Output(ResponsesOutputItem),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesInput {
    String(String),
    Items(Vec<ResponsesInputItem>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponsesToolChoiceString {
    Auto,
    None,
    Required,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesNamedToolChoice {
    #[serde(rename = "type")]
    pub r#type: FunctionType,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesToolChoice {
    String(ResponsesToolChoiceString),
    Named(ResponsesNamedToolChoice),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponsesReasoningSummary {
    Auto,
    Concise,
    Detailed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesReasoningOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<ResponsesReasoningSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsesOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub input: ResponsesInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ResponsesFunctionTool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ResponsesToolChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ResponsesReasoningOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
}

impl ResponsesOptions {
    pub fn validate(&self) -> ValidationResult {
        if matches!(&self.input, ResponsesInput::Items(items) if items.is_empty()) {
            return Err(crate::ValidationError::new(
                "input must contain at least one item",
            ));
        }
        if let Some(temperature) = self.temperature {
            require(
                (0.0..=2.0).contains(&temperature),
                "temperature must be 0-2",
            )?;
        }
        if let Some(top_p) = self.top_p {
            require((0.0..=1.0).contains(&top_p), "topP must be 0-1")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesInputTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_tokens: Field<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesOutputTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesUsage {
    pub input_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_tokens_details: Field<ResponsesInputTokensDetails>,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_tokens_details: Field<ResponsesOutputTokensDetails>,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesResultObject {
    #[serde(rename = "response")]
    Response,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponsesResultStatus {
    Completed,
    Incomplete,
    Failed,
    InProgress,
    Queued,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesError {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub code: Field<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesIncompleteDetails {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesResult {
    pub id: String,
    pub object: ResponsesResultObject,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<u64>,
    pub model: String,
    pub status: ResponsesResultStatus,
    pub output: Vec<ResponsesOutputItem>,
    /// Required but nullable in the native SDK type.
    pub usage: Field<ResponsesUsage>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub error: Field<ResponsesError>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub incomplete_details: Field<ResponsesIncompleteDetails>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesResultEventType {
    #[serde(rename = "response.created")]
    Created,
    #[serde(rename = "response.in_progress")]
    InProgress,
    #[serde(rename = "response.completed")]
    Completed,
    #[serde(rename = "response.incomplete")]
    Incomplete,
    #[serde(rename = "response.failed")]
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesResultEvent {
    #[serde(rename = "type")]
    pub r#type: ResponsesResultEventType,
    pub response: ResponsesResult,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesOutputItemEventType {
    #[serde(rename = "response.output_item.added")]
    Added,
    #[serde(rename = "response.output_item.done")]
    Done,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponsesOutputItemEvent {
    #[serde(rename = "type")]
    pub r#type: ResponsesOutputItemEventType,
    pub output_index: u64,
    pub item: ResponsesOutputItem,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesDeltaEventType {
    #[serde(rename = "response.output_text.delta")]
    OutputTextDelta,
    #[serde(rename = "response.refusal.delta")]
    RefusalDelta,
    #[serde(rename = "response.reasoning.delta")]
    ReasoningDelta,
    #[serde(rename = "response.reasoning_text.delta")]
    ReasoningTextDelta,
    #[serde(rename = "response.reasoning_summary_text.delta")]
    ReasoningSummaryTextDelta,
    #[serde(rename = "response.function_call_arguments.delta")]
    FunctionCallArgumentsDelta,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesDeltaEvent {
    #[serde(rename = "type")]
    pub r#type: ResponsesDeltaEventType,
    pub item_id: String,
    pub output_index: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_index: Option<u64>,
    pub delta: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesErrorEventType {
    #[serde(rename = "error")]
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponsesErrorEvent {
    #[serde(rename = "type")]
    pub r#type: ResponsesErrorEventType,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub code: Field<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ResponsesError>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesEvent {
    Result(ResponsesResultEvent),
    OutputItem(ResponsesOutputItemEvent),
    Delta(ResponsesDeltaEvent),
    Error(ResponsesErrorEvent),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responses_input_supports_string_and_item_arrays() {
        let input: ResponsesInput = serde_json::from_str("\"hello\"").unwrap();
        assert!(matches!(input, ResponsesInput::String(_)));
        let input: ResponsesInput =
            serde_json::from_str(r#"[{"role":"user","content":"hello"}]"#).unwrap();
        assert!(matches!(input, ResponsesInput::Items(_)));
    }

    #[test]
    fn delta_event_uses_dotted_type_name() {
        let event: ResponsesEvent = serde_json::from_str(
            r#"{"type":"response.output_text.delta","item_id":"i","output_index":0,"delta":"hello"}"#,
        )
        .unwrap();
        assert!(matches!(event, ResponsesEvent::Delta(_)));
        assert_eq!(
            serde_json::to_value(event).unwrap()["type"],
            "response.output_text.delta"
        );
    }
}
