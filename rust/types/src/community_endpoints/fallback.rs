use serde::{Deserialize, Serialize};

use super::{
    community_endpoint_supported_endpoints, community_modality_spec, community_price_definition,
    normalize_community_endpoint_input_modalities, CommunityEndpointImagePricing,
    CommunityEndpointModality, CommunityEndpointPriceKey, CommunityEndpointPrices,
    CommunityEndpointVisibility,
};
use crate::domain::{ModelCategory, ModelInputModality};
use crate::registry::{
    derive_price, get_cost_sheets_for_model, has_additional_billing, is_fallback_pricing_allowed,
    is_flat_rate_model, is_visible_model_definition, with_image_input_rate, ModelDefinition,
    PriceDefinition, PriceFromUsage,
};
use crate::Field;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityFallbackPrimary {
    pub modality: CommunityEndpointModality,
    pub image_pricing: CommunityEndpointImagePricing,
    pub paid_only: bool,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_modalities: Field<Vec<ModelInputModality>>,
    pub prices: CommunityEndpointPrices,
}

pub fn is_community_fallback_pricing_allowed(
    primary: &CommunityEndpointPrices,
    target: &CommunityEndpointPrices,
) -> bool {
    CommunityEndpointPriceKey::ALL
        .iter()
        .all(|key| target.get(*key) <= primary.get(*key))
}

pub fn is_community_fallback_balance_allowed(
    primary_paid_only: bool,
    target_paid_only: Option<bool>,
) -> bool {
    !target_paid_only.unwrap_or(false) || primary_paid_only
}

pub fn can_access_community_model(
    visibility: CommunityEndpointVisibility,
    owner_user_id: &str,
    user_id: Option<&str>,
) -> bool {
    visibility != CommunityEndpointVisibility::Private || user_id == Some(owner_user_id)
}

fn modality_name(modality: CommunityEndpointModality) -> &'static str {
    match modality {
        CommunityEndpointModality::Text => "text",
        CommunityEndpointModality::Image => "image",
        CommunityEndpointModality::Video => "video",
        CommunityEndpointModality::Transcription => "transcription",
        CommunityEndpointModality::Speech => "speech",
        CommunityEndpointModality::Embedding => "embedding",
    }
}

fn js_max(left: f64, right: f64) -> f64 {
    if left.is_nan() || right.is_nan() {
        f64::NAN
    } else {
        left.max(right)
    }
}

/// Return why a static registry model cannot rescue a community request, or
/// `None` when its category, routes, inputs, outputs, billing and prices fit.
pub fn static_fallback_rejection(
    primary: &CommunityFallbackPrimary,
    target: &ModelDefinition,
) -> Option<String> {
    let spec = community_modality_spec(primary.modality);
    let inputs = normalize_community_endpoint_input_modalities(
        match &primary.input_modalities {
            Field::Value(inputs) => Some(inputs.as_slice()),
            Field::Undefined | Field::Null => None,
        },
        primary.modality,
    );
    if !is_visible_model_definition(target) {
        return Some("is not a public model".to_string());
    }
    let serves_category = target.category == spec.category
        || (primary.modality == CommunityEndpointModality::Text
            && target.category == ModelCategory::Safety);
    let endpoints_supported = match &target.supported_endpoints {
        Field::Value(endpoints) => {
            community_endpoint_supported_endpoints(primary.modality, &inputs)
                .iter()
                .all(|endpoint| endpoints.contains(endpoint))
        }
        Field::Undefined | Field::Null => true,
    };
    let outputs_supported = match &target.output_modalities {
        Field::Value(outputs) => spec
            .output_modalities
            .iter()
            .all(|modality| outputs.contains(modality)),
        Field::Undefined | Field::Null => false,
    };
    let inputs_supported = match &target.input_modalities {
        Field::Value(inputs_declared) => inputs
            .iter()
            .all(|modality| inputs_declared.contains(modality)),
        Field::Undefined | Field::Null => false,
    };
    if primary.modality == CommunityEndpointModality::Video
        || !serves_category
        || !endpoints_supported
        || !outputs_supported
        || !inputs_supported
    {
        return Some(format!(
            "cannot serve this model's {} requests",
            modality_name(primary.modality)
        ));
    }
    if has_additional_billing(target)
        || matches!(&target.price_units, Field::Value(_))
        || is_flat_rate_model(target)
            != (primary.modality == CommunityEndpointModality::Image
                && primary.image_pricing == CommunityEndpointImagePricing::Request)
    {
        return Some("counts usage in units this model's prices do not cover".to_string());
    }
    if !is_community_fallback_balance_allowed(primary.paid_only, Some(target.paid_only)) {
        return Some(
            "accepts only the paid balance, which this model does not require".to_string(),
        );
    }
    let quoted =
        community_price_definition(&primary.prices, primary.modality, primary.image_pricing);
    let target_rates = |rates: &PriceDefinition| {
        if inputs.contains(&ModelInputModality::Image) {
            with_image_input_rate(rates)
        } else {
            rates.clone()
        }
    };
    if let Field::Value(billing) = &target.billing {
        if let Some(PriceFromUsage::Rates(fixed)) = &billing.price_from_usage {
            if !is_fallback_pricing_allowed(&quoted, &target_rates(fixed)) {
                return Some("costs more than this model".to_string());
            }
        }
    }
    let mut multiplier = target.price_multiplier;
    if let Field::Value(variants) = &target.price_multiplier_variants {
        for value in variants.values() {
            multiplier = js_max(multiplier, *value);
        }
    }
    multiplier = js_max(multiplier, 1.0);
    if get_cost_sheets_for_model(target).iter().all(|cost| {
        let derived = derive_price(cost, multiplier);
        is_fallback_pricing_allowed(&quoted, &target_rates(&derived))
    }) {
        None
    } else {
        Some("costs more than this model".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Usage;

    fn primary(prices: CommunityEndpointPrices) -> CommunityFallbackPrimary {
        CommunityFallbackPrimary {
            modality: CommunityEndpointModality::Text,
            image_pricing: CommunityEndpointImagePricing::Request,
            paid_only: false,
            input_modalities: Field::Value(vec![ModelInputModality::Text]),
            prices,
        }
    }

    fn target(prompt_text_price: f64) -> ModelDefinition {
        let mut target = ModelDefinition::default();
        target.category = ModelCategory::Text;
        target.input_modalities = Field::Value(vec![ModelInputModality::Text]);
        target.output_modalities = Field::Value(vec![crate::domain::ModelOutputModality::Text]);
        target.supported_endpoints = Field::Value(vec![
            "/v1/chat/completions".to_string(),
            "/text".to_string(),
            "/text/{prompt}".to_string(),
        ]);
        target.cost = Usage {
            prompt_text_tokens: Field::Value(prompt_text_price),
            ..Default::default()
        };
        target
    }

    #[test]
    fn fallback_price_balance_and_access_rules_are_independent() {
        let cheap = CommunityEndpointPrices {
            prompt_text_price: 1.0,
            ..Default::default()
        };
        let expensive = CommunityEndpointPrices {
            prompt_text_price: 2.0,
            ..Default::default()
        };
        assert!(!is_community_fallback_pricing_allowed(&cheap, &expensive));
        assert!(is_community_fallback_pricing_allowed(&expensive, &cheap));
        assert!(!is_community_fallback_balance_allowed(false, Some(true)));
        assert!(is_community_fallback_balance_allowed(true, Some(true)));
        assert!(!can_access_community_model(
            CommunityEndpointVisibility::Private,
            "owner",
            Some("other")
        ));
        assert!(can_access_community_model(
            CommunityEndpointVisibility::Private,
            "owner",
            Some("owner")
        ));
        assert!(can_access_community_model(
            CommunityEndpointVisibility::Unlisted,
            "owner",
            None
        ));
    }

    #[test]
    fn static_fallback_checks_visibility_routes_balance_and_price() {
        let primary = primary(CommunityEndpointPrices {
            prompt_text_price: 1.0,
            prompt_cached_price: 1.0,
            prompt_cache_write_price: 1.0,
            ..Default::default()
        });
        assert!(static_fallback_rejection(&primary, &target(0.5)).is_none());
        assert_eq!(
            static_fallback_rejection(&primary, &target(2.0)).as_deref(),
            Some("costs more than this model")
        );
        let mut hidden = target(0.5);
        hidden.hidden = Field::Value(true);
        assert_eq!(
            static_fallback_rejection(&primary, &hidden).as_deref(),
            Some("is not a public model")
        );
        let mut paid = target(0.5);
        paid.paid_only = true;
        assert_eq!(
            static_fallback_rejection(&primary, &paid).as_deref(),
            Some("accepts only the paid balance, which this model does not require")
        );
    }
}
