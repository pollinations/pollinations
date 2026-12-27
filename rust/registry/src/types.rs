use indexmap::IndexMap;
use rust_decimal::Decimal;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::collections::BTreeMap;
use std::str::FromStr;

/// Serde support for decimal values in both JSON numbers and strings.
///
/// The TypeScript registry contains numeric literals while its public pricing
/// API uses strings. Accepting both avoids a lossy float round trip.
pub mod decimal_serde {
    use super::*;

    fn parse(value: &str) -> Result<Decimal, String> {
        Decimal::from_str(value)
            .or_else(|_| Decimal::from_scientific(value))
            .map_err(|error| error.to_string())
    }

    fn from_value(value: Value) -> Result<Decimal, String> {
        match value {
            Value::String(value) => parse(&value),
            Value::Number(value) => parse(&value.to_string()),
            _ => Err("expected a decimal number or string".to_string()),
        }
    }

    pub fn serialize<S>(value: &Decimal, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Decimal, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        from_value(value).map_err(serde::de::Error::custom)
    }

    pub mod option {
        use super::*;

        pub fn serialize<S>(value: &Option<Decimal>, serializer: S) -> Result<S::Ok, S::Error>
        where
            S: Serializer,
        {
            match value {
                Some(value) => serializer.serialize_some(&value.to_string()),
                None => serializer.serialize_none(),
            }
        }

        pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Decimal>, D::Error>
        where
            D: Deserializer<'de>,
        {
            let value = Option::<Value>::deserialize(deserializer)?;
            match value {
                None | Some(Value::Null) => Ok(None),
                Some(value) => from_value(value)
                    .map(Some)
                    .map_err(serde::de::Error::custom),
            }
        }
    }

    pub mod map {
        use super::*;

        pub fn serialize<S>(
            value: &BTreeMap<String, Decimal>,
            serializer: S,
        ) -> Result<S::Ok, S::Error>
        where
            S: Serializer,
        {
            let strings: BTreeMap<String, String> = value
                .iter()
                .map(|(key, value)| (key.clone(), value.to_string()))
                .collect();
            strings.serialize(serializer)
        }

        pub fn deserialize<'de, D>(deserializer: D) -> Result<BTreeMap<String, Decimal>, D::Error>
        where
            D: Deserializer<'de>,
        {
            let values = BTreeMap::<String, Value>::deserialize(deserializer)?;
            values
                .into_iter()
                .map(|(key, value)| {
                    from_value(value)
                        .map(|value| (key, value))
                        .map_err(serde::de::Error::custom)
                })
                .collect()
        }
    }

    pub mod map_option {
        use super::*;

        pub fn serialize<S>(
            value: &Option<BTreeMap<String, Decimal>>,
            serializer: S,
        ) -> Result<S::Ok, S::Error>
        where
            S: Serializer,
        {
            match value {
                Some(values) => {
                    let strings: BTreeMap<String, String> = values
                        .iter()
                        .map(|(key, value)| (key.clone(), value.to_string()))
                        .collect();
                    serializer.serialize_some(&strings)
                }
                None => serializer.serialize_none(),
            }
        }

        pub fn deserialize<'de, D>(
            deserializer: D,
        ) -> Result<Option<BTreeMap<String, Decimal>>, D::Error>
        where
            D: Deserializer<'de>,
        {
            let values = Option::<BTreeMap<String, Value>>::deserialize(deserializer)?;
            values
                .map(|values| {
                    values
                        .into_iter()
                        .map(|(key, value)| {
                            from_value(value)
                                .map(|value| (key, value))
                                .map_err(serde::de::Error::custom)
                        })
                        .collect()
                })
                .transpose()
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    #[default]
    Text,
    Image,
    Audio,
    Video,
    #[serde(rename = "3d")]
    Model3d,
    Embedding,
    Realtime,
    Decision,
    Safety,
}

pub const MODEL_CATEGORIES: [Category; 9] = [
    Category::Text,
    Category::Image,
    Category::Audio,
    Category::Video,
    Category::Model3d,
    Category::Embedding,
    Category::Realtime,
    Category::Decision,
    Category::Safety,
];

impl Category {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Image => "image",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Model3d => "3d",
            Self::Embedding => "embedding",
            Self::Realtime => "realtime",
            Self::Decision => "decision",
            Self::Safety => "safety",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelInputModality {
    Text,
    Image,
    Audio,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelOutputModality {
    Text,
    Image,
    Audio,
    Video,
    Embedding,
    #[serde(rename = "3d")]
    Model3d,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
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

pub const USAGE_TYPES: [UsageType; 15] = [
    UsageType::PromptTextTokens,
    UsageType::PromptCachedTokens,
    UsageType::PromptCacheWriteTokens,
    UsageType::PromptAudioTokens,
    UsageType::PromptAudioSeconds,
    UsageType::PromptImageTokens,
    UsageType::PromptVideoTokens,
    UsageType::PromptVideoSeconds,
    UsageType::CompletionTextTokens,
    UsageType::CompletionReasoningTokens,
    UsageType::CompletionAudioTokens,
    UsageType::CompletionAudioSeconds,
    UsageType::CompletionImageTokens,
    UsageType::CompletionVideoSeconds,
    UsageType::CompletionVideoTokens,
];

impl UsageType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PromptTextTokens => "promptTextTokens",
            Self::PromptCachedTokens => "promptCachedTokens",
            Self::PromptCacheWriteTokens => "promptCacheWriteTokens",
            Self::PromptAudioTokens => "promptAudioTokens",
            Self::PromptAudioSeconds => "promptAudioSeconds",
            Self::PromptImageTokens => "promptImageTokens",
            Self::PromptVideoTokens => "promptVideoTokens",
            Self::PromptVideoSeconds => "promptVideoSeconds",
            Self::CompletionTextTokens => "completionTextTokens",
            Self::CompletionReasoningTokens => "completionReasoningTokens",
            Self::CompletionAudioTokens => "completionAudioTokens",
            Self::CompletionAudioSeconds => "completionAudioSeconds",
            Self::CompletionImageTokens => "completionImageTokens",
            Self::CompletionVideoSeconds => "completionVideoSeconds",
            Self::CompletionVideoTokens => "completionVideoTokens",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        USAGE_TYPES.into_iter().find(|kind| kind.as_str() == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PriceUnit {
    Megapixel,
    Token,
    Byte,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AspectRatio {
    #[serde(rename = "16:9")]
    Ratio16x9,
    #[serde(rename = "4:3")]
    Ratio4x3,
    #[serde(rename = "1:1")]
    Ratio1x1,
    #[serde(rename = "3:4")]
    Ratio3x4,
    #[serde(rename = "9:16")]
    Ratio9x16,
    #[serde(rename = "21:9")]
    Ratio21x9,
    #[serde(rename = "9:21")]
    Ratio9x21,
    #[serde(rename = "2:1")]
    Ratio2x1,
    #[serde(rename = "adaptive")]
    Adaptive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoCapability {
    StartFrame,
    EndFrame,
    Keyframes,
    ReferenceImages,
    ReferenceVideos,
    ReferenceAudios,
    AudioOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoTaskType {
    Auto,
    Reference,
    Edit,
    Extend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SafetyFeature {
    Privacy,
    Secrets,
    Sexual,
    Violence,
    Shield,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelCapability {
    ToolCalling,
    Reasoning,
    WebSearch,
    CodeExecution,
    PollinationsModels,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BalanceBucket {
    #[default]
    Tier,
    Pack,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CostVariantSelectionStatus {
    #[default]
    Base,
    Selected,
    Unknown,
    SelectorError,
}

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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormatMode {
    #[default]
    Default,
    Native,
    Selectable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameConflicts {
    All,
    Images,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptionOption {
    Language,
    Prompt,
}

macro_rules! rate_sheet {
    ($($field:ident => $kind:ident),+ $(,)?) => {
        #[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct RateSheet {
            $(
                #[serde(
                    default,
                    with = "decimal_serde::option",
                    skip_serializing_if = "Option::is_none"
                )]
                pub $field: Option<Decimal>,
            )+
        }

        impl RateSheet {
            pub fn from_pairs(
                pairs: impl IntoIterator<Item = (UsageType, Decimal)>,
            ) -> Self {
                let mut sheet = Self::default();
                for (kind, value) in pairs {
                    sheet.set(kind, Some(value));
                }
                sheet
            }

            pub fn get(&self, kind: UsageType) -> Option<Decimal> {
                match kind {
                    $(UsageType::$kind => self.$field.clone(),)+
                }
            }

            pub fn set(&mut self, kind: UsageType, value: Option<Decimal>) {
                match kind {
                    $(UsageType::$kind => self.$field = value,)+
                }
            }

            pub fn iter(
                &self,
            ) -> impl Iterator<Item = (UsageType, Decimal)> + '_ {
                [$(UsageType::$kind),+]
                    .into_iter()
                    .filter_map(|kind| self.get(kind).map(|value| (kind, value)))
            }
        }
    };
}

rate_sheet! {
    prompt_text_tokens => PromptTextTokens,
    prompt_cached_tokens => PromptCachedTokens,
    prompt_cache_write_tokens => PromptCacheWriteTokens,
    prompt_audio_tokens => PromptAudioTokens,
    prompt_audio_seconds => PromptAudioSeconds,
    prompt_image_tokens => PromptImageTokens,
    prompt_video_tokens => PromptVideoTokens,
    prompt_video_seconds => PromptVideoSeconds,
    completion_text_tokens => CompletionTextTokens,
    completion_reasoning_tokens => CompletionReasoningTokens,
    completion_audio_tokens => CompletionAudioTokens,
    completion_audio_seconds => CompletionAudioSeconds,
    completion_image_tokens => CompletionImageTokens,
    completion_video_seconds => CompletionVideoSeconds,
    completion_video_tokens => CompletionVideoTokens,
}

pub type Usage = RateSheet;
pub type CostDefinition = RateSheet;
pub type PriceDefinition = RateSheet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsageCost {
    #[serde(flatten)]
    pub usage: Usage,
    #[serde(rename = "totalCost", with = "decimal_serde")]
    pub total_cost: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsagePrice {
    #[serde(flatten)]
    pub usage: Usage,
    #[serde(rename = "totalPrice", with = "decimal_serde")]
    pub total_price: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardrailInput {
    #[serde(with = "decimal_serde")]
    pub content_units: Decimal,
    #[serde(with = "decimal_serde")]
    pub cost: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBilling {
    #[serde(with = "decimal_serde")]
    pub units: Decimal,
    #[serde(with = "decimal_serde")]
    pub unit_cost: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingInput {
    #[serde(default)]
    pub resolution: Option<String>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub has_image: Option<bool>,
    #[serde(default)]
    pub has_reference_video: Option<bool>,
    #[serde(default)]
    pub has_references: Option<bool>,
    #[serde(default)]
    pub max_image_dimension: Option<u32>,
    #[serde(default, with = "decimal_serde::option")]
    pub megapixels: Option<Decimal>,
    #[serde(default)]
    pub search_context_size: Option<SearchContextSize>,
    #[serde(default)]
    pub has_diarization: Option<bool>,
    #[serde(default)]
    pub has_prompt: Option<bool>,
    #[serde(default)]
    pub stem_variation: Option<StemVariation>,
    #[serde(default)]
    pub has_explicit_cache_hit: Option<bool>,
    #[serde(default)]
    pub guardrail: Option<GuardrailInput>,
    #[serde(default)]
    pub provider_billing: Option<ProviderBilling>,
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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CostVariantMetadata {
    pub label: String,
    pub description: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameDefaults {
    pub frame_count: u32,
    pub frame_duration_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutputFormat {
    pub mode: OutputFormatMode,
    pub input_modalities: Vec<ModelInputModality>,
    #[serde(default)]
    pub frame_defaults: Option<FrameDefaults>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PriceUnitDefinition {
    pub unit: PriceUnit,
    #[serde(default, with = "decimal_serde::option")]
    pub quantity: Option<Decimal>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingOption {
    pub group: String,
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub default: Option<bool>,
    #[serde(default)]
    pub group_label: Option<String>,
    #[serde(default)]
    pub value_label: Option<String>,
    #[serde(default)]
    pub unit: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PricingDimension {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub unit: Option<String>,
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicPricingDefinition {
    pub label: String,
    #[serde(with = "decimal_serde")]
    pub quantity: Decimal,
    pub unit: String,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub option: Option<PricingOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingRateDefinition {
    pub id: String,
    pub description: String,
    pub kind: String,
    pub unit: String,
    #[serde(with = "decimal_serde")]
    pub unit_cost: Decimal,
    pub public_pricing: PublicPricingDefinition,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdjustmentCount {
    #[default]
    Zero,
    GuardrailContentUnits,
    ProviderBillingUnits,
    RealtimeCachedAudio,
    RealtimeCachedImage,
    WebSearch,
    Custom(DynamicCallback),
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
    ProviderBillingUnits,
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
    #[serde(default)]
    pub adjustments: Vec<BillingAdjustmentRule>,
    #[serde(default)]
    pub resolve_total_cost: Option<TotalCostResolution>,
    #[serde(default)]
    pub price_from_usage: Option<PriceFromUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingAdjustment {
    pub rule_id: String,
    pub kind: String,
    pub unit: String,
    #[serde(with = "decimal_serde")]
    pub units: Decimal,
    #[serde(with = "decimal_serde")]
    pub unit_cost: Decimal,
    #[serde(with = "decimal_serde")]
    pub cost: Decimal,
    #[serde(with = "decimal_serde")]
    pub price: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AudioInputConstraints {
    #[serde(default)]
    pub min_seconds: Option<f64>,
    #[serde(default)]
    pub max_seconds: Option<f64>,
    #[serde(default)]
    pub max_total_seconds: Option<f64>,
    #[serde(default)]
    pub requires_reference_visual: Option<bool>,
}

/// Pure registry data. Function-valued TypeScript fields are represented by
/// small enums so the same data remains serializable in Rust.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefinition {
    pub aliases: Vec<String>,
    pub provider: String,
    #[serde(default)]
    pub per_user_rpm: Option<u32>,
    #[serde(default)]
    pub fallbacks: Vec<String>,
    #[serde(default)]
    pub fallback_on_statuses: Vec<u16>,
    #[serde(default)]
    pub required_safety_features: Vec<SafetyFeature>,
    pub publisher: String,
    pub category: Category,
    pub cost: CostDefinition,
    #[serde(default)]
    pub bill_media_input_as_text: Option<bool>,
    #[serde(default)]
    pub cost_variants: IndexMap<String, CostDefinition>,
    #[serde(default)]
    pub cost_variant_metadata: BTreeMap<String, CostVariantMetadata>,
    #[serde(default)]
    pub default_cost_variant_label: Option<String>,
    #[serde(default)]
    pub pricing_dimensions: Vec<PricingDimension>,
    #[serde(default)]
    pub select_cost_variant: Option<CostVariantSelector>,
    #[serde(with = "decimal_serde")]
    pub price_multiplier: Decimal,
    #[serde(default, with = "decimal_serde::map")]
    pub price_multiplier_variants: BTreeMap<String, Decimal>,
    #[serde(default)]
    pub billing: Option<BillingRules>,
    pub added_date: i64,
    pub title: String,
    #[serde(default)]
    pub brand_url: Option<String>,
    #[serde(default)]
    pub brand_icon_url: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_modalities: Option<Vec<ModelInputModality>>,
    #[serde(default)]
    pub output_formats: Option<BTreeMap<String, OutputFormat>>,
    #[serde(default)]
    pub output_modalities: Option<Vec<ModelOutputModality>>,
    #[serde(default)]
    pub tools: Option<bool>,
    #[serde(default)]
    pub supported_parameters: Option<Vec<String>>,
    #[serde(default)]
    pub reasoning: Option<bool>,
    #[serde(default)]
    pub search: Option<bool>,
    #[serde(default)]
    pub primary_supports_search: Option<bool>,
    #[serde(default)]
    pub code_execution: Option<bool>,
    #[serde(default)]
    pub context_length: Option<u32>,
    #[serde(default)]
    pub voices: Option<Vec<String>>,
    #[serde(default)]
    pub is_specialized: Option<bool>,
    pub paid_only: bool,
    #[serde(default)]
    pub alpha: Option<bool>,
    #[serde(default)]
    pub flat_rate: Option<bool>,
    #[serde(default)]
    pub price_units: Option<BTreeMap<UsageType, PriceUnitDefinition>>,
    #[serde(default)]
    pub hidden: Option<bool>,
    #[serde(default)]
    pub fallback_only: Option<bool>,
    #[serde(default)]
    pub owner_user_id: Option<String>,
    #[serde(default)]
    pub cache_version: Option<String>,
    #[serde(default)]
    pub supported_endpoints: Option<Vec<String>>,
    #[serde(default)]
    pub resolutions: Option<Vec<String>>,
    #[serde(default)]
    pub aspect_ratios: Option<Vec<AspectRatio>>,
    #[serde(default)]
    pub selectable_aspect_ratios: Option<Vec<AspectRatio>>,
    #[serde(default)]
    pub sizes: Option<Vec<String>>,
    #[serde(default)]
    pub video_capabilities: Option<Vec<VideoCapability>>,
    #[serde(default)]
    pub video_tasks: Option<Vec<VideoTaskType>>,
    #[serde(default)]
    pub min_duration: Option<f64>,
    #[serde(default)]
    pub max_duration: Option<f64>,
    #[serde(default)]
    pub default_duration: Option<f64>,
    #[serde(default)]
    pub min_billed_seconds: Option<f64>,
    #[serde(default)]
    pub billed_seconds_follow_reference: Option<bool>,
    #[serde(default)]
    pub max_picked_seconds: Option<f64>,
    #[serde(default)]
    pub max_reference_video_seconds: Option<f64>,
    #[serde(default)]
    pub allowed_durations: Option<Vec<f64>>,
    #[serde(default)]
    pub duration_step: Option<f64>,
    #[serde(default)]
    pub max_reference_images: Option<u32>,
    #[serde(default)]
    pub frame_conflicts: Option<FrameConflicts>,
    #[serde(default)]
    pub max_reference_videos: Option<u32>,
    #[serde(default)]
    pub max_reference_audios: Option<u32>,
    #[serde(default)]
    pub audio_input_constraints: Option<AudioInputConstraints>,
    #[serde(default)]
    pub transcription_options: Option<Vec<TranscriptionOption>>,
    #[serde(default)]
    pub supports_transparency: Option<bool>,
    #[serde(default)]
    pub max_completion_tokens: Option<u32>,
    #[serde(default)]
    pub supports_structured_output: Option<bool>,
    #[serde(default)]
    pub supports_json_mode: Option<bool>,
    #[serde(default)]
    pub supports_logprobs: Option<bool>,
    #[serde(default)]
    pub supports_multiple_choices: Option<bool>,
    #[serde(default)]
    pub supports_chat_verbosity: Option<bool>,
    #[serde(default)]
    pub supports_explicit_prompt_cache: Option<bool>,
    #[serde(default)]
    pub supports_streaming: Option<bool>,
    #[serde(skip)]
    pub groups: Vec<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserBalance {
    #[serde(with = "decimal_serde")]
    pub tier_balance: Decimal,
    #[serde(with = "decimal_serde")]
    pub pack_balance: Decimal,
    #[serde(default)]
    pub quest_pollen_restricted: Option<bool>,
}

impl UserBalance {
    pub fn quest_restricted(&self) -> bool {
        self.quest_pollen_restricted.unwrap_or(false)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceCheckResult {
    pub selected_meter_id: String,
    pub selected_meter_slug: String,
    #[serde(with = "decimal_serde::map")]
    pub balances: BTreeMap<String, Decimal>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Currency {
    #[serde(rename = "pollen")]
    Pollen,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicPriceInfo {
    pub name: String,
    pub kind: String,
    pub price: String,
    pub currency: Currency,
    #[serde(flatten)]
    pub public_pricing: PublicPricingDefinition,
}
