use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::safety::SafetyFeature;
use crate::{require, Field, ValidationResult};

pub mod fallback;
pub mod listing;
pub mod model;
pub mod pending;

pub use crate::domain::{CommunityEndpointType, ModelInputModality, ModelOutputModality};
pub use fallback::*;
pub use listing::*;
pub use model::*;
pub use pending::*;

pub const MAX_COMMUNITY_CONTEXT_LENGTH: u64 = 10_000_000;
pub const COMMUNITY_ENDPOINT_CAPABILITIES: [CommunityEndpointCapability; 2] = [
    CommunityEndpointCapability::ToolCalling,
    CommunityEndpointCapability::Reasoning,
];
pub const ENDPOINT_AGENT_CAPABILITIES: [EndpointAgentCapability; 5] = [
    EndpointAgentCapability::ToolCalling,
    EndpointAgentCapability::Reasoning,
    EndpointAgentCapability::WebSearch,
    EndpointAgentCapability::CodeExecution,
    EndpointAgentCapability::PollinationsModels,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunityEndpointModality {
    Text,
    Image,
    Video,
    Transcription,
    Speech,
    Embedding,
}

impl Default for CommunityEndpointModality {
    fn default() -> Self {
        Self::Text
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunityEndpointApi {
    ChatCompletions,
    Responses,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommunityEndpointImagePricing {
    Request,
    Tokens,
}

impl Default for CommunityEndpointImagePricing {
    fn default() -> Self {
        Self::Request
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunityEndpointCapability {
    ToolCalling,
    Reasoning,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndpointAgentCapability {
    ToolCalling,
    Reasoning,
    WebSearch,
    CodeExecution,
    PollinationsModels,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommunityEndpointVisibility {
    Private,
    Unlisted,
    Public,
}

impl Default for CommunityEndpointVisibility {
    fn default() -> Self {
        Self::Private
    }
}

pub type ListingType = CommunityEndpointType;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommunityEndpointAdvertised {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub capabilities: Field<Vec<CommunityEndpointCapability>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub context_length: Field<u64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub streaming: Field<bool>,
}

impl CommunityEndpointAdvertised {
    pub fn validate(&self) -> ValidationResult {
        require(
            !matches!(&self.capabilities, Field::Null),
            "capabilities must not be null",
        )?;
        if let Field::Value(capabilities) = &self.capabilities {
            require(
                capabilities.len() <= COMMUNITY_ENDPOINT_CAPABILITIES.len(),
                "too many community endpoint capabilities",
            )?;
        }
        require(
            !matches!(&self.context_length, Field::Null),
            "contextLength must not be null",
        )?;
        if let Field::Value(context_length) = self.context_length {
            require(
                context_length > 0 && context_length <= MAX_COMMUNITY_CONTEXT_LENGTH,
                "contextLength is out of range",
            )?;
        }
        match &self.streaming {
            Field::Undefined | Field::Value(false) => Ok(()),
            Field::Null | Field::Value(true) => Err(crate::ValidationError::new(
                "streaming must be false when present",
            )),
        }
    }
}

pub fn normalize_community_endpoint_advertised(
    value: Option<&CommunityEndpointAdvertised>,
    modality: CommunityEndpointModality,
) -> CommunityEndpointAdvertised {
    let mut result = CommunityEndpointAdvertised::default();
    let (Some(value), CommunityEndpointModality::Text) = (value, modality) else {
        return result;
    };
    if let Field::Value(capabilities) = &value.capabilities {
        if !capabilities.is_empty() {
            let filtered: Vec<_> = COMMUNITY_ENDPOINT_CAPABILITIES
                .iter()
                .copied()
                .filter(|capability| capabilities.contains(capability))
                .collect();
            if !filtered.is_empty() {
                result.capabilities = Field::Value(filtered);
            }
        }
    }
    if let Field::Value(context_length) = value.context_length {
        if context_length != 0 {
            result.context_length = Field::Value(context_length);
        }
    }
    if matches!(&value.streaming, Field::Value(false)) {
        result.streaming = Field::Value(false);
    }
    result
}

pub fn normalize_community_endpoint_modality(value: Option<&str>) -> CommunityEndpointModality {
    match value {
        Some("transcription") => CommunityEndpointModality::Transcription,
        Some("speech") => CommunityEndpointModality::Speech,
        Some("video") => CommunityEndpointModality::Video,
        Some("image") => CommunityEndpointModality::Image,
        Some("embedding") => CommunityEndpointModality::Embedding,
        _ => CommunityEndpointModality::Text,
    }
}

pub fn normalize_community_endpoint_image_pricing(
    value: Option<&str>,
) -> CommunityEndpointImagePricing {
    if value == Some("tokens") {
        CommunityEndpointImagePricing::Tokens
    } else {
        CommunityEndpointImagePricing::Request
    }
}

const ALL_INPUT_MODALITIES: [ModelInputModality; 4] = [
    ModelInputModality::Text,
    ModelInputModality::Image,
    ModelInputModality::Audio,
    ModelInputModality::Video,
];
const IMAGE_INPUT_MODALITIES: [ModelInputModality; 2] =
    [ModelInputModality::Text, ModelInputModality::Image];
const AUDIO_INPUT_MODALITIES: [ModelInputModality; 1] = [ModelInputModality::Audio];
const TEXT_INPUT_MODALITIES: [ModelInputModality; 1] = [ModelInputModality::Text];

pub fn normalize_community_endpoint_input_modalities(
    value: Option<&[ModelInputModality]>,
    endpoint_modality: CommunityEndpointModality,
) -> Vec<ModelInputModality> {
    let permitted: &[ModelInputModality] = match endpoint_modality {
        CommunityEndpointModality::Text | CommunityEndpointModality::Video => &ALL_INPUT_MODALITIES,
        CommunityEndpointModality::Image => &IMAGE_INPUT_MODALITIES,
        CommunityEndpointModality::Transcription => &AUDIO_INPUT_MODALITIES,
        CommunityEndpointModality::Speech | CommunityEndpointModality::Embedding => {
            &TEXT_INPUT_MODALITIES
        }
    };
    let declared = value.unwrap_or(&[]);
    let normalized: Vec<_> = permitted
        .iter()
        .copied()
        .filter(|modality| declared.contains(modality))
        .collect();
    if normalized.is_empty() {
        vec![permitted[0]]
    } else {
        normalized
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommunityEndpointPriceKey {
    PromptTextPrice,
    PromptCachedPrice,
    PromptCacheWritePrice,
    PromptAudioPrice,
    PromptImagePrice,
    CompletionTextPrice,
    CompletionReasoningPrice,
    CompletionAudioPrice,
    CompletionImagePrice,
    CompletionVideoPrice,
}

impl CommunityEndpointPriceKey {
    pub const ALL: [Self; 10] = [
        Self::PromptTextPrice,
        Self::PromptCachedPrice,
        Self::PromptCacheWritePrice,
        Self::PromptAudioPrice,
        Self::PromptImagePrice,
        Self::CompletionTextPrice,
        Self::CompletionReasoningPrice,
        Self::CompletionAudioPrice,
        Self::CompletionImagePrice,
        Self::CompletionVideoPrice,
    ];
}

/// Complete community price record. The runtime object flattens these fields
/// into its top-level JSON object, just like the TypeScript intersection.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityEndpointPrices {
    pub prompt_text_price: f64,
    pub prompt_cached_price: f64,
    pub prompt_cache_write_price: f64,
    pub prompt_audio_price: f64,
    pub prompt_image_price: f64,
    pub completion_text_price: f64,
    pub completion_reasoning_price: f64,
    pub completion_audio_price: f64,
    pub completion_image_price: f64,
    pub completion_video_price: f64,
}

impl CommunityEndpointPrices {
    pub fn get(&self, key: CommunityEndpointPriceKey) -> f64 {
        match key {
            CommunityEndpointPriceKey::PromptTextPrice => self.prompt_text_price,
            CommunityEndpointPriceKey::PromptCachedPrice => self.prompt_cached_price,
            CommunityEndpointPriceKey::PromptCacheWritePrice => self.prompt_cache_write_price,
            CommunityEndpointPriceKey::PromptAudioPrice => self.prompt_audio_price,
            CommunityEndpointPriceKey::PromptImagePrice => self.prompt_image_price,
            CommunityEndpointPriceKey::CompletionTextPrice => self.completion_text_price,
            CommunityEndpointPriceKey::CompletionReasoningPrice => self.completion_reasoning_price,
            CommunityEndpointPriceKey::CompletionAudioPrice => self.completion_audio_price,
            CommunityEndpointPriceKey::CompletionImagePrice => self.completion_image_price,
            CommunityEndpointPriceKey::CompletionVideoPrice => self.completion_video_price,
        }
    }

    pub fn set(&mut self, key: CommunityEndpointPriceKey, value: f64) {
        match key {
            CommunityEndpointPriceKey::PromptTextPrice => self.prompt_text_price = value,
            CommunityEndpointPriceKey::PromptCachedPrice => self.prompt_cached_price = value,
            CommunityEndpointPriceKey::PromptCacheWritePrice => {
                self.prompt_cache_write_price = value
            }
            CommunityEndpointPriceKey::PromptAudioPrice => self.prompt_audio_price = value,
            CommunityEndpointPriceKey::PromptImagePrice => self.prompt_image_price = value,
            CommunityEndpointPriceKey::CompletionTextPrice => self.completion_text_price = value,
            CommunityEndpointPriceKey::CompletionReasoningPrice => {
                self.completion_reasoning_price = value
            }
            CommunityEndpointPriceKey::CompletionAudioPrice => self.completion_audio_price = value,
            CommunityEndpointPriceKey::CompletionImagePrice => self.completion_image_price = value,
            CommunityEndpointPriceKey::CompletionVideoPrice => self.completion_video_price = value,
        }
    }

    pub fn validate(&self) -> ValidationResult {
        for key in CommunityEndpointPriceKey::ALL {
            let value = self.get(key);
            require(
                value.is_finite() && value >= 0.0,
                format!("{key:?} must be finite and nonnegative"),
            )?;
        }
        Ok(())
    }
}

pub fn community_endpoint_prices(
    source: &BTreeMap<CommunityEndpointPriceKey, f64>,
) -> CommunityEndpointPrices {
    let mut result = CommunityEndpointPrices::default();
    for key in CommunityEndpointPriceKey::ALL {
        if let Some(value) = source.get(&key) {
            result.set(key, *value);
        }
    }
    result
}

pub fn is_free_community_endpoint(prices: &CommunityEndpointPrices) -> bool {
    CommunityEndpointPriceKey::ALL
        .iter()
        .all(|key| prices.get(*key) == 0.0)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityEndpointRuntimeBase {
    pub id: String,
    pub owner_user_id: String,
    pub model_id: String,
    pub name: String,
    pub title: String,
    pub description: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_name: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_url: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_icon_url: Field<String>,
    pub modality: CommunityEndpointModality,
    pub image_pricing: CommunityEndpointImagePricing,
    pub input_modalities: Field<Vec<ModelInputModality>>,
    pub base_url: String,
    pub api: Field<CommunityEndpointApi>,
    pub upstream_model: String,
    pub visibility: CommunityEndpointVisibility,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub required_safety_features: Field<Vec<SafetyFeature>>,
    pub paid_only: bool,
    pub per_user_rpm: Field<f64>,
    pub fallbacks: Vec<String>,
    #[serde(flatten)]
    pub prices: CommunityEndpointPrices,
}

impl CommunityEndpointRuntimeBase {
    pub fn validate(&self) -> ValidationResult {
        require(
            self.fallbacks.iter().all(|fallback| !fallback.is_empty()),
            "fallbacks must not contain empty model IDs",
        )?;
        require(
            !matches!(&self.required_safety_features, Field::Null),
            "requiredSafetyFeatures must not be null",
        )?;
        if let Field::Value(per_user_rpm) = self.per_user_rpm {
            require(per_user_rpm > 0.0, "perUserRpm must be positive")?;
        }
        self.prices.validate()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProxyRuntimeType {
    #[serde(rename = "proxy")]
    Proxy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PromptAgentRuntimeType {
    #[serde(rename = "prompt_agent")]
    PromptAgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CodeAgentRuntimeType {
    #[serde(rename = "code_agent")]
    CodeAgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EndpointAgentRuntimeType {
    #[serde(rename = "endpoint_agent")]
    EndpointAgent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProxyCommunityEndpointRuntime {
    #[serde(rename = "type")]
    pub r#type: ProxyRuntimeType,
    #[serde(flatten)]
    pub base: CommunityEndpointRuntimeBase,
    pub bearer_token_ciphertext: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub advertised: Field<CommunityEndpointAdvertised>,
}

impl ProxyCommunityEndpointRuntime {
    pub fn validate(&self) -> ValidationResult {
        self.base.validate()?;
        require(
            !self.bearer_token_ciphertext.is_empty(),
            "bearerTokenCiphertext must not be empty",
        )?;
        require(
            !matches!(&self.advertised, Field::Null),
            "advertised must not be null",
        )?;
        if let Field::Value(advertised) = &self.advertised {
            advertised.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PromptAgentCommunityEndpointRuntime {
    #[serde(rename = "type")]
    pub r#type: PromptAgentRuntimeType,
    #[serde(flatten)]
    pub base: CommunityEndpointRuntimeBase,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CodeAgentCommunityEndpointRuntime {
    #[serde(rename = "type")]
    pub r#type: CodeAgentRuntimeType,
    #[serde(flatten)]
    pub base: CommunityEndpointRuntimeBase,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EndpointAgentCommunityEndpointRuntime {
    #[serde(rename = "type")]
    pub r#type: EndpointAgentRuntimeType,
    #[serde(flatten)]
    pub base: CommunityEndpointRuntimeBase,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_modalities: Field<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub capabilities: Field<Vec<EndpointAgentCapability>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CommunityEndpointRuntime {
    Proxy(ProxyCommunityEndpointRuntime),
    PromptAgent(PromptAgentCommunityEndpointRuntime),
    CodeAgent(CodeAgentCommunityEndpointRuntime),
    EndpointAgent(EndpointAgentCommunityEndpointRuntime),
}

impl CommunityEndpointRuntime {
    pub fn base(&self) -> &CommunityEndpointRuntimeBase {
        match self {
            Self::Proxy(endpoint) => &endpoint.base,
            Self::PromptAgent(endpoint) => &endpoint.base,
            Self::CodeAgent(endpoint) => &endpoint.base,
            Self::EndpointAgent(endpoint) => &endpoint.base,
        }
    }

    pub fn endpoint_type(&self) -> CommunityEndpointType {
        match self {
            Self::Proxy(_) => CommunityEndpointType::Proxy,
            Self::PromptAgent(_) => CommunityEndpointType::PromptAgent,
            Self::CodeAgent(_) => CommunityEndpointType::CodeAgent,
            Self::EndpointAgent(_) => CommunityEndpointType::EndpointAgent,
        }
    }

    pub fn validate(&self) -> ValidationResult {
        match self {
            Self::Proxy(endpoint) => endpoint.validate(),
            _ => self.base().validate(),
        }
    }
}

pub fn uses_agent_run_token(endpoint: &CommunityEndpointRuntime) -> bool {
    !matches!(endpoint, CommunityEndpointRuntime::Proxy(_))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertised_normalization_is_text_only_and_ordered() {
        let advertised = CommunityEndpointAdvertised {
            capabilities: Field::Value(vec![
                CommunityEndpointCapability::Reasoning,
                CommunityEndpointCapability::ToolCalling,
            ]),
            context_length: Field::Value(1000),
            streaming: Field::Value(false),
        };
        let normalized = normalize_community_endpoint_advertised(
            Some(&advertised),
            CommunityEndpointModality::Text,
        );
        assert_eq!(
            normalized.capabilities,
            Field::Value(vec![
                CommunityEndpointCapability::ToolCalling,
                CommunityEndpointCapability::Reasoning,
            ])
        );
        assert!(normalize_community_endpoint_advertised(
            Some(&advertised),
            CommunityEndpointModality::Image
        )
        .capabilities
        .is_undefined());
    }

    #[test]
    fn input_modalities_fall_back_to_the_modality_default() {
        assert_eq!(
            normalize_community_endpoint_input_modalities(
                Some(&[ModelInputModality::Audio]),
                CommunityEndpointModality::Transcription,
            ),
            [ModelInputModality::Audio]
        );
        assert_eq!(
            normalize_community_endpoint_input_modalities(
                Some(&[ModelInputModality::Audio]),
                CommunityEndpointModality::Image,
            ),
            [ModelInputModality::Text]
        );
    }

    #[test]
    fn runtime_union_round_trips_and_identifies_agent_tokens() {
        let runtime = CommunityEndpointRuntime::Proxy(ProxyCommunityEndpointRuntime {
            r#type: ProxyRuntimeType::Proxy,
            base: CommunityEndpointRuntimeBase::default(),
            bearer_token_ciphertext: "dummy-ciphertext".into(),
            advertised: Field::Undefined,
        });
        assert!(!uses_agent_run_token(&runtime));
        let json = serde_json::to_value(&runtime).unwrap();
        assert_eq!(json["type"], "proxy");
        let decoded: CommunityEndpointRuntime = serde_json::from_value(json).unwrap();
        assert!(matches!(decoded, CommunityEndpointRuntime::Proxy(_)));
        assert_eq!(decoded.endpoint_type(), CommunityEndpointType::Proxy);
    }
}
