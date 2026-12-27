use crate::billing::{
    flux31_image_cost_at, flux31_video_cost_at, jev116_input_token_cost_at,
    JEV_116_PROMOTION_END_MS,
};
use crate::types::{ModelDefinition, RateSheet, UsageType};
use rust_decimal::Decimal;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

const CATALOG_JSON: &str = include_str!("catalog.json");
pub const MUSE_VIDEO_PROMO_START_MS: i64 = 1_797_379_200_000;

#[derive(Debug, Deserialize)]
struct CatalogFile {
    entries: Vec<(String, ModelDefinition)>,
    #[serde(rename = "dynamicRates", default)]
    dynamic_rates: Vec<DynamicRate>,
    #[serde(default)]
    groups: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct DynamicRate {
    model: String,
    segments: Vec<String>,
    kind: String,
    #[serde(default)]
    parameters: BTreeMap<String, String>,
}

fn decimal_parameter(parameters: &BTreeMap<String, String>, key: &str, default: &str) -> Decimal {
    parameters
        .get(key)
        .and_then(|value| Decimal::from_str(value).ok())
        .unwrap_or_else(|| Decimal::from_str(default).expect("valid decimal default"))
}

fn usage_type(field: &str) -> Option<UsageType> {
    match field {
        "promptTextTokens" => Some(UsageType::PromptTextTokens),
        "promptCachedTokens" => Some(UsageType::PromptCachedTokens),
        "promptCacheWriteTokens" => Some(UsageType::PromptCacheWriteTokens),
        "promptAudioTokens" => Some(UsageType::PromptAudioTokens),
        "promptAudioSeconds" => Some(UsageType::PromptAudioSeconds),
        "promptImageTokens" => Some(UsageType::PromptImageTokens),
        "promptVideoTokens" => Some(UsageType::PromptVideoTokens),
        "promptVideoSeconds" => Some(UsageType::PromptVideoSeconds),
        "completionTextTokens" => Some(UsageType::CompletionTextTokens),
        "completionReasoningTokens" => Some(UsageType::CompletionReasoningTokens),
        "completionAudioTokens" => Some(UsageType::CompletionAudioTokens),
        "completionAudioSeconds" => Some(UsageType::CompletionAudioSeconds),
        "completionImageTokens" => Some(UsageType::CompletionImageTokens),
        "completionVideoSeconds" => Some(UsageType::CompletionVideoSeconds),
        "completionVideoTokens" => Some(UsageType::CompletionVideoTokens),
        _ => None,
    }
}

fn rate_sheet_mut<'a>(
    definition: &'a mut ModelDefinition,
    segments: &[String],
) -> Option<(&'a mut RateSheet, String)> {
    match segments {
        [section, field] if section == "cost" => Some((&mut definition.cost, field.clone())),
        [section, variant, field] if section == "costVariants" => {
            Some((definition.cost_variants.get_mut(variant)?, field.clone()))
        }
        _ => None,
    }
}

fn apply_dynamic_rate(definition: &mut ModelDefinition, rate: &DynamicRate, now_ms: i64) {
    let Some((sheet, field)) = rate_sheet_mut(definition, &rate.segments) else {
        return;
    };
    let Some(kind) = usage_type(&field) else {
        return;
    };
    let parameters = &rate.parameters;
    let value = match rate.kind.as_str() {
        "jev116_input" => {
            jev116_input_token_cost_at(now_ms) * decimal_parameter(parameters, "multiplier", "1")
        }
        "flux31_image" => {
            flux31_image_cost_at(decimal_parameter(parameters, "listPrice", "0"), now_ms)
        }
        "flux31_video" => {
            flux31_video_cost_at(decimal_parameter(parameters, "listPrice", "0"), now_ms)
        }
        "muse_video" => {
            if now_ms >= MUSE_VIDEO_PROMO_START_MS && now_ms < JEV_116_PROMOTION_END_MS {
                decimal_parameter(parameters, "promoPrice", "0")
            } else {
                decimal_parameter(parameters, "listPrice", "0")
            }
        }
        _ => return,
    };
    sheet.set(kind, Some(value));
}

/// Build the complete registry with promotional rates evaluated at `now_ms`.
pub fn catalog_at(now_ms: i64) -> Vec<(String, ModelDefinition)> {
    let mut file: CatalogFile =
        serde_json::from_str(CATALOG_JSON).expect("embedded registry catalog must be valid");
    let dynamic_rates = file.dynamic_rates.clone();
    for rate in &dynamic_rates {
        if let Some((_, definition)) = file
            .entries
            .iter_mut()
            .find(|(model, _)| model == &rate.model)
        {
            apply_dynamic_rate(definition, rate, now_ms);
        }
    }
    let groups = file.groups.clone();
    for (model, definition) in &mut file.entries {
        definition.groups = groups
            .iter()
            .filter(|(_, models)| models.contains(model))
            .map(|(group, _)| group.clone())
            .collect();
    }
    file.entries
}

/// Build the registry with rates evaluated at the current UTC time.
pub fn catalog() -> Vec<(String, ModelDefinition)> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    catalog_at(now_ms)
}
