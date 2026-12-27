use crate::model_info::ModelInfo;
pub use crate::registry::to_fixed_point;
use crate::types::{BillingRateDefinition, Category, Currency, ModelCapability, PublicPriceInfo};
use rust_decimal::Decimal;
use std::collections::BTreeMap;
use std::str::FromStr;

pub fn public_price_info(
    rate: &BillingRateDefinition,
    price_multiplier: Decimal,
) -> PublicPriceInfo {
    PublicPriceInfo {
        name: rate.id.clone(),
        kind: rate.kind.clone(),
        price: to_fixed_point(rate.unit_cost * rate.public_pricing.quantity * price_multiplier),
        currency: Currency::Pollen,
        public_pricing: rate.public_pricing.clone(),
    }
}

fn price_is_positive(value: &str) -> bool {
    Decimal::from_str(value)
        .or_else(|_| Decimal::from_scientific(value))
        .is_ok_and(|value| value > Decimal::ZERO)
}

fn has_rate(rates: &BTreeMap<String, String>) -> bool {
    rates.values().any(|value| price_is_positive(value))
}

pub fn has_free_generation(model: &ModelInfo) -> bool {
    if model.agent == Some(true) {
        return false;
    }
    if model.category == Category::Model3d && model.flat_rate == Some(false) {
        return false;
    }
    if has_rate(&model.pricing) {
        return false;
    }
    if model
        .pricing_variants
        .as_ref()
        .is_some_and(|variants| variants.iter().any(|variant| has_rate(&variant.pricing)))
    {
        return false;
    }
    if model
        .pricing_adjustments
        .as_ref()
        .is_some_and(|adjustments| {
            adjustments
                .iter()
                .any(|adjustment| price_is_positive(&adjustment.price))
        })
    {
        return false;
    }
    true
}

pub fn has_free_pricing(model: &ModelInfo) -> bool {
    has_free_generation(model)
        && !model
            .capabilities
            .contains(&ModelCapability::PollinationsModels)
        && model.required_safety.as_ref().is_none_or(Vec::is_empty)
}
