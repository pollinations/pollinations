use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::adapters::{select_cost_variant_with_adapter, CallbackAdapter};
use super::{
    effective_rates, with_image_input_rate, CostDefinition, CostVariantMetadata, PriceDefinition,
    PriceUnits, Usage, UsageCost, UsagePrice, UsageType,
};
use crate::domain::{
    AspectRatio, ModelCategory, ModelInputModality, ModelOutputModality, VideoCapability,
    VideoTaskType,
};
use crate::openapi::models::{
    AudioInputConstraints, ModelOutputFormat, PricingDimension, TranscriptionOption,
};
use crate::safety::SafetyFeature;
use crate::{Field, ValidationError, ValidationResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchContextSize {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StemVariation {
    #[serde(rename = "two_stems_v1")]
    TwoStemsV1,
    #[serde(rename = "six_stems_v1")]
    SixStemsV1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CostVariantSelectionStatus {
    Base,
    Selected,
    Unknown,
    SelectorError,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardrailInput {
    pub content_units: f64,
    pub cost: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBilling {
    pub units: f64,
    pub unit_cost: f64,
}

/// Normalized request facts used by registry selectors and billing rules.
/// `Field` retains omitted versus explicit null at deserialization boundaries.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingInput {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub resolution: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub quality: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_image: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_reference_video: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_references: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_image_dimension: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub megapixels: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub search_context_size: Field<SearchContextSize>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_diarization: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_prompt: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub stem_variation: Field<StemVariation>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub has_explicit_cache_hit: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub guardrail: Field<GuardrailInput>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_billing: Field<ProviderBilling>,
}

impl PricingInput {
    pub fn validate(&self) -> ValidationResult {
        for (name, is_null) in [
            ("resolution", matches!(self.resolution, Field::Null)),
            ("quality", matches!(self.quality, Field::Null)),
            ("hasImage", matches!(self.has_image, Field::Null)),
            (
                "hasReferenceVideo",
                matches!(self.has_reference_video, Field::Null),
            ),
            ("hasReferences", matches!(self.has_references, Field::Null)),
            (
                "maxImageDimension",
                matches!(self.max_image_dimension, Field::Null),
            ),
            ("megapixels", matches!(self.megapixels, Field::Null)),
            (
                "searchContextSize",
                matches!(self.search_context_size, Field::Null),
            ),
            (
                "hasDiarization",
                matches!(self.has_diarization, Field::Null),
            ),
            ("hasPrompt", matches!(self.has_prompt, Field::Null)),
            ("stemVariation", matches!(self.stem_variation, Field::Null)),
            (
                "hasExplicitCacheHit",
                matches!(self.has_explicit_cache_hit, Field::Null),
            ),
            ("guardrail", matches!(self.guardrail, Field::Null)),
            (
                "providerBilling",
                matches!(self.provider_billing, Field::Null),
            ),
        ] {
            if is_null {
                return Err(ValidationError::new(format!("{name} must not be null")));
            }
        }
        if let Field::Value(value) = self.megapixels {
            if !value.is_finite() || value < 0.0 {
                return Err(ValidationError::new(
                    "megapixels must be finite and nonnegative",
                ));
            }
        }
        if let Field::Value(value) = self.max_image_dimension {
            if !value.is_finite() || value < 0.0 {
                return Err(ValidationError::new(
                    "maxImageDimension must be finite and nonnegative",
                ));
            }
        }
        if let Field::Value(guardrail) = &self.guardrail {
            if !guardrail.content_units.is_finite()
                || !guardrail.cost.is_finite()
                || guardrail.content_units < 0.0
                || guardrail.cost < 0.0
            {
                return Err(ValidationError::new(
                    "guardrail values must be finite and nonnegative",
                ));
            }
        }
        if let Field::Value(billing) = &self.provider_billing {
            if !billing.units.is_finite()
                || !billing.unit_cost.is_finite()
                || billing.units < 0.0
                || billing.unit_cost < 0.0
            {
                return Err(ValidationError::new(
                    "provider billing values must be finite and nonnegative",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DynamicCallback {
    pub kind: String,
    #[serde(default)]
    pub parameters: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CostVariantSelector {
    LongContextAbove(u64),
    LongContextAtLeast(u64),
    MatchResolution(Vec<String>),
    Custom(DynamicCallback),
}

impl CostVariantSelector {
    pub fn select(&self, usage: &Usage, input: Option<&PricingInput>) -> Option<String> {
        match self {
            Self::LongContextAbove(minimum) => {
                (total_prompt_tokens(usage) > *minimum as f64).then(|| "long_context".to_string())
            }
            Self::LongContextAtLeast(minimum) => {
                (total_prompt_tokens(usage) >= *minimum as f64).then(|| "long_context".to_string())
            }
            Self::MatchResolution(resolutions) => {
                let resolution = match input.map(|input| &input.resolution) {
                    Some(Field::Value(resolution)) => resolution,
                    _ => return None,
                };
                resolutions
                    .iter()
                    .find(|candidate| *candidate == resolution)
                    .cloned()
            }
            Self::Custom(_) => None,
        }
    }
}

pub fn total_prompt_tokens(usage: &Usage) -> f64 {
    [
        UsageType::PromptTextTokens,
        UsageType::PromptCachedTokens,
        UsageType::PromptCacheWriteTokens,
        UsageType::PromptAudioTokens,
        UsageType::PromptImageTokens,
        UsageType::PromptVideoTokens,
    ]
    .into_iter()
    .map(|kind| nullish_number(usage.field(kind)))
    .sum()
}

pub fn long_context_above(min_prompt_tokens: u64, usage: &Usage) -> Option<String> {
    CostVariantSelector::LongContextAbove(min_prompt_tokens).select(usage, None)
}

pub fn long_context_at_least(min_prompt_tokens: u64, usage: &Usage) -> Option<String> {
    CostVariantSelector::LongContextAtLeast(min_prompt_tokens).select(usage, None)
}

pub fn match_resolution(resolutions: &[String], input: Option<&PricingInput>) -> Option<String> {
    CostVariantSelector::MatchResolution(resolutions.to_vec()).select(&Usage::default(), input)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingOption {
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
#[serde(rename_all = "camelCase")]
pub struct PublicPricingDefinition {
    pub label: String,
    pub quantity: f64,
    pub unit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option: Option<PricingOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingRateDefinition {
    pub id: String,
    pub description: String,
    pub kind: String,
    pub unit: String,
    pub unit_cost: f64,
    pub public_pricing: PublicPricingDefinition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdjustmentCount {
    Zero,
    GuardrailContentUnits,
    ProviderBillingUnits,
    RealtimeCachedAudio,
    RealtimeCachedImage,
    WebSearch,
    Custom(DynamicCallback),
}

impl Default for AdjustmentCount {
    fn default() -> Self {
        Self::Zero
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum UnitCostResolution {
    ProviderBillingUnitCost,
    Custom(DynamicCallback),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BillingAdjustmentRule {
    #[serde(flatten)]
    pub rate: BillingRateDefinition,
    #[serde(default, rename = "countUnits")]
    pub count_units: AdjustmentCount,
    #[serde(default, rename = "resolveUnitCost")]
    pub resolve_unit_cost: Option<UnitCostResolution>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum TotalCostResolution {
    GuardrailCost,
    InferencePortReportedCost,
    VercelSonarCost,
    Custom(DynamicCallback),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PriceFromUsage {
    Enabled(bool),
    Rates(PriceDefinition),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adjustments: Vec<BillingAdjustmentRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolve_total_cost: Option<TotalCostResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_from_usage: Option<PriceFromUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingAdjustment {
    pub rule_id: String,
    pub kind: String,
    pub unit: String,
    pub units: f64,
    pub unit_cost: f64,
    pub cost: f64,
    pub price: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameConflicts {
    All,
    Images,
}

/// Serializable registry data. TypeScript function-valued fields are represented
/// by the small selector/resolution enums above; no JavaScript is executed here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefinition {
    pub aliases: Vec<String>,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub per_user_rpm: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub fallbacks: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub fallback_on_statuses: Field<Vec<u16>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub required_safety_features: Field<Vec<SafetyFeature>>,
    pub publisher: String,
    pub category: ModelCategory,
    pub cost: CostDefinition,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub bill_media_input_as_text: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cost_variants: Field<BTreeMap<String, CostDefinition>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cost_variant_metadata: Field<BTreeMap<String, CostVariantMetadata>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub default_cost_variant_label: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub pricing_dimensions: Field<Vec<PricingDimension>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub select_cost_variant: Field<CostVariantSelector>,
    pub price_multiplier: f64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub price_multiplier_variants: Field<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub billing: Field<BillingRules>,
    pub added_date: f64,
    pub title: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub brand_url: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub brand_icon_url: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub description: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_modalities: Field<Vec<ModelInputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_formats: Field<BTreeMap<String, ModelOutputFormat>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_modalities: Field<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub tools: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supported_parameters: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub search: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub primary_supports_search: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub code_execution: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub context_length: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub voices: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub is_specialized: Field<bool>,
    pub paid_only: bool,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub alpha: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub flat_rate: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub price_units: Field<PriceUnits>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub hidden: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub fallback_only: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub owner_user_id: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_version: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supported_endpoints: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub resolutions: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub aspect_ratios: Field<Vec<AspectRatio>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub selectable_aspect_ratios: Field<Vec<AspectRatio>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub sizes: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub video_capabilities: Field<Vec<VideoCapability>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub video_tasks: Field<Vec<VideoTaskType>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub min_duration: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_duration: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub default_duration: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub min_billed_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub billed_seconds_follow_reference: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_picked_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_reference_video_seconds: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub allowed_durations: Field<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub duration_step: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_reference_images: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub frame_conflicts: Field<FrameConflicts>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_reference_videos: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_reference_audios: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_input_constraints: Field<AudioInputConstraints>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub transcription_options: Field<Vec<TranscriptionOption>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_transparency: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub max_completion_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_structured_output: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_json_mode: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_logprobs: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_multiple_choices: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_chat_verbosity: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_explicit_prompt_cache: Field<bool>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub supports_streaming: Field<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for ModelDefinition {
    fn default() -> Self {
        Self {
            aliases: Vec::new(),
            provider: String::new(),
            per_user_rpm: Field::Undefined,
            fallbacks: Field::Undefined,
            fallback_on_statuses: Field::Undefined,
            required_safety_features: Field::Undefined,
            publisher: String::new(),
            category: ModelCategory::Text,
            cost: Usage::default(),
            bill_media_input_as_text: Field::Undefined,
            cost_variants: Field::Undefined,
            cost_variant_metadata: Field::Undefined,
            default_cost_variant_label: Field::Undefined,
            pricing_dimensions: Field::Undefined,
            select_cost_variant: Field::Undefined,
            price_multiplier: 1.0,
            price_multiplier_variants: Field::Undefined,
            billing: Field::Undefined,
            added_date: 0.0,
            title: String::new(),
            brand_url: Field::Undefined,
            brand_icon_url: Field::Undefined,
            description: Field::Undefined,
            input_modalities: Field::Undefined,
            output_formats: Field::Undefined,
            output_modalities: Field::Undefined,
            tools: Field::Undefined,
            supported_parameters: Field::Undefined,
            reasoning: Field::Undefined,
            search: Field::Undefined,
            primary_supports_search: Field::Undefined,
            code_execution: Field::Undefined,
            context_length: Field::Undefined,
            voices: Field::Undefined,
            is_specialized: Field::Undefined,
            paid_only: false,
            alpha: Field::Undefined,
            flat_rate: Field::Undefined,
            price_units: Field::Undefined,
            hidden: Field::Undefined,
            fallback_only: Field::Undefined,
            owner_user_id: Field::Undefined,
            cache_version: Field::Undefined,
            supported_endpoints: Field::Undefined,
            resolutions: Field::Undefined,
            aspect_ratios: Field::Undefined,
            selectable_aspect_ratios: Field::Undefined,
            sizes: Field::Undefined,
            video_capabilities: Field::Undefined,
            video_tasks: Field::Undefined,
            min_duration: Field::Undefined,
            max_duration: Field::Undefined,
            default_duration: Field::Undefined,
            min_billed_seconds: Field::Undefined,
            billed_seconds_follow_reference: Field::Undefined,
            max_picked_seconds: Field::Undefined,
            max_reference_video_seconds: Field::Undefined,
            allowed_durations: Field::Undefined,
            duration_step: Field::Undefined,
            max_reference_images: Field::Undefined,
            frame_conflicts: Field::Undefined,
            max_reference_videos: Field::Undefined,
            max_reference_audios: Field::Undefined,
            audio_input_constraints: Field::Undefined,
            transcription_options: Field::Undefined,
            supports_transparency: Field::Undefined,
            max_completion_tokens: Field::Undefined,
            supports_structured_output: Field::Undefined,
            supports_json_mode: Field::Undefined,
            supports_logprobs: Field::Undefined,
            supports_multiple_choices: Field::Undefined,
            supports_chat_verbosity: Field::Undefined,
            supports_explicit_prompt_cache: Field::Undefined,
            supports_streaming: Field::Undefined,
            extra: BTreeMap::new(),
        }
    }
}

impl ModelDefinition {
    pub fn validate(&self) -> ValidationResult {
        if !self.price_multiplier.is_finite() {
            return Err(ValidationError::new("priceMultiplier must be finite"));
        }
        self.cost.validate()?;
        for (name, is_null) in [
            ("perUserRpm", matches!(&self.per_user_rpm, Field::Null)),
            (
                "billMediaInputAsText",
                matches!(&self.bill_media_input_as_text, Field::Null),
            ),
            ("flatRate", matches!(&self.flat_rate, Field::Null)),
            ("hidden", matches!(&self.hidden, Field::Null)),
            ("fallbackOnly", matches!(&self.fallback_only, Field::Null)),
        ] {
            if is_null {
                return Err(ValidationError::new(format!("{name} must not be null")));
            }
        }
        if let Field::Value(value) = &self.per_user_rpm {
            if !value.is_finite() || *value <= 0.0 {
                return Err(ValidationError::new("perUserRpm must be positive"));
            }
        }
        if let Field::Value(rules) = &self.billing {
            for rule in &rules.adjustments {
                if !rule.rate.unit_cost.is_finite() || rule.rate.unit_cost < 0.0 {
                    return Err(ValidationError::new("billing unitCost must be nonnegative"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistryError {
    InvalidModelOrAlias(String),
    InvalidModel(String),
}

impl fmt::Display for RegistryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidModelOrAlias(model) => write!(
                formatter,
                "Invalid model or alias: \"{model}\". Must be a valid model name or alias."
            ),
            Self::InvalidModel(model) => write!(formatter, "Invalid model: \"{model}\""),
        }
    }
}

impl std::error::Error for RegistryError {}

/// Insertion-ordered registry, matching JavaScript object iteration for aliases.
#[derive(Debug, Clone, Default)]
pub struct Registry {
    entries: Vec<(String, ModelDefinition)>,
}

impl Registry {
    pub fn new(entries: Vec<(String, ModelDefinition)>) -> Self {
        Self { entries }
    }

    pub fn entries(&self) -> &[(String, ModelDefinition)] {
        &self.entries
    }

    pub fn resolve_model_name(&self, model: &str) -> Result<&str, RegistryError> {
        if let Some((canonical, _)) = self
            .entries
            .iter()
            .find(|(canonical, _)| canonical == model)
        {
            return Ok(canonical);
        }
        self.entries
            .iter()
            .find(|(_, definition)| definition.aliases.iter().any(|alias| alias == model))
            .map(|(canonical, _)| canonical.as_str())
            .ok_or_else(|| RegistryError::InvalidModelOrAlias(model.to_string()))
    }

    pub fn get_registry_model_definition(
        &self,
        model: &str,
    ) -> Result<&ModelDefinition, RegistryError> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| definition)
            .ok_or_else(|| RegistryError::InvalidModel(model.to_string()))
    }

    pub fn get_model(&self, model_or_alias: &str) -> Result<&ModelDefinition, RegistryError> {
        let canonical = self.resolve_model_name(model_or_alias)?;
        self.get_registry_model_definition(canonical)
    }

    pub fn get_models(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_models(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, definition)| is_visible_model_definition(definition))
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_models_by_category(&self, category: ModelCategory) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, definition)| {
                definition.category == category && is_visible_model_definition(definition)
            })
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_cost_definition(&self, model: &str) -> Option<CostDefinition> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| definition.cost.clone())
    }

    pub fn get_price_definition(&self, model: &str) -> Option<PriceDefinition> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| get_price_definition_for_model(definition, None))
    }

    pub fn calculate_cost(
        &self,
        model: &str,
        usage: &Usage,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<UsageCost, RegistryError> {
        let definition = self.get_registry_model_definition(model)?;
        Ok(calculate_cost_for_model_definition(
            model, usage, definition, output, input,
        ))
    }

    pub fn calculate_price(
        &self,
        model: &str,
        usage: &Usage,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<UsagePrice, RegistryError> {
        let definition = self.get_registry_model_definition(model)?;
        Ok(calculate_price_for_model_definition(
            model, usage, definition, output, input,
        ))
    }
}

pub fn resolve_model_name<'a>(
    registry: &'a Registry,
    model: &str,
) -> Result<&'a str, RegistryError> {
    registry.resolve_model_name(model)
}

pub fn get_models(registry: &Registry) -> Vec<String> {
    registry.get_models()
}

pub fn get_registry_model_definition<'a>(
    registry: &'a Registry,
    model: &str,
) -> Result<&'a ModelDefinition, RegistryError> {
    registry.get_registry_model_definition(model)
}

pub fn get_cost_definition(registry: &Registry, model: &str) -> Option<CostDefinition> {
    registry.get_cost_definition(model)
}

pub fn get_price_definition(registry: &Registry, model: &str) -> Option<PriceDefinition> {
    registry.get_price_definition(model)
}

pub fn is_visible_model_definition(definition: &ModelDefinition) -> bool {
    !matches!(definition.hidden, Field::Value(true))
        && !matches!(definition.fallback_only, Field::Value(true))
}

pub fn has_additional_billing(definition: &ModelDefinition) -> bool {
    match &definition.billing {
        Field::Value(billing) => {
            !price_from_usage_truthy(billing.price_from_usage.as_ref())
                || !billing.adjustments.is_empty()
        }
        Field::Undefined | Field::Null => false,
    }
}

pub fn is_flat_rate_model(definition: &ModelDefinition) -> bool {
    match definition.flat_rate {
        Field::Value(value) => value,
        Field::Undefined | Field::Null => {
            definition.category == ModelCategory::Image
                && definition.cost.prompt_text_tokens.is_undefined()
        }
    }
}

pub fn is_free_model(definition: &ModelDefinition) -> bool {
    matches!(definition.billing, Field::Undefined | Field::Null)
        && get_cost_sheets_for_model(definition).iter().all(|sheet| {
            UsageType::ALL.into_iter().all(|kind| {
                match sheet.field(kind) {
                    Field::Undefined => true,
                    Field::Value(rate) => *rate == 0.0,
                    // Object.values includes explicit null, and null === 0 is
                    // false in the TypeScript implementation.
                    Field::Null => false,
                }
            })
        })
}

pub fn shares_free_model_limits(definition: &ModelDefinition, agent: bool) -> bool {
    !agent && is_free_model(definition)
}

pub fn duration_error(model: &str, definition: &ModelDefinition, duration: f64) -> Option<String> {
    let accepted = match &definition.allowed_durations {
        Field::Value(allowed) => allowed.contains(&duration),
        Field::Undefined | Field::Null => {
            duration >= nullish_or(definition.min_duration.as_ref(), duration)
                && duration <= nullish_or(definition.max_duration.as_ref(), duration)
        }
    };
    if accepted {
        return None;
    }
    let range = match &definition.allowed_durations {
        Field::Value(allowed) => allowed
            .iter()
            .map(|value| js_number_to_string(*value))
            .collect::<Vec<_>>()
            .join(", "),
        Field::Undefined | Field::Null => format!(
            "{}-{}",
            optional_number_string(definition.min_duration.as_ref()),
            optional_number_string(definition.max_duration.as_ref())
        ),
    };
    Some(format!(
        "Unsupported duration for {model}: {}. It accepts {range} seconds.",
        js_number_to_string(duration)
    ))
}

fn nullish_or(value: Field<&f64>, fallback: f64) -> f64 {
    match value {
        Field::Value(number) => *number,
        Field::Undefined | Field::Null => fallback,
    }
}

fn optional_number_string(value: Field<&f64>) -> String {
    match value {
        Field::Value(number) => js_number_to_string(*number),
        Field::Undefined => "undefined".to_string(),
        Field::Null => "null".to_string(),
    }
}

fn js_number_to_string(value: f64) -> String {
    if value == 0.0 {
        "0".to_string()
    } else {
        value.to_string()
    }
}

pub fn derive_price(cost_definition: &CostDefinition, price_multiplier: f64) -> PriceDefinition {
    if price_multiplier == 1.0 {
        return cost_definition.clone();
    }
    let mut result = CostDefinition::default();
    for kind in UsageType::ALL {
        let value = match cost_definition.field(kind) {
            Field::Value(number) => Field::Value(number * price_multiplier),
            Field::Null => Field::Value(0.0),
            Field::Undefined => Field::Undefined,
        };
        *result.field_mut(kind) = value;
    }
    result
}

pub fn get_price_multiplier(definition: &ModelDefinition, variant: Option<&str>) -> f64 {
    variant
        .and_then(|variant| match &definition.price_multiplier_variants {
            Field::Value(variants) => variants.get(variant).copied(),
            Field::Undefined | Field::Null => None,
        })
        .unwrap_or(definition.price_multiplier)
}

fn merge_rates(base: &CostDefinition, overlay: &CostDefinition) -> CostDefinition {
    let mut merged = base.clone();
    for kind in UsageType::ALL {
        if !overlay.field(kind).is_undefined() {
            *merged.field_mut(kind) = overlay.field(kind).clone();
        }
    }
    merged
}

pub fn get_price_definition_for_model(
    definition: &ModelDefinition,
    variant: Option<&str>,
) -> PriceDefinition {
    if let Field::Value(BillingRules {
        price_from_usage: Some(PriceFromUsage::Rates(fixed)),
        ..
    }) = &definition.billing
    {
        return fixed.clone();
    }
    let rates = match variant {
        Some(variant) => match &definition.cost_variants {
            Field::Value(variants) => variants
                .get(variant)
                .map(|overlay| merge_rates(&definition.cost, overlay))
                .unwrap_or_else(|| definition.cost.clone()),
            Field::Undefined | Field::Null => definition.cost.clone(),
        },
        None => definition.cost.clone(),
    };
    derive_price(&rates, get_price_multiplier(definition, variant))
}

pub fn get_cost_sheets_for_model(definition: &ModelDefinition) -> Vec<CostDefinition> {
    let variants: Vec<CostDefinition> = match &definition.cost_variants {
        Field::Value(variants) => variants
            .values()
            .map(|variant| merge_rates(&definition.cost, variant))
            .collect(),
        Field::Undefined | Field::Null => Vec::new(),
    };
    std::iter::once(definition.cost.clone())
        .chain(variants)
        .collect()
}

pub fn is_fallback_pricing_allowed(primary: &PriceDefinition, target: &PriceDefinition) -> bool {
    let quoted = effective_rates(primary);
    let target = effective_rates(target);
    UsageType::ALL
        .into_iter()
        .all(|kind| match target.field(kind) {
            Field::Undefined => true,
            Field::Null => 0.0 <= nullish_number(quoted.field(kind)),
            Field::Value(price) => *price <= nullish_number(quoted.field(kind)),
        })
}

fn nullish_number(value: &Field<f64>) -> f64 {
    match value {
        Field::Value(number) => *number,
        Field::Undefined | Field::Null => 0.0,
    }
}

fn convert_usage(usage: &Usage, rate_definition: &CostDefinition) -> Usage {
    let rates = with_image_input_rate(&effective_rates(rate_definition));
    let mut converted = Usage::default();
    for kind in UsageType::ALL {
        let amount = match usage.field(kind) {
            Field::Value(amount) => *amount,
            Field::Null => 0.0,
            Field::Undefined => continue,
        };
        if amount == 0.0 {
            *converted.field_mut(kind) = Field::Value(0.0);
            continue;
        }
        let rate_kind = if kind == UsageType::CompletionReasoningTokens {
            UsageType::CompletionTextTokens
        } else {
            kind
        };
        let rate = match rates.field(rate_kind) {
            Field::Value(rate) => *rate,
            Field::Null => 0.0,
            Field::Undefined => {
                // The TypeScript missing-rate branch returns zero directly;
                // it does not multiply NaN by an implicit zero rate.
                *converted.field_mut(kind) = Field::Value(0.0);
                continue;
            }
        };
        *converted.field_mut(kind) = Field::Value(amount * rate);
    }
    converted
}

fn calculate_linear_cost(usage: &Usage, cost_definition: &CostDefinition) -> UsageCost {
    let converted = convert_usage(usage, cost_definition);
    let total_cost = converted.iter().map(|(_, cost)| cost).sum();
    UsageCost {
        usage: converted,
        total_cost,
    }
}

fn output_events<'a>(output: &'a Value) -> Vec<&'a Value> {
    output
        .get("streamEvents")
        .and_then(Value::as_array)
        .map(|events| events.iter().collect())
        .unwrap_or_else(|| vec![output])
}

fn number_at<'a>(value: &'a Value, path: &[&str]) -> Option<f64> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
    }
    current.as_f64().filter(|number| number.is_finite())
}

fn count_web_searches(output: &Value) -> f64 {
    output_events(output)
        .into_iter()
        .rev()
        .find_map(|event| {
            let usage = event
                .get("usage")
                .filter(|usage| !usage.is_null())
                .or_else(|| {
                    event
                        .get("response")
                        .and_then(|response| response.get("usage"))
                        .filter(|usage| !usage.is_null())
                })?;
            let count = number_at(usage, &["tool_calls_details", "search_web", "invocation"])
                .or_else(|| {
                    number_at(usage, &["server_tool_use_details", "web_search_requests"])
                })?;
            (count > 0.0 && count.fract() == 0.0).then_some(count)
        })
        .unwrap_or(0.0)
}

fn cached_tokens(output: Option<&Value>, modality: &str) -> f64 {
    let Some(tokens) = output
        .and_then(|output| output.get("realtimeCache"))
        .and_then(|cache| cache.get(format!("{modality}Tokens")))
        .and_then(Value::as_f64)
        .filter(|tokens| tokens.is_finite() && *tokens > 0.0)
    else {
        return 0.0;
    };
    tokens
}

fn count_units(
    rule: &BillingAdjustmentRule,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    adapter: Option<&dyn CallbackAdapter>,
) -> f64 {
    match &rule.count_units {
        AdjustmentCount::Zero => 0.0,
        AdjustmentCount::GuardrailContentUnits => input
            .and_then(|input| match &input.guardrail {
                Field::Value(guardrail) => Some(guardrail.content_units),
                Field::Undefined | Field::Null => None,
            })
            .unwrap_or(0.0),
        AdjustmentCount::ProviderBillingUnits => input
            .and_then(|input| match &input.provider_billing {
                Field::Value(billing) => Some(billing.units),
                Field::Undefined | Field::Null => None,
            })
            .unwrap_or(0.0),
        AdjustmentCount::RealtimeCachedAudio => cached_tokens(output, "audio"),
        AdjustmentCount::RealtimeCachedImage => cached_tokens(output, "image"),
        AdjustmentCount::WebSearch => output.map(count_web_searches).unwrap_or(0.0),
        AdjustmentCount::Custom(callback) => adapter
            .and_then(|adapter| adapter.count_units(callback, output, input).ok())
            .unwrap_or(0.0),
    }
}

pub fn calculate_billing_adjustments(
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    price_multiplier: f64,
) -> Vec<BillingAdjustment> {
    calculate_billing_adjustments_inner("", definition, output, input, price_multiplier, None)
}

pub fn calculate_billing_adjustments_with_adapter(
    model: &str,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    price_multiplier: f64,
    adapter: &dyn CallbackAdapter,
) -> Vec<BillingAdjustment> {
    calculate_billing_adjustments_inner(
        model,
        definition,
        output,
        input,
        price_multiplier,
        Some(adapter),
    )
}

fn calculate_billing_adjustments_inner(
    model: &str,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    price_multiplier: f64,
    adapter: Option<&dyn CallbackAdapter>,
) -> Vec<BillingAdjustment> {
    let Field::Value(billing) = &definition.billing else {
        return Vec::new();
    };
    billing
        .adjustments
        .iter()
        .filter_map(|rule| {
            let units = count_units(rule, output, input, adapter);
            if units == 0.0 {
                return None;
            }
            let unit_cost = match &rule.resolve_unit_cost {
                Some(UnitCostResolution::ProviderBillingUnitCost) => input
                    .and_then(|input| match &input.provider_billing {
                        Field::Value(billing) => Some(billing.unit_cost),
                        Field::Undefined | Field::Null => None,
                    })
                    .unwrap_or(rule.rate.unit_cost),
                Some(UnitCostResolution::Custom(callback)) => adapter
                    .and_then(|adapter| {
                        adapter
                            .resolve_unit_cost(callback, output, model, input)
                            .ok()
                    })
                    .unwrap_or(rule.rate.unit_cost),
                None => rule.rate.unit_cost,
            };
            let cost = units * unit_cost;
            Some(BillingAdjustment {
                rule_id: rule.rate.id.clone(),
                kind: rule.rate.kind.clone(),
                unit: rule.rate.unit.clone(),
                units,
                unit_cost,
                cost,
                price: cost * price_multiplier,
            })
        })
        .collect()
}

fn price_from_usage_truthy(price: Option<&PriceFromUsage>) -> bool {
    match price {
        Some(PriceFromUsage::Enabled(value)) => *value,
        Some(PriceFromUsage::Rates(_)) => true,
        None => false,
    }
}

fn reported_total_cost(
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    adapter: Option<&dyn CallbackAdapter>,
) -> Option<f64> {
    let Field::Value(billing) = &definition.billing else {
        return None;
    };
    match billing.resolve_total_cost.as_ref()? {
        TotalCostResolution::GuardrailCost => input.and_then(|input| match &input.guardrail {
            Field::Value(guardrail) => Some(guardrail.cost),
            Field::Undefined | Field::Null => None,
        }),
        TotalCostResolution::InferencePortReportedCost => output.and_then(|output| {
            output_events(output).into_iter().rev().find_map(|event| {
                let cost = number_at(event, &["usage", "payg_credits_charged"])
                    .or_else(|| number_at(event, &["payg_usage", "payg_credits_charged"]))
                    .or_else(|| number_at(event, &["payg_credits_charged"]))?;
                (cost >= 0.0).then_some(cost)
            })
        }),
        TotalCostResolution::VercelSonarCost => output.and_then(|output| {
            output_events(output).into_iter().rev().find_map(|event| {
                let usage = event
                    .get("usage")
                    .filter(|usage| !usage.is_null())
                    .or_else(|| {
                        event
                            .get("response")
                            .and_then(|response| response.get("usage"))
                            .filter(|usage| !usage.is_null())
                    })?;
                let cost = usage.get("cost")?;
                let total = cost.get("total_cost").unwrap_or(cost);
                let total = total
                    .as_f64()
                    .filter(|total| total.is_finite() && *total >= 0.0)?;
                Some(total)
            })
        }),
        TotalCostResolution::Custom(callback) => adapter
            .and_then(|adapter| adapter.resolve_total_cost(callback, output, input).ok())
            .flatten(),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageBilling {
    pub cost: UsageCost,
    pub price: UsagePrice,
    pub adjustments: Vec<BillingAdjustment>,
    pub price_definition: PriceDefinition,
    pub cost_variant: Option<String>,
    pub cost_variant_status: CostVariantSelectionStatus,
    pub served_price: f64,
}

pub struct UsageBillingInput<'a> {
    pub model: &'a str,
    pub usage: &'a Usage,
    pub served_by: &'a ModelDefinition,
    pub quoted_by: Option<&'a ModelDefinition>,
    pub output: Option<&'a Value>,
    pub input: Option<&'a PricingInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CostVariantSelection {
    name: Option<String>,
    status: CostVariantSelectionStatus,
}

fn select_cost_variant(
    usage: &Usage,
    definition: &ModelDefinition,
    input: Option<&PricingInput>,
    adapter: Option<&dyn CallbackAdapter>,
) -> CostVariantSelection {
    let Field::Value(selector) = &definition.select_cost_variant else {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Base,
        };
    };
    let selected = match adapter {
        Some(adapter) => select_cost_variant_with_adapter(selector, usage, input, adapter),
        None => Ok(selector.select(usage, input)),
    };
    let name = match selected {
        Ok(name) => name,
        Err(_) => {
            return CostVariantSelection {
                name: None,
                status: CostVariantSelectionStatus::SelectorError,
            }
        }
    };
    let Some(name) = name else {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Base,
        };
    };
    let known = match &definition.cost_variants {
        Field::Value(variants) => variants.contains_key(&name),
        Field::Undefined | Field::Null => false,
    };
    if !known {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Unknown,
        };
    }
    CostVariantSelection {
        name: Some(name),
        status: CostVariantSelectionStatus::Selected,
    }
}

fn rate_against(
    model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    adapter: Option<&dyn CallbackAdapter>,
) -> UsageBilling {
    let selection = select_cost_variant(usage, definition, input, adapter);
    let cost_variant = selection.name.clone();
    let price_multiplier = get_price_multiplier(definition, cost_variant.as_deref());
    let adjustments = calculate_billing_adjustments_inner(
        model,
        definition,
        output,
        input,
        price_multiplier,
        adapter,
    );
    let adjustment_cost: f64 = adjustments.iter().map(|adjustment| adjustment.cost).sum();
    let adjustment_price: f64 = adjustments.iter().map(|adjustment| adjustment.price).sum();
    let rates = cost_variant.as_ref().map_or_else(
        || definition.cost.clone(),
        |variant| match &definition.cost_variants {
            Field::Value(variants) => variants
                .get(variant)
                .map(|overlay| merge_rates(&definition.cost, overlay))
                .unwrap_or_else(|| definition.cost.clone()),
            Field::Undefined | Field::Null => definition.cost.clone(),
        },
    );
    let effective_cost = if matches!(definition.bill_media_input_as_text, Field::Value(true)) {
        let text_rate = rates.prompt_text_tokens.clone();
        let mut media_rates = CostDefinition::default();
        if !text_rate.is_undefined() {
            if matches!(usage.prompt_audio_tokens, Field::Value(amount) if amount != 0.0) {
                media_rates.prompt_audio_tokens = text_rate.clone();
            }
            if matches!(usage.prompt_video_tokens, Field::Value(amount) if amount != 0.0) {
                media_rates.prompt_video_tokens = text_rate;
            }
        }
        merge_rates(&media_rates, &rates)
    } else {
        rates
    };
    let usage_cost = calculate_linear_cost(usage, &effective_cost);
    let cost = if adjustment_cost == 0.0 {
        usage_cost.clone()
    } else {
        UsageCost {
            usage: usage_cost.usage.clone(),
            total_cost: usage_cost.total_cost + adjustment_cost,
        }
    };
    let fixed_prices = match &definition.billing {
        Field::Value(billing) => billing.price_from_usage.as_ref(),
        Field::Undefined | Field::Null => None,
    };
    let usage_price = match fixed_prices {
        Some(PriceFromUsage::Rates(fixed)) => convert_usage(usage, fixed),
        _ => {
            let mut price = Usage::default();
            for (kind, cost) in usage_cost.usage.iter() {
                *price.field_mut(kind) = Field::Value(cost * price_multiplier);
            }
            price
        }
    };
    let token_total_price: f64 = usage_price.iter().map(|(_, price)| price).sum();
    let price = UsagePrice {
        usage: usage_price,
        total_price: round_pollen_ledger_amount(token_total_price + adjustment_price),
    };
    let reported_cost = reported_total_cost(definition, output, input, adapter);
    let (cost, price) = match reported_cost {
        Some(reported) => (
            UsageCost {
                usage: Usage::default(),
                total_cost: reported,
            },
            if price_from_usage_truthy(fixed_prices) {
                price
            } else {
                UsagePrice {
                    usage: Usage::default(),
                    total_price: round_pollen_ledger_amount(reported * price_multiplier),
                }
            },
        ),
        None => (cost, price),
    };
    let price_definition = match fixed_prices {
        Some(PriceFromUsage::Rates(fixed)) => fixed.clone(),
        _ => derive_price(&effective_cost, price_multiplier),
    };
    UsageBilling {
        cost,
        price,
        adjustments,
        price_definition,
        cost_variant,
        cost_variant_status: selection.status,
        served_price: 0.0,
    }
}

pub fn round_pollen_ledger_amount(amount: f64) -> f64 {
    assert!(amount.is_finite(), "Credit ledger amount must be finite");
    let factor = 100_000_000.0;
    let rounded = ((amount * factor) + 0.5).floor() / factor;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

pub fn calculate_usage_billing(input: UsageBillingInput<'_>) -> UsageBilling {
    calculate_usage_billing_inner(input, None)
}

pub fn calculate_usage_billing_with_adapter(
    input: UsageBillingInput<'_>,
    adapter: &dyn CallbackAdapter,
) -> UsageBilling {
    calculate_usage_billing_inner(input, Some(adapter))
}

fn calculate_usage_billing_inner(
    input: UsageBillingInput<'_>,
    adapter: Option<&dyn CallbackAdapter>,
) -> UsageBilling {
    let UsageBillingInput {
        model,
        usage,
        served_by,
        quoted_by,
        output,
        input: pricing_input,
    } = input;
    let mut served = rate_against(model, usage, served_by, output, pricing_input, adapter);
    if let Some(Field::Value(provider_billing)) = pricing_input.map(|input| &input.provider_billing)
    {
        let total_cost = provider_billing.units * provider_billing.unit_cost;
        served.cost = UsageCost {
            usage: Usage::default(),
            total_cost,
        };
        served.price = UsagePrice {
            usage: Usage::default(),
            total_price: round_pollen_ledger_amount(
                total_cost * get_price_multiplier(served_by, served.cost_variant.as_deref()),
            ),
        };
    }
    let quoted_by = quoted_by.unwrap_or(served_by);
    if std::ptr::eq(quoted_by, served_by) {
        served.served_price = served.price.total_price;
        return served;
    }
    let quoted = rate_against(model, usage, quoted_by, output, pricing_input, adapter);
    let status = if served.cost_variant_status == CostVariantSelectionStatus::SelectorError
        || quoted.cost_variant_status == CostVariantSelectionStatus::SelectorError
    {
        CostVariantSelectionStatus::SelectorError
    } else if served.cost_variant_status == CostVariantSelectionStatus::Unknown
        || quoted.cost_variant_status == CostVariantSelectionStatus::Unknown
    {
        CostVariantSelectionStatus::Unknown
    } else {
        quoted.cost_variant_status
    };
    UsageBilling {
        cost: served.cost,
        price: quoted.price,
        adjustments: served.adjustments,
        price_definition: quoted.price_definition,
        cost_variant: quoted.cost_variant,
        cost_variant_status: status,
        served_price: served.price.total_price,
    }
}

pub fn calculate_cost_for_model_definition(
    model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> UsageCost {
    calculate_usage_billing(UsageBillingInput {
        model,
        usage,
        served_by: definition,
        quoted_by: None,
        output,
        input,
    })
    .cost
}

pub fn calculate_price_for_model_definition(
    model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> UsagePrice {
    calculate_usage_billing(UsageBillingInput {
        model,
        usage,
        served_by: definition,
        quoted_by: None,
        output,
        input,
    })
    .price
}

pub fn calculate_cost(
    registry: &Registry,
    model: &str,
    usage: &Usage,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Result<UsageCost, RegistryError> {
    registry.calculate_cost(model, usage, output, input)
}

pub fn calculate_price(
    registry: &Registry,
    model: &str,
    usage: &Usage,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Result<UsagePrice, RegistryError> {
    registry.calculate_price(model, usage, output, input)
}

pub fn to_fixed_point(value: f64) -> String {
    let formatted = format!("{value:.12}");
    let trimmed = formatted.trim_end_matches('0');
    let trimmed = trimmed.strip_suffix('.').unwrap_or(trimmed);
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn definition() -> ModelDefinition {
        ModelDefinition {
            aliases: vec!["alias".to_string()],
            provider: "test".to_string(),
            publisher: "Test".to_string(),
            category: ModelCategory::Text,
            cost: CostDefinition {
                prompt_text_tokens: Field::Value(0.000001),
                completion_text_tokens: Field::Value(0.000002),
                ..Default::default()
            },
            price_multiplier: 2.0,
            title: "Test".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn registry_resolves_aliases_and_preserves_lookup_order() {
        let registry = Registry::new(vec![("canonical".to_string(), definition())]);
        assert_eq!(registry.resolve_model_name("alias").unwrap(), "canonical");
        assert_eq!(registry.get_models(), ["canonical"]);
        assert!(registry.resolve_model_name("missing").is_err());
    }

    #[test]
    fn billing_derives_rates_and_rounds_totals() {
        let definition = definition();
        let mut usage = Usage::default();
        usage.prompt_text_tokens = Field::Value(2.0);
        usage.completion_text_tokens = Field::Value(1.0);
        let cost = calculate_cost_for_model_definition("test", &usage, &definition, None, None);
        assert_eq!(cost.total_cost, 0.000004);
        let price = calculate_price_for_model_definition("test", &usage, &definition, None, None);
        assert_eq!(price.total_price, 0.000008);
        assert_eq!(price.usage.prompt_text_tokens, Field::Value(0.000004));
    }

    #[test]
    fn provider_billing_replaces_estimated_totals() {
        let definition = definition();
        let input = PricingInput {
            provider_billing: Field::Value(ProviderBilling {
                units: 3.0,
                unit_cost: 0.25,
            }),
            ..Default::default()
        };
        let mut usage = Usage::default();
        usage.prompt_text_tokens = Field::Value(100.0);
        let billing = calculate_usage_billing(UsageBillingInput {
            model: "test",
            usage: &usage,
            served_by: &definition,
            quoted_by: None,
            output: None,
            input: Some(&input),
        });
        assert_eq!(billing.cost.total_cost, 0.75);
        assert_eq!(billing.price.total_price, 1.5);
        assert_eq!(billing.served_price, 1.5);
    }

    #[test]
    fn fallback_pricing_and_duration_rules_are_pure() {
        let primary = PriceDefinition {
            prompt_text_tokens: Field::Value(2.0),
            ..Default::default()
        };
        let target = PriceDefinition {
            prompt_text_tokens: Field::Value(1.0),
            prompt_cached_tokens: Field::Value(1.0),
            ..Default::default()
        };
        assert!(is_fallback_pricing_allowed(&primary, &target));
        let definition = ModelDefinition {
            min_duration: Field::Value(1.0),
            max_duration: Field::Value(5.0),
            ..Default::default()
        };
        assert!(duration_error("model", &definition, 6.0).is_some());
        assert!(duration_error("model", &definition, 3.0).is_none());
    }

    #[test]
    fn null_rates_and_missing_rate_nan_follow_javascript_entries() {
        let mut null_rate = ModelDefinition::default();
        null_rate.cost.prompt_text_tokens = Field::Null;
        assert!(!is_free_model(&null_rate));

        let primary = PriceDefinition {
            prompt_text_tokens: Field::Value(-1.0),
            ..Default::default()
        };
        let target = PriceDefinition {
            prompt_text_tokens: Field::Null,
            ..Default::default()
        };
        assert!(!is_fallback_pricing_allowed(&primary, &target));

        let usage = Usage {
            prompt_text_tokens: Field::Value(f64::NAN),
            ..Default::default()
        };
        let cost = calculate_cost_for_model_definition(
            "test",
            &usage,
            &ModelDefinition::default(),
            None,
            None,
        );
        assert_eq!(cost.usage.prompt_text_tokens, Field::Value(0.0));
    }

    #[test]
    fn model_definition_retains_unknown_fields_and_nullable_rates() {
        let value = serde_json::json!({
            "aliases": [], "provider": "p", "publisher": "P", "category": "text",
            "cost": {"promptTextTokens": null}, "priceMultiplier": 1,
            "addedDate": 0, "title": "T", "paidOnly": false, "futureField": 1
        });
        let definition: ModelDefinition = serde_json::from_value(value).unwrap();
        assert!(matches!(definition.cost.prompt_text_tokens, Field::Null));
        assert_eq!(definition.extra["futureField"], 1);
        assert!(definition.validate().is_err());
    }
}
