use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use super::{ModelDefinition, Registry, Usage, UsageType};
use crate::Field;

/// Generated from the bundled TypeScript registry service maps. Function
/// values are represented by DynamicCallback objects rather than executed.
pub const CATALOG_JSON: &str = include_str!("catalog.json");

pub const JEV_116_PROMOTION_END_MS: i64 = 1_798_761_600_000;
pub const FLUX31_VIDEO_PROMO_END_MS: i64 = 1_799_222_400_000;
pub const FLUX31_IMAGE_PROMO_END_MS: i64 = JEV_116_PROMOTION_END_MS;
pub const MUSE_VIDEO_PROMO_START_MS: i64 = 1_797_379_200_000;

#[derive(Debug, Clone, Deserialize)]
pub struct DynamicRate {
    pub model: String,
    pub segments: Vec<String>,
    pub kind: String,
    #[serde(default)]
    pub parameters: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Catalog {
    pub entries: Vec<(String, ModelDefinition)>,
    #[serde(rename = "dynamicRates", default)]
    pub dynamic_rates: Vec<DynamicRate>,
    #[serde(default)]
    pub groups: BTreeMap<String, Vec<String>>,
}

pub fn bundled_catalog() -> Result<Catalog, serde_json::Error> {
    serde_json::from_str(CATALOG_JSON)
}

fn parameter(parameters: &BTreeMap<String, String>, key: &str, default: f64) -> f64 {
    parameters
        .get(key)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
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
) -> Option<(&'a mut Usage, UsageType)> {
    let (sheet, field) = match segments {
        [section, field] if section == "cost" => (&mut definition.cost, field.as_str()),
        [section, variant, field] if section == "costVariants" => {
            let Field::Value(variants) = &mut definition.cost_variants else {
                return None;
            };
            (variants.get_mut(variant)?, field.as_str())
        }
        _ => return None,
    };
    Some((sheet, usage_type(field)?))
}

fn apply_dynamic_rate(definition: &mut ModelDefinition, rate: &DynamicRate, now_ms: i64) {
    let Some((sheet, kind)) = rate_sheet_mut(definition, &rate.segments) else {
        return;
    };
    let parameters = &rate.parameters;
    let value = match rate.kind.as_str() {
        "jev116_input" => {
            let dollars_per_million = if now_ms < JEV_116_PROMOTION_END_MS {
                0.021
            } else {
                0.042
            };
            dollars_per_million / 1_000_000.0 * parameter(parameters, "multiplier", 1.0)
        }
        "flux31_image" => {
            let multiplier = if now_ms < FLUX31_IMAGE_PROMO_END_MS {
                0.75
            } else {
                1.0
            };
            parameter(parameters, "listPrice", 0.0) * multiplier
        }
        "flux31_video" => {
            let multiplier = if now_ms < FLUX31_VIDEO_PROMO_END_MS {
                0.75
            } else {
                1.0
            };
            parameter(parameters, "listPrice", 0.0) * multiplier
        }
        "muse_video" => {
            if now_ms >= MUSE_VIDEO_PROMO_START_MS && now_ms < JEV_116_PROMOTION_END_MS {
                parameter(parameters, "promoPrice", 0.0)
            } else {
                parameter(parameters, "listPrice", 0.0)
            }
        }
        _ => return,
    };
    *sheet.field_mut(kind) = Field::Value(value);
}

pub fn bundled_catalog_at(now_ms: i64) -> Result<Catalog, serde_json::Error> {
    let mut catalog = bundled_catalog()?;
    let dynamic_rates = catalog.dynamic_rates.clone();
    for rate in &dynamic_rates {
        if let Some((_, definition)) = catalog
            .entries
            .iter_mut()
            .find(|(model, _)| model == &rate.model)
        {
            apply_dynamic_rate(definition, rate, now_ms);
        }
    }
    Ok(catalog)
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn catalog_at(now_ms: i64) -> Result<Vec<(String, ModelDefinition)>, serde_json::Error> {
    Ok(bundled_catalog_at(now_ms)?.entries)
}

pub fn catalog() -> Result<Vec<(String, ModelDefinition)>, serde_json::Error> {
    catalog_at(current_time_ms())
}

pub fn bundled_registry_at(now_ms: i64) -> Result<Registry, serde_json::Error> {
    Ok(Registry::new(catalog_at(now_ms)?))
}

pub fn bundled_registry() -> Result<Registry, serde_json::Error> {
    Ok(Registry::new(catalog()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_catalog_loads_entries_dynamic_rates_and_groups() {
        let catalog = bundled_catalog().unwrap();
        assert_eq!(catalog.entries.len(), 564);
        assert_eq!(catalog.dynamic_rates.len(), 18);
        assert_eq!(catalog.groups.len(), 6);
        let registry = bundled_registry().unwrap();
        assert!(registry.get_model("openai/gpt-5.4-nano").is_ok());
        assert!(registry.get_model("openai/gpt-5.4-nano:openai").is_ok());
    }

    #[test]
    fn dynamic_rates_use_injected_time() {
        let before = bundled_registry_at(JEV_116_PROMOTION_END_MS - 1).unwrap();
        let after = bundled_registry_at(JEV_116_PROMOTION_END_MS).unwrap();
        let before = before
            .get_registry_model_definition("typesafe/jev-1.16")
            .unwrap();
        let after = after
            .get_registry_model_definition("typesafe/jev-1.16")
            .unwrap();
        assert_eq!(
            before.cost.prompt_text_tokens,
            Field::Value(0.021 / 1_000_000.0)
        );
        assert_eq!(
            after.cost.prompt_text_tokens,
            Field::Value(0.042 / 1_000_000.0)
        );

        let muse = bundled_registry_at(MUSE_VIDEO_PROMO_START_MS)
            .unwrap()
            .get_registry_model_definition("meta/muse-video-2")
            .unwrap()
            .clone();
        assert_eq!(muse.cost.completion_video_seconds, Field::Value(0.04));
    }
}
