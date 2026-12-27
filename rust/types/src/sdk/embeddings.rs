use serde::{Deserialize, Serialize};

use super::{ImageContentPart, ListObject, TextContentPart, VideoContentPart};
use crate::{require, ValidationResult};

pub type EmbeddingModel = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EmbeddingAudioContentPartType {
    #[serde(rename = "input_audio")]
    InputAudio,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingInputAudio {
    pub data: String,
    pub format: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingAudioContentPart {
    #[serde(rename = "type")]
    pub r#type: EmbeddingAudioContentPartType,
    pub input_audio: EmbeddingInputAudio,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EmbeddingContentPart {
    Text(TextContentPart),
    Image(ImageContentPart),
    Audio(EmbeddingAudioContentPart),
    Video(VideoContentPart),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EmbeddingInput {
    String(String),
    Strings(Vec<String>),
    Part(EmbeddingContentPart),
    Parts(Vec<EmbeddingContentPart>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EmbeddingTaskType {
    #[serde(rename = "SEMANTIC_SIMILARITY")]
    SemanticSimilarity,
    #[serde(rename = "CLASSIFICATION")]
    Classification,
    #[serde(rename = "CLUSTERING")]
    Clustering,
    #[serde(rename = "RETRIEVAL_DOCUMENT")]
    RetrievalDocument,
    #[serde(rename = "RETRIEVAL_QUERY")]
    RetrievalQuery,
    #[serde(rename = "CODE_RETRIEVAL_QUERY")]
    CodeRetrievalQuery,
    #[serde(rename = "QUESTION_ANSWERING")]
    QuestionAnswering,
    #[serde(rename = "FACT_VERIFICATION")]
    FactVerification,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingEncodingFormat {
    Float,
    Base64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingInputType {
    Query,
    Document,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingsOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<EmbeddingModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding_format: Option<EmbeddingEncodingFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_type: Option<EmbeddingTaskType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_type: Option<EmbeddingInputType>,
}

impl EmbeddingsOptions {
    pub fn validate(&self) -> ValidationResult {
        if let Some(dimensions) = self.dimensions {
            require(
                (128..=4096).contains(&dimensions),
                "dimensions must be 128-4096",
            )?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EmbeddingVector {
    Floats(Vec<f64>),
    Base64(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EmbeddingObject {
    #[serde(rename = "embedding")]
    Embedding,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Embedding {
    pub object: EmbeddingObject,
    pub embedding: EmbeddingVector,
    pub index: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingUsage {
    pub prompt_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EmbeddingsResponse {
    pub object: ListObject,
    pub data: Vec<Embedding>,
    pub model: String,
    pub usage: EmbeddingUsage,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedding_input_accepts_text_batch_and_parts() {
        let batch: EmbeddingInput = serde_json::from_str(r#"["one","two"]"#).unwrap();
        assert!(matches!(batch, EmbeddingInput::Strings(_)));
        let part: EmbeddingInput =
            serde_json::from_str(r#"{"type":"text","text":"hello"}"#).unwrap();
        assert!(matches!(part, EmbeddingInput::Part(_)));
    }

    #[test]
    fn embedding_dimensions_are_checked() {
        let options = EmbeddingsOptions {
            dimensions: Some(127),
            ..Default::default()
        };
        assert!(options.validate().is_err());
    }
}
