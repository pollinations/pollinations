use crate::types::{
    AdjustmentCount, BillingAdjustmentRule, BillingRateDefinition, BillingRules, DynamicCallback,
    PublicPricingDefinition, TotalCostResolution,
};
use rust_decimal::Decimal;
use std::collections::BTreeMap;
use std::str::FromStr;

const OPENROUTER_CACHE_TTL_HOURS: &str = "0.0833333333333333";
const GEMINI_3_GROUNDING_COST_PER_QUERY: &str = "0.014";

fn decimal(value: &str) -> Decimal {
    Decimal::from_str(value).unwrap()
}

fn callback(kind: &str) -> AdjustmentCount {
    AdjustmentCount::Custom(DynamicCallback {
        kind: kind.to_string(),
        parameters: BTreeMap::new(),
    })
}

fn total_callback(kind: &str) -> TotalCostResolution {
    TotalCostResolution::Custom(DynamicCallback {
        kind: kind.to_string(),
        parameters: BTreeMap::new(),
    })
}

#[allow(clippy::too_many_arguments)]
fn adjustment(
    id: &str,
    description: String,
    kind: &str,
    unit: &str,
    unit_cost: Decimal,
    label: &str,
    quantity: u64,
    public_unit: &str,
    suffix: Option<&str>,
    count_units: AdjustmentCount,
) -> BillingAdjustmentRule {
    BillingAdjustmentRule {
        rate: BillingRateDefinition {
            id: id.to_string(),
            description,
            kind: kind.to_string(),
            unit: unit.to_string(),
            unit_cost,
            public_pricing: PublicPricingDefinition {
                label: label.to_string(),
                quantity: Decimal::from(quantity),
                unit: public_unit.to_string(),
                suffix: suffix.map(str::to_string),
                option: None,
            },
        },
        count_units,
        resolve_unit_cost: None,
    }
}

pub fn vercel_exa_search_billing() -> BillingRules {
    BillingRules {
        adjustments: vec![adjustment(
            "vercel.exa.web_search.v1",
            "Exa search adds $7 / 1K provider-reported requests.".to_string(),
            "search_request",
            "request",
            decimal("0.007"),
            "Search",
            1_000,
            "search requests",
            None,
            callback("reported_web_search_requests"),
        )],
        resolve_total_cost: Some(total_callback("reported_text_cost")),
        ..Default::default()
    }
}

pub fn gemini_3_search_billing() -> BillingRules {
    BillingRules {
        adjustments: vec![adjustment(
            "google.gemini_3.search_query.v1",
            "Google Search grounding adds $14 / 1K search queries when grounding metadata is present."
                .to_string(),
            "search_query",
            "query",
            decimal(GEMINI_3_GROUNDING_COST_PER_QUERY),
            "Search",
            1_000,
            "search queries",
            None,
            callback("gemini_web_search_queries"),
        )],
        ..Default::default()
    }
}

pub fn open_router_gemini_billing(
    search_cost_per_thousand_requests: Decimal,
    storage_cost_per_million_token_hours: Decimal,
) -> BillingRules {
    let search_unit_cost = search_cost_per_thousand_requests / Decimal::from(1_000);
    let cache_unit_cost = (storage_cost_per_million_token_hours / Decimal::from(1_000_000))
        * decimal(OPENROUTER_CACHE_TTL_HOURS);
    BillingRules {
        adjustments: vec![
            adjustment(
                "openrouter.google.web_search.v1",
                format!(
                    "OpenRouter web search adds ${search_cost_per_thousand_requests} / 1K search requests reported by provider usage."
                ),
                "search_request",
                "request",
                search_unit_cost,
                "Search",
                1_000,
                "search requests",
                None,
                callback("reported_web_search_requests"),
            ),
            adjustment(
                "openrouter.google.cache_storage.v1",
                format!(
                    "OpenRouter Google cache writes add ${storage_cost_per_million_token_hours} / 1M tokens / hour for the five-minute cache TTL."
                ),
                "cache_storage",
                "token_hour",
                cache_unit_cost,
                "Cache storage",
                1_000_000,
                "tokens written",
                Some("5 min"),
                callback("openrouter_cache_write"),
            ),
        ],
        ..Default::default()
    }
}

pub fn with_vertex_cache_storage(
    base: &BillingRules,
    storage_cost_per_million_token_hours: Decimal,
) -> BillingRules {
    let mut adjustments = base.adjustments.clone();
    adjustments.push(adjustment(
        "google.vertex.cache_storage.v1",
        format!(
            "Vertex explicit context caching storage: ${storage_cost_per_million_token_hours} / 1M tokens / hour, billed for the one-hour TTL on each cache create."
        ),
        "cache_storage",
        "token_hour",
        storage_cost_per_million_token_hours / Decimal::from(1_000_000),
        "Cache storage",
        1_000_000,
        "tokens written",
        Some("1 hour"),
        callback("vertex_cache_write"),
    ));
    // The TypeScript helper intentionally returns only the adjusted rule list.
    BillingRules {
        adjustments,
        ..Default::default()
    }
}

pub use crate::dynamic::reported_text_cost;
