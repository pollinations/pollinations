use crate::billing::round_pollen_ledger_amount;
use crate::types::SafetyFeature;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const GUARDRAILS_MODEL: &str = "amazon/bedrock-guardrails";
pub const SAFETY_MAX_TEXT_CHARS: i64 = 50_000;
pub const CHARACTERS_PER_UNIT: i64 = 1_000;

#[derive(Debug, Clone, Copy)]
pub struct SafetyPolicy {
    pub id: &'static str,
    pub features: &'static [SafetyFeature],
    pub rate: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityEndpointSafety {
    #[serde(default)]
    pub required_safety_features: Option<Vec<SafetyFeature>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyListing {
    #[serde(default)]
    pub community_endpoint: Option<CommunityEndpointSafety>,
    #[serde(default)]
    pub fallback_entries: Vec<SafetyListing>,
}

pub fn publisher_safety_features(model: Option<&SafetyListing>) -> Vec<SafetyFeature> {
    let mut selected = Vec::new();
    if let Some(model) = model {
        for entry in std::iter::once(model).chain(model.fallback_entries.iter()) {
            if let Some(features) = entry
                .community_endpoint
                .as_ref()
                .and_then(|endpoint| endpoint.required_safety_features.clone())
            {
                for feature in features {
                    if !selected.contains(&feature) {
                        selected.push(feature);
                    }
                }
            }
        }
    }
    selected
}

pub fn content_policy() -> SafetyPolicy {
    policies()[1]
}

pub static CONTENT_POLICY_FEATURES: [SafetyFeature; 2] =
    [SafetyFeature::Sexual, SafetyFeature::Violence];

pub fn policies() -> [SafetyPolicy; 4] {
    [
        SafetyPolicy {
            id: "sensitive",
            features: &[SafetyFeature::Privacy, SafetyFeature::Secrets],
            rate: Decimal::new(1, 4),
        },
        SafetyPolicy {
            id: "content",
            features: &CONTENT_POLICY_FEATURES,
            rate: Decimal::new(15, 5),
        },
        SafetyPolicy {
            id: "attack",
            features: &[SafetyFeature::Shield],
            rate: Decimal::new(8, 5),
        },
        SafetyPolicy {
            id: "misconduct",
            features: &[SafetyFeature::Shield],
            rate: Decimal::new(7, 5),
        },
    ]
}

pub fn safety_text_units(characters: i64) -> i64 {
    let capped = characters.min(SAFETY_MAX_TEXT_CHARS);
    if capped >= 0 {
        (capped + CHARACTERS_PER_UNIT - 1) / CHARACTERS_PER_UNIT
    } else {
        // Rust integer division truncates toward zero, which is Math.ceil for
        // the negative side of this division.
        capped / CHARACTERS_PER_UNIT
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SafetyScan {
    pub units: BTreeMap<String, Decimal>,
    pub costs: BTreeMap<String, Decimal>,
    pub cost: Decimal,
    pub price: Decimal,
}

pub fn price_safety_scan(
    features: &[SafetyFeature],
    characters: i64,
    usage: Option<&BTreeMap<String, Decimal>>,
) -> SafetyScan {
    let limit = safety_text_units(characters);
    let limit_decimal = Decimal::from(limit);
    let max_safe_integer = Decimal::from(9_007_199_254_740_991u64);
    let mut units = BTreeMap::new();
    let mut costs = BTreeMap::new();
    let mut cost = Decimal::ZERO;
    let mut total = Decimal::ZERO;

    for policy in policies() {
        if !policy
            .features
            .iter()
            .any(|feature| features.contains(feature))
        {
            continue;
        }
        let id = format!("safety.{}.v1", policy.id);
        let count = usage
            .and_then(|usage| usage.get(policy.id))
            .copied()
            .unwrap_or(limit_decimal);
        if count <= Decimal::ZERO || count != count.trunc() || count > max_safe_integer {
            continue;
        }
        units.insert(id.clone(), count);
        let line_cost = round_pollen_ledger_amount(count * policy.rate);
        costs.insert(id, line_cost);
        cost += line_cost;
        total += (if count < limit_decimal {
            count
        } else {
            limit_decimal
        }) * policy.rate;
    }

    SafetyScan {
        units,
        costs,
        cost: round_pollen_ledger_amount(cost),
        price: round_pollen_ledger_amount(total),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct GuardrailReceipt {
    pub content_units: i64,
    pub cost: Decimal,
}

pub fn guardrail_receipt(characters: i64, content: i64, sensitive: i64) -> GuardrailReceipt {
    let usage = BTreeMap::from([
        ("content".to_string(), Decimal::from(content)),
        ("sensitive".to_string(), Decimal::from(sensitive)),
    ]);
    let scan = price_safety_scan(
        &[
            SafetyFeature::Sexual,
            SafetyFeature::Violence,
            SafetyFeature::Privacy,
        ],
        characters,
        Some(&usage),
    );
    GuardrailReceipt {
        content_units: content.min(safety_text_units(characters)),
        cost: scan.cost,
    }
}
