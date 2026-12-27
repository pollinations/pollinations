use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use super::{
    community_endpoint_price_fields_for_modality, community_endpoint_supported_endpoints,
    community_modality_spec, normalize_community_endpoint_advertised,
    normalize_community_endpoint_input_modalities, CommunityEndpointAdvertised,
    CommunityEndpointCapability, CommunityEndpointImagePricing, CommunityEndpointModality,
    CommunityEndpointPrices, EndpointAgentCapability,
};
use crate::auth::is_community_model_allowed_github_id;
use crate::domain::{ModelInputModality, ModelOutputModality};
use crate::registry::{ModelDefinition, PriceDefinition};
use crate::safety::SafetyFeature;
use crate::{Field, ValidationError};

pub const COMMUNITY_MODEL_PREFIX: &str = "community/";
pub const COMMUNITY_MODEL_REWARD_RATE: f64 = 0.75;
pub const COMMUNITY_ENDPOINT_TIMEOUT_MS: u64 = 300_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityProviderProfile {
    pub name: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityModelParts {
    pub owner_github_username: String,
    pub model_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityEndpointOwnerLike {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub github_id: Field<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityModelDefinitionInput {
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub added_date: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub per_user_rpm: Field<f64>,
    pub title: String,
    pub description: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_name: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_url: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub provider_icon_url: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub modality: Field<CommunityEndpointModality>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_pricing: Field<CommunityEndpointImagePricing>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_modalities: Field<Vec<ModelInputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_modalities: Field<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub required_safety_features: Field<Vec<SafetyFeature>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub fallbacks: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub advertised: Field<CommunityEndpointAdvertised>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub capabilities: Field<Vec<EndpointAgentCapability>>,
    pub paid_only: bool,
    #[serde(flatten)]
    pub prices: CommunityEndpointPrices,
}

impl Default for CommunityModelDefinitionInput {
    fn default() -> Self {
        Self {
            model_id: String::new(),
            added_date: Field::Undefined,
            per_user_rpm: Field::Undefined,
            title: String::new(),
            description: Field::Null,
            provider_name: Field::Undefined,
            provider_url: Field::Undefined,
            provider_icon_url: Field::Undefined,
            modality: Field::Undefined,
            image_pricing: Field::Undefined,
            input_modalities: Field::Undefined,
            output_modalities: Field::Undefined,
            required_safety_features: Field::Undefined,
            fallbacks: Field::Undefined,
            advertised: Field::Undefined,
            capabilities: Field::Undefined,
            paid_only: false,
            prices: CommunityEndpointPrices::default(),
        }
    }
}

pub fn community_model_id(owner_github_username: &str, model_name: &str) -> String {
    format!("{COMMUNITY_MODEL_PREFIX}{owner_github_username}/{model_name}")
}

pub fn legacy_community_model_id(owner_github_username: &str, model_name: &str) -> String {
    format!("{owner_github_username}/{model_name}")
}

pub fn parse_community_model_id(model: &str) -> Option<CommunityModelParts> {
    let value = model
        .strip_prefix(COMMUNITY_MODEL_PREFIX)
        .unwrap_or(model)
        .trim();
    let separator = value.find('/')?;
    if separator == 0 {
        return None;
    }
    let owner = value[..separator].trim();
    let model_name = value[separator + 1..].trim();
    if owner.is_empty() || model_name.is_empty() {
        return None;
    }
    Some(CommunityModelParts {
        owner_github_username: owner.to_string(),
        model_name: model_name.to_string(),
    })
}

pub fn normalize_community_endpoint_bearer_token(value: &str) -> Result<String, ValidationError> {
    let value = value.trim();
    let without_prefix = match value.get(..6) {
        Some(prefix) if prefix.eq_ignore_ascii_case("bearer") => {
            let remainder = value.get(6..).unwrap_or_default();
            if remainder.is_empty() || remainder.chars().next().is_some_and(char::is_whitespace) {
                remainder
            } else {
                value
            }
        }
        _ => value,
    };
    let token = without_prefix.trim();
    if token.is_empty() {
        Err(ValidationError::new("API bearer token is required"))
    } else {
        Ok(token.to_string())
    }
}

pub fn community_endpoint_error_detail(body: &Value) -> Option<String> {
    let Value::Object(record) = body else {
        return None;
    };
    if let Some(error) = record.get("error") {
        if let Value::Object(error) = error {
            if let Some(message) = error.get("message").and_then(Value::as_str) {
                return Some(message.to_string());
            }
        }
        if let Some(message) = error.as_str() {
            return Some(message.to_string());
        }
    }
    record
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub fn is_community_endpoint_owner_allowed(owner: Option<&CommunityEndpointOwnerLike>) -> bool {
    match owner.map(|owner| &owner.github_id) {
        Some(Field::Value(github_id)) => is_community_model_allowed_github_id(Some(*github_id)),
        _ => false,
    }
}

pub fn is_community_endpoint_owner_github_id_allowed(github_id: Option<u64>) -> bool {
    is_community_model_allowed_github_id(github_id)
}

pub fn normalize_community_provider_url(value: &str) -> Result<String, ValidationError> {
    let mut url =
        Url::parse(value.trim()).map_err(|error| ValidationError::new(error.to_string()))?;
    if url.scheme() != "https" {
        return Err(ValidationError::new("Provider URL must use https"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ValidationError::new(
            "Provider URL cannot include credentials",
        ));
    }
    url.set_fragment(None);
    Ok(url.to_string())
}

pub fn community_transcription_seconds(body: &Value) -> Option<f64> {
    let Value::Object(record) = body else {
        return None;
    };
    let usage = record.get("usage").and_then(Value::as_object);
    for value in [
        usage.and_then(|usage| usage.get("duration")),
        usage.and_then(|usage| usage.get("seconds")),
        record.get("duration"),
    ] {
        if let Some(seconds) = value.and_then(Value::as_f64) {
            if seconds.is_finite() && seconds > 0.0 {
                return Some(seconds);
            }
        }
    }
    None
}

pub fn community_price_definition(
    endpoint: &CommunityEndpointPrices,
    modality: CommunityEndpointModality,
    image_pricing: CommunityEndpointImagePricing,
) -> PriceDefinition {
    let mut pricing = PriceDefinition::default();
    for field in community_endpoint_price_fields_for_modality(modality, image_pricing) {
        let price = endpoint.get(field.key);
        if price.is_finite() && price >= 0.0 {
            *pricing.field_mut(field.usage_type) = Field::Value(price);
        }
    }
    pricing
}

fn trimmed_field(value: &Field<String>) -> Option<String> {
    match value {
        Field::Value(value) => Some(value.trim().to_string()),
        Field::Undefined | Field::Null => None,
    }
}

pub fn community_model_definition(endpoint: &CommunityModelDefinitionInput) -> ModelDefinition {
    let parsed = parse_community_model_id(&endpoint.model_id);
    let legacy_alias = parsed
        .as_ref()
        .map(|parts| legacy_community_model_id(&parts.owner_github_username, &parts.model_name));
    let aliases = legacy_alias
        .filter(|alias| alias != &endpoint.model_id)
        .into_iter()
        .collect();
    let modality = match endpoint.modality {
        Field::Value(modality) => modality,
        Field::Undefined | Field::Null => CommunityEndpointModality::Text,
    };
    let image_pricing = match endpoint.image_pricing {
        Field::Value(pricing) => pricing,
        Field::Undefined | Field::Null => CommunityEndpointImagePricing::Request,
    };
    let spec = community_modality_spec(modality);
    let input_modalities = normalize_community_endpoint_input_modalities(
        match &endpoint.input_modalities {
            Field::Value(inputs) => Some(inputs.as_slice()),
            Field::Undefined | Field::Null => None,
        },
        modality,
    );
    let provider_name = trimmed_field(&endpoint.provider_name);
    let provider_url = trimmed_field(&endpoint.provider_url);
    let advertised = normalize_community_endpoint_advertised(
        match &endpoint.advertised {
            Field::Value(advertised) => Some(advertised),
            Field::Undefined | Field::Null => None,
        },
        modality,
    );
    let has_capability = |community: CommunityEndpointCapability,
                          agent: EndpointAgentCapability| {
        let advertised_has = match &advertised.capabilities {
            Field::Value(capabilities) => capabilities.contains(&community),
            Field::Undefined | Field::Null => false,
        };
        let agent_has = match &endpoint.capabilities {
            Field::Value(capabilities) => capabilities.contains(&agent),
            Field::Undefined | Field::Null => false,
        };
        advertised_has || agent_has
    };
    let description =
        trimmed_field(&endpoint.description).filter(|description| !description.is_empty());
    let brand_url = match (provider_name.as_deref(), provider_url.as_deref()) {
        (Some(name), Some(url)) if !name.is_empty() && !url.is_empty() => {
            Field::Value(url.to_string())
        }
        _ => Field::Undefined,
    };
    let brand_icon_url = match &endpoint.provider_icon_url {
        Field::Value(url) => Field::Value(url.clone()),
        Field::Undefined | Field::Null => Field::Undefined,
    };
    let output_modalities = match &endpoint.output_modalities {
        Field::Value(modalities) => Field::Value(modalities.clone()),
        Field::Undefined | Field::Null => Field::Value(spec.output_modalities.to_vec()),
    };
    let required_safety_features = match &endpoint.required_safety_features {
        Field::Value(features) => Field::Value(features.clone()),
        Field::Null => Field::Null,
        Field::Undefined => Field::Undefined,
    };
    let fallbacks = match &endpoint.fallbacks {
        Field::Value(fallbacks) if !fallbacks.is_empty() => Field::Value(fallbacks.clone()),
        _ => Field::Undefined,
    };
    let added_date = match endpoint.added_date {
        Field::Value(value) => value,
        Field::Undefined | Field::Null => 0.0,
    };
    let mut definition = ModelDefinition {
        aliases,
        provider: "community".to_string(),
        per_user_rpm: endpoint.per_user_rpm.clone(),
        publisher: provider_name
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Community".to_string()),
        category: spec.category,
        cost: community_price_definition(&endpoint.prices, modality, image_pricing),
        price_multiplier: 1.0,
        added_date,
        title: endpoint.title.clone(),
        brand_url,
        brand_icon_url,
        description: description.map_or(Field::Undefined, Field::Value),
        input_modalities: Field::Value(input_modalities.clone()),
        output_modalities,
        required_safety_features,
        fallbacks,
        paid_only: endpoint.paid_only,
        alpha: Field::Value(true),
        ..Default::default()
    };
    if spec.restrict_definition_endpoints {
        definition.supported_endpoints = Field::Value(community_endpoint_supported_endpoints(
            modality,
            &input_modalities,
        ));
    }
    if modality == CommunityEndpointModality::Image {
        definition.flat_rate =
            Field::Value(image_pricing == CommunityEndpointImagePricing::Request);
    }
    if has_capability(
        CommunityEndpointCapability::ToolCalling,
        EndpointAgentCapability::ToolCalling,
    ) {
        definition.tools = Field::Value(true);
    }
    if has_capability(
        CommunityEndpointCapability::Reasoning,
        EndpointAgentCapability::Reasoning,
    ) {
        definition.reasoning = Field::Value(true);
    }
    if matches!(&endpoint.capabilities, Field::Value(capabilities) if capabilities.contains(&EndpointAgentCapability::WebSearch))
    {
        definition.search = Field::Value(true);
    }
    if matches!(&endpoint.capabilities, Field::Value(capabilities) if capabilities.contains(&EndpointAgentCapability::CodeExecution))
    {
        definition.code_execution = Field::Value(true);
    }
    if matches!(advertised.streaming, Field::Value(false)) {
        definition.supports_streaming = Field::Value(false);
    }
    if let Field::Value(context_length) = advertised.context_length {
        definition.context_length = Field::Value(context_length as f64);
    }
    definition
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ids_tokens_errors_and_provider_urls_follow_wire_rules() {
        assert_eq!(
            community_model_id("owner", "model"),
            "community/owner/model"
        );
        assert_eq!(
            parse_community_model_id("community/ owner / model ").unwrap(),
            CommunityModelParts {
                owner_github_username: "owner".to_string(),
                model_name: "model".to_string(),
            }
        );
        assert!(parse_community_model_id("community/no-separator").is_none());
        assert_eq!(
            normalize_community_endpoint_bearer_token("  bearer   abc  ").unwrap(),
            "abc"
        );
        assert!(normalize_community_endpoint_bearer_token("Bearer ").is_err());
        assert_eq!(
            community_endpoint_error_detail(&json!({"error": {"message": "bad"}})),
            Some("bad".to_string())
        );
        assert_eq!(
            community_endpoint_error_detail(&json!({"message": "top"})),
            Some("top".to_string())
        );
        assert_eq!(
            normalize_community_provider_url("https://example.com/path#fragment").unwrap(),
            "https://example.com/path"
        );
        assert!(normalize_community_provider_url("http://example.com").is_err());
        assert!(normalize_community_provider_url("https://user@example.com").is_err());
    }

    #[test]
    fn transcription_duration_accepts_all_supported_shapes() {
        assert_eq!(
            community_transcription_seconds(&json!({"usage": {"duration": 2.5}})),
            Some(2.5)
        );
        assert_eq!(
            community_transcription_seconds(&json!({"usage": {"seconds": 3}})),
            Some(3.0)
        );
        assert_eq!(
            community_transcription_seconds(&json!({"duration": 4})),
            Some(4.0)
        );
        assert_eq!(
            community_transcription_seconds(&json!({"usage": {"seconds": -1}})),
            None
        );
    }

    #[test]
    fn model_definition_preserves_aliases_capabilities_and_image_rate_mode() {
        let endpoint = CommunityModelDefinitionInput {
            model_id: "community/owner/model".to_string(),
            title: "Model".to_string(),
            description: Field::Value("  description  ".to_string()),
            provider_name: Field::Value(" Provider ".to_string()),
            provider_url: Field::Value(" https://provider.example ".to_string()),
            modality: Field::Value(CommunityEndpointModality::Image),
            image_pricing: Field::Value(CommunityEndpointImagePricing::Tokens),
            input_modalities: Field::Value(vec![
                ModelInputModality::Text,
                ModelInputModality::Image,
            ]),
            advertised: Field::Value(CommunityEndpointAdvertised {
                capabilities: Field::Value(vec![CommunityEndpointCapability::Reasoning]),
                context_length: Field::Value(1234),
                streaming: Field::Value(false),
            }),
            capabilities: Field::Value(vec![
                EndpointAgentCapability::WebSearch,
                EndpointAgentCapability::Reasoning,
            ]),
            prices: CommunityEndpointPrices {
                prompt_text_price: 1.0,
                prompt_image_price: 2.0,
                completion_image_price: 3.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let definition = community_model_definition(&endpoint);
        assert_eq!(definition.aliases, ["owner/model"]);
        assert_eq!(definition.provider, "community");
        assert_eq!(definition.publisher, "Provider");
        assert_eq!(
            definition.brand_url,
            Field::Value("https://provider.example".to_string())
        );
        assert_eq!(
            definition.description,
            Field::Value("description".to_string())
        );
        assert_eq!(definition.flat_rate, Field::Value(false));
        assert_eq!(definition.reasoning, Field::Value(true));
        assert_eq!(definition.search, Field::Value(true));
        // Advertised streaming/context data is normalized only for text.
        assert_eq!(definition.supports_streaming, Field::Undefined);
        assert_eq!(definition.context_length, Field::Undefined);
        assert_eq!(definition.cost.completion_image_tokens, Field::Value(3.0));
        let mut text_endpoint = endpoint.clone();
        text_endpoint.modality = Field::Value(CommunityEndpointModality::Text);
        let text_definition = community_model_definition(&text_endpoint);
        assert_eq!(text_definition.supports_streaming, Field::Value(false));
        assert_eq!(text_definition.context_length, Field::Value(1234.0));
        assert_eq!(text_definition.reasoning, Field::Value(true));
    }

    #[test]
    fn owner_allowlist_uses_the_complete_github_id_set() {
        let allowed = CommunityEndpointOwnerLike {
            github_id: Field::Value(36_901_823),
        };
        assert!(is_community_endpoint_owner_allowed(Some(&allowed)));
        assert!(!is_community_endpoint_owner_allowed(None));
        assert!(!is_community_endpoint_owner_github_id_allowed(Some(1)));
    }
}
