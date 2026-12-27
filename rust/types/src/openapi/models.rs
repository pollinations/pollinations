use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{ListObject, PollenCurrency};
use crate::domain::{AspectRatio, ModelCategory, ModelInputModality, VideoCapability};
use crate::safety::SafetyFeature;
use crate::{require, Field, ValidationResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum McpServerId {
    #[serde(rename = "pollinations")]
    Pollinations,
    #[serde(rename = "ask-jev")]
    AskJev,
    #[serde(rename = "ffmpeg")]
    Ffmpeg,
    #[serde(rename = "exa")]
    Exa,
    #[serde(rename = "composio")]
    Composio,
    #[serde(rename = "computer")]
    Computer,
    #[serde(rename = "machines")]
    Machines,
    #[serde(rename = "calculators")]
    Calculators,
    #[serde(rename = "network")]
    Network,
    #[serde(rename = "packages")]
    Packages,
    #[serde(rename = "news")]
    News,
    #[serde(rename = "research")]
    Research,
    #[serde(rename = "pollinations-code")]
    PollinationsCode,
    #[serde(rename = "repo")]
    Repo,
    #[serde(rename = "visuals")]
    Visuals,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelObject {
    #[serde(rename = "model")]
    Model,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelTag {
    pub name: String,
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
pub struct ModelHealth {
    pub status: ModelHealthStatus,
    pub success_rate: Field<f64>,
    pub requests: u64,
    pub listed: bool,
}

impl ModelHealth {
    pub fn validate(&self) -> ValidationResult {
        if let Field::Value(rate) = &self.success_rate {
            require((0.0..=100.0).contains(rate), "success_rate must be 0-100")?;
        }
        Ok(())
    }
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

impl FrameDefaults {
    pub fn validate(&self) -> ValidationResult {
        require(self.frame_count > 0, "frame_count must be positive")?;
        require(
            self.frame_duration_ms > 0,
            "frame_duration_ms must be positive",
        )
    }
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
pub enum PriceUnit {
    Megapixel,
    Token,
    Byte,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PricingUnit {
    pub unit: PriceUnit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quantity: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelPricing {
    #[serde(flatten)]
    pub rates: BTreeMap<String, String>,
    pub currency: PollenCurrency,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PricingVariant {
    pub name: String,
    pub label: String,
    pub description: String,
    pub pricing: ModelPricing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PricingDimension {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingAdjustmentOption {
    pub group: String,
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PricingAdjustment {
    pub name: String,
    pub label: String,
    pub kind: String,
    pub price: String,
    pub currency: PollenCurrency,
    pub quantity: f64,
    pub unit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option: Option<PricingAdjustmentOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TopProvider {
    pub max_completion_tokens: Field<u64>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAIModel {
    pub id: String,
    pub object: ModelObject,
    pub created: f64,
    pub owned_by: String,
    pub aliases: Vec<String>,
    pub category: ModelCategory,
    pub community: bool,
    pub tags: Vec<ModelTag>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_formats: Option<BTreeMap<String, ModelOutputFormat>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_modalities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_safety: Option<Vec<SafetyFeature>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_endpoints: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<McpServerId>>,
    pub paid_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_units: Option<BTreeMap<String, PricingUnit>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_variants: Option<Vec<PricingVariant>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_default_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_dimensions: Option<Vec<PricingDimension>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_adjustments: Option<Vec<PricingAdjustment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_specialized: Option<bool>,
    pub top_provider: TopProvider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_parameters: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_capabilities: Option<Vec<VideoCapability>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_durations: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flat_rate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolutions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratios: Option<Vec<AspectRatio>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sizes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub per_user_rpm: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_images: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_videos: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_audios: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_input_constraints: Option<AudioInputConstraints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcription_options: Option<Vec<TranscriptionOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<ModelHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voices: Option<Vec<String>>,
}

impl OpenAIModel {
    pub fn validate(&self) -> ValidationResult {
        if let Field::Value(rate) = &self.per_user_rpm {
            require(*rate > 0.0, "per_user_rpm must be positive")?;
        }
        if let Some(health) = &self.health {
            health.validate()?;
        }
        if let Some(formats) = &self.output_formats {
            for format in formats.values() {
                if let Some(defaults) = &format.frame_defaults {
                    defaults.validate()?;
                }
            }
        }
        if let Some(units) = &self.pricing_units {
            for unit in units.values() {
                if let Some(quantity) = unit.quantity {
                    require(quantity > 0.0, "pricing quantity must be positive")?;
                }
            }
        }
        for adjustment in self.pricing_adjustments.iter().flatten() {
            require(
                adjustment.quantity > 0.0,
                "adjustment quantity must be positive",
            )?;
        }
        for duration in [self.min_duration, self.max_duration, self.default_duration]
            .into_iter()
            .flatten()
            .chain(self.allowed_durations.iter().flatten().copied())
        {
            require(duration > 0.0, "durations must be positive")?;
        }
        if let Some(maximum) = self.max_reference_videos {
            require(maximum > 0, "max_reference_videos must be positive")?;
        }
        if let Some(maximum) = self.max_reference_audios {
            require(maximum > 0, "max_reference_audios must be positive")?;
        }
        if let Some(constraints) = &self.audio_input_constraints {
            for seconds in [
                constraints.min_seconds,
                constraints.max_seconds,
                constraints.max_total_seconds,
            ]
            .into_iter()
            .flatten()
            {
                require(seconds > 0.0, "audio constraints must be positive")?;
            }
        }
        if let Field::Value(maximum) = &self.top_provider.max_completion_tokens {
            require(*maximum > 0, "max_completion_tokens must be positive")?;
        }
        Ok(())
    }
}

pub type GetModelResponse = OpenAIModel;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GetModelsResponse {
    pub object: ListObject,
    pub data: Vec<OpenAIModel>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_schema_retains_mcp_and_pricing_shapes() {
        let model: OpenAIModel = serde_json::from_str(
            r#"{"id":"m","object":"model","created":1,"owned_by":"p","aliases":[],"category":"text","community":false,"tags":[],"title":"M","paid_only":false,"top_provider":{"max_completion_tokens":null},"mcp_servers":["ask-jev"],"pricing_units":{"promptTextTokens":{"unit":"token","quantity":1}}}"#,
        )
        .unwrap();
        model.validate().unwrap();
        assert_eq!(
            model.mcp_servers.as_deref(),
            Some(&[McpServerId::AskJev][..])
        );
        let json = serde_json::to_value(model).unwrap();
        assert_eq!(
            json["top_provider"]["max_completion_tokens"],
            serde_json::Value::Null
        );
    }
}
