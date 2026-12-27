use serde::{Deserialize, Serialize};

use crate::{require, JsonObject, ValidationResult};

pub use crate::schema_runtime::{completed_function_calls, CompletedFunctionCalls};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemStatus {
    InProgress,
    Completed,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFunctionCallType {
    #[serde(rename = "function_call")]
    FunctionCall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseFunctionCallOutputType {
    #[serde(rename = "function_call_output")]
    FunctionCallOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum InputTextPartType {
    #[serde(rename = "input_text")]
    InputText,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InputTextPart {
    #[serde(rename = "type")]
    pub r#type: InputTextPartType,
    pub text: String,
}

/// Provider-specific output parts are retained rather than discarded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OtherFunctionOutputPart {
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FunctionOutputPart {
    InputText(InputTextPart),
    Other(OtherFunctionOutputPart),
}

impl FunctionOutputPart {
    pub fn text(&self) -> &str {
        match self {
            Self::InputText(part) => &part.text,
            Self::Other(_) => "",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FunctionOutput {
    String(String),
    Parts(Vec<FunctionOutputPart>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseFunctionCall {
    #[serde(rename = "type")]
    pub r#type: ResponseFunctionCallType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
}

impl ResponseFunctionCall {
    pub fn validate(&self) -> ValidationResult {
        require(!self.call_id.is_empty(), "call_id must not be empty")?;
        require(!self.name.is_empty(), "name must not be empty")?;
        if let Some(id) = &self.id {
            require(!id.is_empty(), "id must not be empty")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseFunctionCallOutput {
    #[serde(rename = "type")]
    pub r#type: ResponseFunctionCallOutputType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub call_id: String,
    pub output: FunctionOutput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
}

impl ResponseFunctionCallOutput {
    pub fn validate(&self) -> ValidationResult {
        require(!self.call_id.is_empty(), "call_id must not be empty")?;
        if let Some(id) = &self.id {
            require(!id.is_empty(), "id must not be empty")?;
        }
        Ok(())
    }

    pub fn text(&self) -> String {
        function_output_text(&self.output)
    }
}

pub fn function_output_text(output: &FunctionOutput) -> String {
    match output {
        FunctionOutput::String(text) => text.clone(),
        FunctionOutput::Parts(parts) => parts.iter().map(FunctionOutputPart::text).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn function_output_text_concatenates_only_text_parts() {
        let output: ResponseFunctionCallOutput = serde_json::from_str(
            r#"{"type":"function_call_output","call_id":"call-1","output":[{"type":"input_text","text":"hello "},{"type":"input_image","image_url":"x"},{"type":"input_text","text":"world"}]}"#,
        )
        .unwrap();
        output.validate().unwrap();
        assert_eq!(output.text(), "hello world");
        let json = serde_json::to_value(&output).unwrap();
        assert_eq!(json["output"][1]["type"], "input_image");
    }

    #[test]
    fn function_call_identifiers_are_not_empty() {
        let call: ResponseFunctionCall = serde_json::from_str(
            r#"{"type":"function_call","call_id":"","name":"f","arguments":"{}"}"#,
        )
        .unwrap();
        assert!(call.validate().is_err());
    }
}
