use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::safety::SafetyFeature;
use crate::{Field, JsonObject};

pub use crate::domain::{
    ModelCapability, ModelCategory, ModelInputModality, ModelOutputModality, VideoCapability,
};

use super::PollenCurrency;

pub const MODEL_CATEGORIES: [ModelCategory; 9] = [
    ModelCategory::Image,
    ModelCategory::Video,
    ModelCategory::Text,
    ModelCategory::Decision,
    ModelCategory::Audio,
    ModelCategory::ThreeD,
    ModelCategory::Embedding,
    ModelCategory::Realtime,
    ModelCategory::Safety,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelKind {
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "image")]
    Image,
    #[serde(rename = "video")]
    Video,
    #[serde(rename = "audio")]
    Audio,
    #[serde(rename = "3d")]
    ThreeD,
    #[serde(rename = "embeddings")]
    Embeddings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelStatusTraffic {
    All,
    Regular,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelStatusOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traffic: Option<ModelStatusTraffic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelStatusRow {
    pub model: String,
    pub event_type: String,
    pub model_used: String,
    pub provider: String,
    pub is_rollup: u64,
    pub fallback_used: bool,
    pub total_requests: u64,
    pub status_2xx: u64,
    pub errors_4xx: u64,
    pub errors_5xx: u64,
    pub served: u64,
    pub fallback_rescues: u64,
    pub retried_503s: u64,
    pub last_error_at: String,
    pub latency_p50_ms: Field<f64>,
    pub latency_p95_ms: Field<f64>,
    pub avg_latency_ms: Field<f64>,
    pub last_request_at: String,
    pub tokens_per_second: Field<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelStatusMeta {
    pub name: String,
    pub r#type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelStatusStatistics {
    pub elapsed: f64,
    pub rows_read: u64,
    pub bytes_read: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelStatusResponse {
    pub meta: Vec<ModelStatusMeta>,
    pub data: Vec<ModelStatusRow>,
    pub rows: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statistics: Option<ModelStatusStatistics>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelHealthStatus {
    Healthy,
    Degraded,
    Down,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SdkModelHealth {
    pub status: ModelHealthStatus,
    pub success_rate: Field<f64>,
    pub requests: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormatMode {
    Default,
    Native,
    Selectable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameDefaults {
    pub frame_count: u64,
    pub frame_duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelOutputFormat {
    pub mode: OutputFormatMode,
    pub input_modalities: Vec<ModelInputModality>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_defaults: Option<FrameDefaults>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameConflicts {
    All,
    Images,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AudioInputConstraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_total_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_reference_visual: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptionOption {
    Language,
    Prompt,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pricing {
    #[serde(flatten)]
    pub rates: BTreeMap<String, String>,
    pub currency: PollenCurrency,
}

/// SDK model metadata. Unknown registry fields are retained in `extra`, matching
/// the TypeScript index signature instead of dropping forward-compatible data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<ModelCategory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<SdkModelHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<ModelInputModality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_formats: Option<BTreeMap<String, ModelOutputFormat>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_modalities: Option<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_safety: Option<Vec<SafetyFeature>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_capabilities: Option<Vec<VideoCapability>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolutions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratios: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sizes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_durations: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_step: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_images: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_conflicts: Option<FrameConflicts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_videos: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_audios: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_input_constraints: Option<AudioInputConstraints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcription_options: Option<Vec<TranscriptionOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<ModelCapability>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncensored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voices: Option<Vec<String>>,
    #[serde(
        rename = "maxInputChars",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub max_input_chars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_endpoints: Option<Vec<String>>,
    #[serde(
        rename = "supportsSystemMessages",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_system_messages: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_specialized: Option<bool>,
    pub paid_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<Pricing>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_info_retains_unknown_registry_fields_and_mixed_names() {
        let info: ModelInfo = serde_json::from_str(
            r#"{"name":"model","paid_only":false,"maxInputChars":123,"supportsSystemMessages":true,"future_field":{"x":1}}"#,
        )
        .unwrap();
        assert_eq!(info.max_input_chars, Some(123));
        assert_eq!(info.supports_system_messages, Some(true));
        assert!(info.extra.contains_key("future_field"));
        let json = serde_json::to_value(info).unwrap();
        assert_eq!(json["maxInputChars"], 123);
        assert!(json.get("max_input_chars").is_none());
    }
}
