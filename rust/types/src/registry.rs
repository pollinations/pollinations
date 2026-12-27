use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{require, Field, ValidationResult};

pub mod adapters;
pub mod audio_models;
pub mod catalog;
pub mod cost_variants;
pub mod free_model_limits;
pub mod image_model_ids;
pub mod merge_fallbacks;
pub mod model3d_model_ids;
pub mod price_helpers;
pub mod receipt_helpers;
pub mod runtime;
pub mod text_models;
pub mod usage_headers;

pub use adapters::*;
pub use audio_models::get_audio_models;
pub use catalog::*;
pub use cost_variants::*;
pub use free_model_limits::*;
pub use image_model_ids::{get_image_model_ids, get_video_model_ids};
pub use merge_fallbacks::*;
pub use model3d_model_ids::get_model3d_model_ids;
pub use price_helpers::{
    flux31_image_cost_at, flux31_video_cost_at, jev116_input_token_cost_at, per_million,
};
pub use receipt_helpers::{reported_inference_port_cost, vercel_sonar_cost};
pub use runtime::*;
pub use text_models::get_text_models;
pub use usage_headers::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UsageType {
    PromptTextTokens,
    PromptCachedTokens,
    PromptCacheWriteTokens,
    PromptAudioTokens,
    PromptAudioSeconds,
    PromptImageTokens,
    PromptVideoTokens,
    PromptVideoSeconds,
    CompletionTextTokens,
    CompletionReasoningTokens,
    CompletionAudioTokens,
    CompletionAudioSeconds,
    CompletionImageTokens,
    CompletionVideoSeconds,
    CompletionVideoTokens,
}

impl UsageType {
    pub const ALL: [Self; 15] = [
        Self::PromptTextTokens,
        Self::PromptCachedTokens,
        Self::PromptCacheWriteTokens,
        Self::PromptAudioTokens,
        Self::PromptAudioSeconds,
        Self::PromptImageTokens,
        Self::PromptVideoTokens,
        Self::PromptVideoSeconds,
        Self::CompletionTextTokens,
        Self::CompletionReasoningTokens,
        Self::CompletionAudioTokens,
        Self::CompletionAudioSeconds,
        Self::CompletionImageTokens,
        Self::CompletionVideoSeconds,
        Self::CompletionVideoTokens,
    ];
}

/// Raw usage metrics. `Field` retains the difference between an omitted
/// property, an explicit null (invalid for this TypeScript type), and a number.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_text_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_cached_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_cache_write_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_audio_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_audio_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_image_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_video_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_video_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_text_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_reasoning_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_audio_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_audio_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_image_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_video_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_video_tokens: Field<f64>,
}

pub type CostDefinition = Usage;
pub type PriceDefinition = Usage;

impl Usage {
    pub fn field(&self, kind: UsageType) -> &Field<f64> {
        match kind {
            UsageType::PromptTextTokens => &self.prompt_text_tokens,
            UsageType::PromptCachedTokens => &self.prompt_cached_tokens,
            UsageType::PromptCacheWriteTokens => &self.prompt_cache_write_tokens,
            UsageType::PromptAudioTokens => &self.prompt_audio_tokens,
            UsageType::PromptAudioSeconds => &self.prompt_audio_seconds,
            UsageType::PromptImageTokens => &self.prompt_image_tokens,
            UsageType::PromptVideoTokens => &self.prompt_video_tokens,
            UsageType::PromptVideoSeconds => &self.prompt_video_seconds,
            UsageType::CompletionTextTokens => &self.completion_text_tokens,
            UsageType::CompletionReasoningTokens => &self.completion_reasoning_tokens,
            UsageType::CompletionAudioTokens => &self.completion_audio_tokens,
            UsageType::CompletionAudioSeconds => &self.completion_audio_seconds,
            UsageType::CompletionImageTokens => &self.completion_image_tokens,
            UsageType::CompletionVideoSeconds => &self.completion_video_seconds,
            UsageType::CompletionVideoTokens => &self.completion_video_tokens,
        }
    }

    pub fn field_mut(&mut self, kind: UsageType) -> &mut Field<f64> {
        match kind {
            UsageType::PromptTextTokens => &mut self.prompt_text_tokens,
            UsageType::PromptCachedTokens => &mut self.prompt_cached_tokens,
            UsageType::PromptCacheWriteTokens => &mut self.prompt_cache_write_tokens,
            UsageType::PromptAudioTokens => &mut self.prompt_audio_tokens,
            UsageType::PromptAudioSeconds => &mut self.prompt_audio_seconds,
            UsageType::PromptImageTokens => &mut self.prompt_image_tokens,
            UsageType::PromptVideoTokens => &mut self.prompt_video_tokens,
            UsageType::PromptVideoSeconds => &mut self.prompt_video_seconds,
            UsageType::CompletionTextTokens => &mut self.completion_text_tokens,
            UsageType::CompletionReasoningTokens => &mut self.completion_reasoning_tokens,
            UsageType::CompletionAudioTokens => &mut self.completion_audio_tokens,
            UsageType::CompletionAudioSeconds => &mut self.completion_audio_seconds,
            UsageType::CompletionImageTokens => &mut self.completion_image_tokens,
            UsageType::CompletionVideoSeconds => &mut self.completion_video_seconds,
            UsageType::CompletionVideoTokens => &mut self.completion_video_tokens,
        }
    }

    /// Iterate over present numeric metrics in registry declaration order.
    pub fn iter(&self) -> impl Iterator<Item = (UsageType, f64)> + '_ {
        UsageType::ALL
            .into_iter()
            .filter_map(|kind| match self.field(kind) {
                Field::Value(value) => Some((kind, *value)),
                Field::Undefined | Field::Null => None,
            })
    }

    pub fn validate(&self) -> ValidationResult {
        for kind in UsageType::ALL {
            require(
                !matches!(self.field(kind), Field::Null),
                format!("{kind:?} cannot be null"),
            )?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PriceUnit {
    Megapixel,
    Token,
    Byte,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PriceUnitDefinition {
    pub unit: PriceUnit,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub quantity: Field<f64>,
}

pub type PriceUnits = BTreeMap<UsageType, PriceUnitDefinition>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsageCost {
    #[serde(flatten)]
    pub usage: Usage,
    #[serde(rename = "totalCost")]
    pub total_cost: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsagePrice {
    #[serde(flatten)]
    pub usage: Usage,
    #[serde(rename = "totalPrice")]
    pub total_price: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CostVariantMetadata {
    pub label: String,
    pub description: String,
}

/// Apply the registry's cached/cache-write input-rate fallback. Explicit zero
/// values win; omitted and null cached rates use the input rate.
pub fn effective_rates(rates: &PriceDefinition) -> PriceDefinition {
    if rates.prompt_text_tokens.is_undefined() {
        return rates.clone();
    }
    let mut result = rates.clone();
    if matches!(&result.prompt_cached_tokens, Field::Undefined | Field::Null) {
        result.prompt_cached_tokens = rates.prompt_text_tokens.clone();
    }
    if matches!(
        &result.prompt_cache_write_tokens,
        Field::Undefined | Field::Null
    ) {
        result.prompt_cache_write_tokens = rates.prompt_text_tokens.clone();
    }
    result
}

/// Apply the image-input fallback only when the image rate is omitted.
pub fn with_image_input_rate(rates: &PriceDefinition) -> PriceDefinition {
    if rates.prompt_image_tokens.is_undefined() && !rates.prompt_text_tokens.is_undefined() {
        let mut result = rates.clone();
        result.prompt_image_tokens = rates.prompt_text_tokens.clone();
        result
    } else {
        rates.clone()
    }
}

pub(crate) fn js_or_zero(value: &Field<f64>) -> f64 {
    match value {
        Field::Value(number) if *number != 0.0 && !number.is_nan() => *number,
        _ => 0.0,
    }
}

pub(crate) fn js_nullish(value: &Field<f64>) -> Option<f64> {
    match value {
        Field::Value(number) => Some(*number),
        Field::Undefined | Field::Null => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_fallbacks_preserve_explicit_zero_and_null() {
        let rates = PriceDefinition {
            prompt_text_tokens: Field::Value(2.0),
            prompt_cached_tokens: Field::Value(0.0),
            prompt_image_tokens: Field::Null,
            ..Default::default()
        };
        let effective = effective_rates(&rates);
        assert!(matches!(effective.prompt_cached_tokens, Field::Value(0.0)));
        assert!(matches!(
            effective.prompt_cache_write_tokens,
            Field::Value(2.0)
        ));
        let with_image = with_image_input_rate(&rates);
        assert!(matches!(with_image.prompt_image_tokens, Field::Null));
    }

    #[test]
    fn usage_json_distinguishes_omitted_null_and_numbers() {
        let usage: Usage =
            serde_json::from_str(r#"{"promptTextTokens":1.5,"promptCachedTokens":null}"#).unwrap();
        assert!(matches!(usage.prompt_text_tokens, Field::Value(1.5)));
        assert!(matches!(usage.prompt_cached_tokens, Field::Null));
        assert!(usage.prompt_audio_tokens.is_undefined());
        assert!(usage.validate().is_err());
        let json = serde_json::to_value(usage).unwrap();
        assert!(json.get("promptCachedTokens").is_some());
        assert!(json.get("promptAudioTokens").is_none());
    }
}
