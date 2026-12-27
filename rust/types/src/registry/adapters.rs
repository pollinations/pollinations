use std::collections::BTreeMap;

use serde_json::Value;

use super::{CostVariantSelector, DynamicCallback, PricingInput, Usage};
use crate::ValidationError;

/// Execution boundary for function-valued registry data. Implementations may
/// call a local native mock or another explicitly authorized adapter; this
/// crate does not embed a JavaScript runtime.
pub trait CallbackAdapter {
    fn select_cost_variant(
        &self,
        callback: &DynamicCallback,
        usage: &Usage,
        input: Option<&PricingInput>,
    ) -> Result<Option<String>, ValidationError>;

    fn count_units(
        &self,
        callback: &DynamicCallback,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<f64, ValidationError>;

    fn resolve_unit_cost(
        &self,
        callback: &DynamicCallback,
        output: Option<&Value>,
        model: &str,
        input: Option<&PricingInput>,
    ) -> Result<f64, ValidationError>;

    fn resolve_total_cost(
        &self,
        callback: &DynamicCallback,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<Option<f64>, ValidationError>;
}

/// Immutable, local callback responses keyed by DynamicCallback::kind.
/// Unknown callback kinds are errors, never silently executed or guessed.
#[derive(Debug, Default)]
pub struct InMemoryCallbackAdapter {
    pub selectors: BTreeMap<String, Option<String>>,
    pub counts: BTreeMap<String, f64>,
    pub unit_costs: BTreeMap<String, f64>,
    pub total_costs: BTreeMap<String, Option<f64>>,
}

fn unknown_callback(kind: &str) -> ValidationError {
    ValidationError::new(format!("unknown callback: {kind}"))
}

impl CallbackAdapter for InMemoryCallbackAdapter {
    fn select_cost_variant(
        &self,
        callback: &DynamicCallback,
        _usage: &Usage,
        _input: Option<&PricingInput>,
    ) -> Result<Option<String>, ValidationError> {
        self.selectors
            .get(&callback.kind)
            .cloned()
            .ok_or_else(|| unknown_callback(&callback.kind))
    }

    fn count_units(
        &self,
        callback: &DynamicCallback,
        _output: Option<&Value>,
        _input: Option<&PricingInput>,
    ) -> Result<f64, ValidationError> {
        self.counts
            .get(&callback.kind)
            .copied()
            .ok_or_else(|| unknown_callback(&callback.kind))
    }

    fn resolve_unit_cost(
        &self,
        callback: &DynamicCallback,
        _output: Option<&Value>,
        _model: &str,
        _input: Option<&PricingInput>,
    ) -> Result<f64, ValidationError> {
        self.unit_costs
            .get(&callback.kind)
            .copied()
            .ok_or_else(|| unknown_callback(&callback.kind))
    }

    fn resolve_total_cost(
        &self,
        callback: &DynamicCallback,
        _output: Option<&Value>,
        _input: Option<&PricingInput>,
    ) -> Result<Option<f64>, ValidationError> {
        self.total_costs
            .get(&callback.kind)
            .cloned()
            .ok_or_else(|| unknown_callback(&callback.kind))
    }
}

/// Select a built-in variant directly, or delegate a Custom variant to the
/// supplied adapter. Adapter errors are returned instead of being hidden.
pub fn select_cost_variant_with_adapter(
    selector: &CostVariantSelector,
    usage: &Usage,
    input: Option<&PricingInput>,
    adapter: &dyn CallbackAdapter,
) -> Result<Option<String>, ValidationError> {
    match selector {
        CostVariantSelector::Custom(callback) => {
            adapter.select_cost_variant(callback, usage, input)
        }
        _ => Ok(selector.select(usage, input)),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    fn mock_adapter() -> InMemoryCallbackAdapter {
        InMemoryCallbackAdapter {
            selectors: BTreeMap::from([(
                "mock_selector".to_string(),
                Some("mock_variant".to_string()),
            )]),
            counts: BTreeMap::from([("mock_counter".to_string(), 3.0)]),
            unit_costs: BTreeMap::from([("mock_unit_cost".to_string(), 0.25)]),
            total_costs: BTreeMap::from([("mock_total_cost".to_string(), Some(1.5))]),
        }
    }

    #[test]
    fn adapter_drives_catalog_billing_selection() {
        use crate::registry::{
            calculate_usage_billing_with_adapter, ModelDefinition, UsageBillingInput,
        };
        use crate::Field;

        let adapter = mock_adapter();
        let mut definition = ModelDefinition::default();
        definition.select_cost_variant =
            Field::Value(CostVariantSelector::Custom(DynamicCallback {
                kind: "mock_selector".to_string(),
                parameters: Default::default(),
            }));
        definition.cost_variants = Field::Value(BTreeMap::from([(
            "mock_variant".to_string(),
            Usage {
                prompt_text_tokens: Field::Value(2.0),
                ..Default::default()
            },
        )]));
        let usage = Usage {
            prompt_text_tokens: Field::Value(2.0),
            ..Default::default()
        };
        let billing = calculate_usage_billing_with_adapter(
            UsageBillingInput {
                model: "mock/model",
                usage: &usage,
                served_by: &definition,
                quoted_by: None,
                output: None,
                input: None,
            },
            &adapter,
        );
        assert_eq!(billing.cost_variant.as_deref(), Some("mock_variant"));
        assert_eq!(billing.cost.total_cost, 4.0);
    }

    #[test]
    fn custom_callbacks_delegate_to_the_local_adapter() {
        let adapter = mock_adapter();
        let callback = |kind: &str| DynamicCallback {
            kind: kind.to_string(),
            parameters: Default::default(),
        };
        let selector = CostVariantSelector::Custom(callback("mock_selector"));
        assert_eq!(
            select_cost_variant_with_adapter(&selector, &Usage::default(), None, &adapter).unwrap(),
            Some("mock_variant".to_string())
        );
        assert!(adapter
            .select_cost_variant(&callback("missing"), &Usage::default(), None)
            .is_err());
        assert_eq!(
            adapter
                .count_units(&callback("mock_counter"), None, None)
                .unwrap(),
            3.0
        );
        assert_eq!(
            adapter
                .resolve_unit_cost(&callback("mock_unit_cost"), None, "mock/model", None)
                .unwrap(),
            0.25
        );
        assert_eq!(
            adapter
                .resolve_total_cost(&callback("mock_total_cost"), None, None)
                .unwrap(),
            Some(1.5)
        );
    }
}
