use crate::billing::free_model_rpm;
use crate::public_pricing::public_price_info;
use crate::registry::{
    get_price_definition_for_model, shares_free_model_limits, to_fixed_point, Registry,
    RegistryError,
};
use crate::types::*;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub success_rate: Option<f64>,
    pub requests: u64,
    pub listed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingChange {
    pub effective_at: String,
    pub paid_only: bool,
    pub pricing: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PricingVariantInfo {
    pub name: String,
    pub label: String,
    pub description: String,
    pub pricing: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default)]
pub struct ModelInfoOptions {
    pub community: bool,
    pub agent: bool,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct ModelInfo {
    pub name: String,
    pub aliases: Vec<String>,
    pub category: Category,
    pub publisher: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand_icon_url: Option<String>,
    pub community: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub per_user_rpm: Option<u32>,
    pub pricing: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_variants: Option<Vec<PricingVariantInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_default_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_dimensions: Option<Vec<PricingDimension>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_adjustments: Option<Vec<PublicPriceInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolutions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratios: Option<Vec<AspectRatio>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sizes: Option<Vec<String>>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<ModelInputModality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_formats: Option<BTreeMap<String, OutputFormat>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_modalities: Option<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_safety: Option<Vec<SafetyFeature>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_endpoints: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_capabilities: Option<Vec<VideoCapability>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_tasks: Option<Vec<VideoTaskType>>,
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
    pub max_reference_images: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_conflicts: Option<FrameConflicts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_videos: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_reference_audios: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_input_constraints: Option<AudioInputConstraints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcription_options: Option<Vec<TranscriptionOption>>,
    pub capabilities: Vec<ModelCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_parameters: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_structured_output: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_completion_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_specialized: Option<bool>,
    pub paid_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_change: Option<PendingChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flat_rate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_units: Option<BTreeMap<UsageType, PriceUnitDefinition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_date: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<ModelHealth>,
}

fn nonempty<T>(values: Vec<T>) -> Option<Vec<T>> {
    (!values.is_empty()).then_some(values)
}

fn capabilities(service: &ModelDefinition) -> Vec<ModelCapability> {
    let mut capabilities = Vec::new();
    if service.tools == Some(true) {
        capabilities.push(ModelCapability::ToolCalling);
    }
    if service.reasoning == Some(true) {
        capabilities.push(ModelCapability::Reasoning);
    }
    if service.search == Some(true) {
        capabilities.push(ModelCapability::WebSearch);
    }
    if service.code_execution == Some(true) {
        capabilities.push(ModelCapability::CodeExecution);
    }
    capabilities
}

pub fn pricing_info_from_definition(
    price_definition: &PriceDefinition,
) -> BTreeMap<String, String> {
    let mut pricing = BTreeMap::from([("currency".to_string(), "pollen".to_string())]);
    let has_input_rate =
        price_definition.prompt_text_tokens.unwrap_or(Decimal::ZERO) > Decimal::ZERO;
    for (kind, value) in price_definition.iter() {
        let input_default = matches!(
            kind,
            UsageType::PromptCachedTokens
                | UsageType::PromptCacheWriteTokens
                | UsageType::PromptImageTokens
        );
        if value > Decimal::ZERO || (value.is_zero() && has_input_rate && input_default) {
            pricing.insert(kind.as_str().to_string(), to_fixed_point(value));
        }
    }
    pricing
}

pub fn model_info_from_definition(
    name: &str,
    service: &ModelDefinition,
    options: ModelInfoOptions,
) -> ModelInfo {
    let pricing_variants =
        if !service.cost_variants.is_empty() && !service.cost_variant_metadata.is_empty() {
            Some(
                service
                    .cost_variants
                    .keys()
                    .map(|variant| {
                        let metadata = service.cost_variant_metadata.get(variant);
                        PricingVariantInfo {
                            name: variant.clone(),
                            label: metadata
                                .map(|metadata| metadata.label.clone())
                                .unwrap_or_else(|| variant.clone()),
                            description: metadata
                                .map(|metadata| metadata.description.clone())
                                .unwrap_or_else(|| variant.clone()),
                            pricing: pricing_info_from_definition(&get_price_definition_for_model(
                                service,
                                Some(variant),
                            )),
                        }
                    })
                    .collect(),
            )
        } else {
            None
        };
    let pricing_adjustments = service.billing.as_ref().and_then(|billing| {
        nonempty(billing.adjustments.clone()).map(|adjustments| {
            adjustments
                .iter()
                .map(|rule| public_price_info(&rule.rate, service.price_multiplier))
                .collect()
        })
    });
    let flat_rate = service.flat_rate.or_else(|| {
        (service.category == Category::Image).then(|| service.cost.prompt_text_tokens.is_none())
    });
    ModelInfo {
        name: name.to_string(),
        aliases: service.aliases.clone(),
        category: service.category,
        publisher: service.publisher.clone(),
        brand_url: service.brand_url.clone(),
        brand_icon_url: service.brand_icon_url.clone(),
        community: options.community,
        agent: options.agent.then_some(true),
        verified: options.verified.then_some(true),
        base_model: None,
        mcp_servers: None,
        per_user_rpm: if shares_free_model_limits(service, options.agent) {
            Some(free_model_rpm(service.per_user_rpm))
        } else {
            service.per_user_rpm
        },
        pricing: pricing_info_from_definition(&get_price_definition_for_model(service, None)),
        pricing_variants,
        pricing_default_label: service.default_cost_variant_label.clone(),
        pricing_dimensions: nonempty(service.pricing_dimensions.clone()),
        pricing_adjustments,
        resolutions: service.resolutions.clone(),
        aspect_ratios: service
            .aspect_ratios
            .clone()
            .or_else(|| service.selectable_aspect_ratios.clone()),
        sizes: service.sizes.clone(),
        title: service.title.clone(),
        description: service.description.clone(),
        input_modalities: service.input_modalities.clone(),
        output_formats: service.output_formats.clone(),
        output_modalities: service.output_modalities.clone(),
        required_safety: nonempty(service.required_safety_features.clone()),
        supported_endpoints: service.supported_endpoints.clone(),
        video_capabilities: service.video_capabilities.clone(),
        video_tasks: service.video_tasks.clone(),
        min_duration: service.min_duration,
        max_duration: service.max_duration,
        default_duration: service.default_duration,
        allowed_durations: service.allowed_durations.clone(),
        duration_step: service.duration_step,
        max_reference_images: service.max_reference_images,
        frame_conflicts: service.frame_conflicts,
        max_reference_videos: service.max_reference_videos,
        max_reference_audios: service.max_reference_audios,
        audio_input_constraints: service.audio_input_constraints.clone(),
        transcription_options: service.transcription_options.clone(),
        capabilities: capabilities(service),
        supported_parameters: service.supported_parameters.clone(),
        tools: service.tools,
        supports_structured_output: service.supports_structured_output,
        max_completion_tokens: service.max_completion_tokens,
        reasoning: service.reasoning,
        supports_streaming: service.supports_streaming,
        context_length: service.context_length,
        voices: service.voices.clone(),
        is_specialized: service.is_specialized,
        paid_only: service.paid_only,
        pending_change: None,
        alpha: service.alpha,
        flat_rate,
        pricing_units: service.price_units.clone(),
        added_date: Some(service.added_date),
        health: None,
    }
}

pub fn get_model_info(registry: &Registry, name: &str) -> Result<ModelInfo, RegistryError> {
    let service = registry.get_registry_model_definition(name)?;
    Ok(model_info_from_definition(
        name,
        service,
        ModelInfoOptions::default(),
    ))
}

fn infos(registry: &Registry, names: Vec<String>) -> Vec<ModelInfo> {
    names
        .iter()
        .filter_map(|name| get_model_info(registry, name).ok())
        .collect()
}

pub fn get_text_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_text_models())
}

pub fn get_image_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_image_models())
}

pub fn get_audio_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_audio_models())
}

pub fn get_embedding_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_embedding_models())
}

pub fn get_realtime_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_realtime_models())
}

pub fn get_model3d_models_info(registry: &Registry) -> Vec<ModelInfo> {
    infos(registry, registry.get_visible_model3d_models())
}
