use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

// Use the registry's public type surface rather than importing the runtime or
// catalog implementation modules.
use super::{CostDefinition, CostVariantMetadata, CostVariantSelector, PricingInput, Usage};
use crate::openapi::PricingDimension;
use crate::Field;

/// Request facts accepted by a cost-variant selector.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostVariantContext {
    pub usage: Usage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<PricingInput>,
}

/// The model-definition fragment returned by `defineCostVariants`.
///
/// Function-valued TypeScript selectors are represented by `CostVariantSelector`;
/// constructing this value never executes a selector or custom callback.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostVariantDefinition {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cost_variants: Field<BTreeMap<String, CostDefinition>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub select_cost_variant: Field<CostVariantSelector>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cost_variant_metadata: Field<BTreeMap<String, CostVariantMetadata>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub default_cost_variant_label: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub pricing_dimensions: Field<Vec<PricingDimension>>,
}

/// Build the serializable fragment corresponding to the TypeScript helper.
/// `None` omits `pricingDimensions`; `Some(vec![])` supplies an empty array.
pub fn define_cost_variants(
    cost_variants: BTreeMap<String, CostDefinition>,
    select_cost_variant: CostVariantSelector,
    cost_variant_metadata: BTreeMap<String, CostVariantMetadata>,
    default_cost_variant_label: String,
    pricing_dimensions: Option<Vec<PricingDimension>>,
) -> CostVariantDefinition {
    CostVariantDefinition {
        cost_variants: Field::Value(cost_variants),
        select_cost_variant: Field::Value(select_cost_variant),
        cost_variant_metadata: Field::Value(cost_variant_metadata),
        default_cost_variant_label: Field::Value(default_cost_variant_label),
        pricing_dimensions: pricing_dimensions.map_or(Field::Undefined, Field::Value),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::registry::DynamicCallback;

    fn rates() -> CostDefinition {
        Usage {
            prompt_text_tokens: Field::Value(2.0),
            ..Default::default()
        }
    }

    fn metadata(label: &str) -> CostVariantMetadata {
        CostVariantMetadata {
            label: label.to_string(),
            description: format!("{label} description"),
        }
    }

    fn with_dimensions(pricing_dimensions: Option<Vec<PricingDimension>>) -> CostVariantDefinition {
        define_cost_variants(
            BTreeMap::new(),
            CostVariantSelector::MatchResolution(Vec::new()),
            BTreeMap::new(),
            "Base".to_string(),
            pricing_dimensions,
        )
    }

    #[test]
    fn preserves_variant_data_and_builtin_selector() {
        let variants = BTreeMap::from([("long_context".to_string(), rates())]);
        let metadata = BTreeMap::from([("long_context".to_string(), metadata("Long context"))]);
        let selector = CostVariantSelector::LongContextAbove(1_000);
        let defined = define_cost_variants(
            variants.clone(),
            selector.clone(),
            metadata.clone(),
            "Base".to_string(),
            None,
        );

        assert_eq!(defined.cost_variants, Field::Value(variants));
        assert_eq!(defined.select_cost_variant, Field::Value(selector));
        assert_eq!(defined.cost_variant_metadata, Field::Value(metadata));
        assert_eq!(
            defined.default_cost_variant_label,
            Field::Value("Base".to_string())
        );
        assert!(defined.pricing_dimensions.is_undefined());

        let context = CostVariantContext {
            usage: Usage {
                prompt_text_tokens: Field::Value(1_001.0),
                ..Default::default()
            },
            input: None,
        };
        let Field::Value(selector) = &defined.select_cost_variant else {
            panic!("selector should be present");
        };
        assert_eq!(
            selector.select(&context.usage, context.input.as_ref()),
            Some("long_context".to_string())
        );
    }

    #[test]
    fn pricing_dimensions_distinguish_omitted_empty_and_supplied() {
        let omitted = with_dimensions(None);
        assert!(omitted.pricing_dimensions.is_undefined());
        let omitted_json = serde_json::to_value(omitted).unwrap();
        assert!(omitted_json.get("pricingDimensions").is_none());

        let empty = with_dimensions(Some(Vec::new()));
        assert_eq!(empty.pricing_dimensions, Field::Value(Vec::new()));
        assert_eq!(
            serde_json::to_value(empty).unwrap()["pricingDimensions"],
            json!([])
        );

        let dimension = PricingDimension {
            key: "resolution".to_string(),
            label: "Resolution".to_string(),
            unit: None,
            values: BTreeMap::from([
                ("".to_string(), "1K".to_string()),
                ("2k".to_string(), "2K".to_string()),
            ]),
        };
        let supplied = with_dimensions(Some(vec![dimension.clone()]));
        assert_eq!(supplied.pricing_dimensions, Field::Value(vec![dimension]));
        assert_eq!(
            serde_json::to_value(supplied).unwrap()["pricingDimensions"][0]["values"]["2k"],
            json!("2K")
        );
    }

    #[test]
    fn custom_selector_is_retained_without_execution() {
        let callback = DynamicCallback {
            kind: "must_not_execute".to_string(),
            parameters: BTreeMap::from([("mode".to_string(), "custom".to_string())]),
        };
        let defined = define_cost_variants(
            BTreeMap::new(),
            CostVariantSelector::Custom(callback.clone()),
            BTreeMap::new(),
            "Base".to_string(),
            None,
        );

        assert_eq!(
            defined.select_cost_variant,
            Field::Value(CostVariantSelector::Custom(callback))
        );
    }
}
