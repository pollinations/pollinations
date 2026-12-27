use crate::registry::decimal_from_json;
use crate::types::{decimal_serde, RateSheet, Usage, UsageType};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::str::FromStr;

pub const USAGE_MISSING_HEADER: &str = "x-usage-missing";
pub const PROMPT_CACHE_TYPE_HEADER: &str = "x-usage-prompt-cache-type";
pub const PROVIDER_BILLING_UNITS_HEADER: &str = "x-usage-provider-billable-units";
pub const PROVIDER_BILLING_UNIT_COST_HEADER: &str = "x-usage-provider-unit-cost";
pub const FALLBACK_TARGET_HEADER: &str = "x-fallback-target";
pub const MODEL_USED_HEADER: &str = "x-model-used";
pub const MODEL_REQUESTED_HEADER: &str = "x-model-requested";

pub const USAGE_TYPE_HEADERS: [(UsageType, &str); 15] = [
    (UsageType::PromptTextTokens, "x-usage-prompt-text-tokens"),
    (
        UsageType::PromptCachedTokens,
        "x-usage-prompt-cached-tokens",
    ),
    (
        UsageType::PromptCacheWriteTokens,
        "x-usage-prompt-cache-write-tokens",
    ),
    (UsageType::PromptAudioTokens, "x-usage-prompt-audio-tokens"),
    (
        UsageType::PromptAudioSeconds,
        "x-usage-prompt-audio-seconds",
    ),
    (UsageType::PromptImageTokens, "x-usage-prompt-image-tokens"),
    (UsageType::PromptVideoTokens, "x-usage-prompt-video-tokens"),
    (
        UsageType::PromptVideoSeconds,
        "x-usage-prompt-video-seconds",
    ),
    (
        UsageType::CompletionTextTokens,
        "x-usage-completion-text-tokens",
    ),
    (
        UsageType::CompletionReasoningTokens,
        "x-usage-completion-reasoning-tokens",
    ),
    (
        UsageType::CompletionAudioTokens,
        "x-usage-completion-audio-tokens",
    ),
    (
        UsageType::CompletionAudioSeconds,
        "x-usage-completion-audio-seconds",
    ),
    (
        UsageType::CompletionImageTokens,
        "x-usage-completion-image-tokens",
    ),
    (
        UsageType::CompletionVideoSeconds,
        "x-usage-completion-video-seconds",
    ),
    (
        UsageType::CompletionVideoTokens,
        "x-usage-completion-video-tokens",
    ),
];

pub const OPENAI_CHAT_USAGE_TYPES: [UsageType; 8] = [
    UsageType::PromptTextTokens,
    UsageType::PromptCachedTokens,
    UsageType::PromptCacheWriteTokens,
    UsageType::PromptAudioTokens,
    UsageType::PromptImageTokens,
    UsageType::CompletionTextTokens,
    UsageType::CompletionReasoningTokens,
    UsageType::CompletionAudioTokens,
];

pub const OPENAI_CHAT_USAGE_PATHS: [(UsageType, &[&str]); 8] = [
    (UsageType::PromptTextTokens, &["prompt_tokens"]),
    (
        UsageType::PromptCachedTokens,
        &[
            "prompt_tokens_details.cached_tokens",
            "cache_read_input_tokens",
        ],
    ),
    (
        UsageType::PromptCacheWriteTokens,
        &[
            "prompt_tokens_details.cache_write_tokens",
            "prompt_tokens_details.cache_creation_input_tokens",
            "cache_creation_input_tokens",
        ],
    ),
    (
        UsageType::PromptAudioTokens,
        &["prompt_tokens_details.audio_tokens"],
    ),
    (
        UsageType::PromptImageTokens,
        &["prompt_tokens_details.image_tokens"],
    ),
    (UsageType::CompletionTextTokens, &["completion_tokens"]),
    (
        UsageType::CompletionReasoningTokens,
        &["completion_tokens_details.reasoning_tokens"],
    ),
    (
        UsageType::CompletionAudioTokens,
        &["completion_tokens_details.audio_tokens"],
    ),
];

pub const OPENAI_EMBEDDING_USAGE_PATHS: [(UsageType, &[&str]); 1] =
    [(UsageType::PromptTextTokens, &["prompt_tokens"])];

pub const PROVIDER_BILLING_HEADERS: [(&str, &str); 2] = [
    ("units", PROVIDER_BILLING_UNITS_HEADER),
    ("unitCost", PROVIDER_BILLING_UNIT_COST_HEADER),
];

pub fn openai_chat_usage_paths(kind: UsageType) -> Option<&'static [&'static str]> {
    OPENAI_CHAT_USAGE_PATHS
        .iter()
        .find(|(candidate, _)| *candidate == kind)
        .map(|(_, paths)| *paths)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImageUsageDetails {
    #[serde(with = "decimal_serde")]
    pub text_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub image_tokens: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAIImageUsage {
    #[serde(with = "decimal_serde")]
    pub input_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub output_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub total_tokens: Decimal,
    pub input_tokens_details: ImageUsageDetails,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAIEmbeddingUsage {
    #[serde(with = "decimal_serde")]
    pub prompt_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub total_tokens: Decimal,
}

fn is_token_count(value: Decimal) -> bool {
    value >= Decimal::ZERO
        && value == value.trunc()
        && value <= Decimal::from(9_007_199_254_740_991u64)
}

pub fn get_openai_embedding_usage(value: &Value) -> Option<OpenAIEmbeddingUsage> {
    let usage = value.get("usage")?;
    if !usage.is_object() {
        return None;
    }
    let prompt_tokens = decimal_from_json(usage.get("prompt_tokens")?)?;
    let total_tokens = decimal_from_json(usage.get("total_tokens")?)?;
    if !is_token_count(prompt_tokens)
        || !is_token_count(total_tokens)
        || total_tokens != prompt_tokens
    {
        return None;
    }
    Some(OpenAIEmbeddingUsage {
        prompt_tokens,
        total_tokens,
    })
}

pub fn get_openai_image_usage(value: &Value) -> Option<OpenAIImageUsage> {
    let usage = value.get("usage")?;
    if !usage.is_object() {
        return None;
    }
    let details = usage.get("input_tokens_details")?;
    if !details.is_object() {
        return None;
    }
    let input_tokens = decimal_from_json(usage.get("input_tokens")?)?;
    let output_tokens = decimal_from_json(usage.get("output_tokens")?)?;
    let total_tokens = decimal_from_json(usage.get("total_tokens")?)?;
    let text_tokens = decimal_from_json(details.get("text_tokens")?)?;
    let image_tokens = decimal_from_json(details.get("image_tokens")?)?;
    if !is_token_count(input_tokens)
        || !is_token_count(output_tokens)
        || !is_token_count(total_tokens)
        || !is_token_count(text_tokens)
        || !is_token_count(image_tokens)
        || input_tokens != text_tokens + image_tokens
        || total_tokens != input_tokens + output_tokens
    {
        return None;
    }
    Some(OpenAIImageUsage {
        input_tokens,
        output_tokens,
        total_tokens,
        input_tokens_details: ImageUsageDetails {
            text_tokens,
            image_tokens,
        },
    })
}

pub fn usage_to_openai_image_usage(usage: &Usage) -> OpenAIImageUsage {
    let input_text_tokens = usage.prompt_text_tokens.unwrap_or(Decimal::ZERO)
        + usage.prompt_cached_tokens.unwrap_or(Decimal::ZERO)
        + usage.prompt_cache_write_tokens.unwrap_or(Decimal::ZERO);
    let input_image_tokens = usage.prompt_image_tokens.unwrap_or(Decimal::ZERO);
    let input_tokens = input_text_tokens + input_image_tokens;
    let output_tokens = usage.completion_text_tokens.unwrap_or(Decimal::ZERO)
        + usage.completion_image_tokens.unwrap_or(Decimal::ZERO);
    OpenAIImageUsage {
        input_tokens,
        output_tokens,
        total_tokens: input_tokens + output_tokens,
        input_tokens_details: ImageUsageDetails {
            text_tokens: input_text_tokens,
            image_tokens: input_image_tokens,
        },
    }
}

pub fn openai_image_usage_to_usage(usage: &OpenAIImageUsage) -> Usage {
    RateSheet::from_pairs(vec![
        (
            UsageType::PromptTextTokens,
            usage.input_tokens_details.text_tokens,
        ),
        (
            UsageType::PromptImageTokens,
            usage.input_tokens_details.image_tokens,
        ),
        (UsageType::CompletionImageTokens, usage.output_tokens),
    ])
}

pub fn has_explicit_prompt_cache_hit(usage: &Value) -> bool {
    if !usage.is_object() {
        return false;
    }
    for key in ["prompt_tokens_details", "input_tokens_details"] {
        if usage
            .get(key)
            .and_then(|details| details.get("cache_type"))
            .and_then(Value::as_str)
            == Some("ephemeral")
        {
            return true;
        }
    }
    usage
        .get("x_details")
        .and_then(Value::as_array)
        .is_some_and(|details| details.iter().any(has_explicit_prompt_cache_hit))
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PromptTokensDetails {
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cached_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_write_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_creation_input_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub audio_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub image_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub video_tokens: Option<Decimal>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CompletionTokensDetails {
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub reasoning_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub audio_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub image_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub accepted_prediction_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub rejected_prediction_tokens: Option<Decimal>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OpenAIUsage {
    #[serde(with = "decimal_serde")]
    pub prompt_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub completion_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub total_tokens: Decimal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_tokens_details: Option<PromptTokensDetails>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cached_input_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_read_input_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub cache_creation_input_tokens: Option<Decimal>,
    #[serde(
        default,
        with = "decimal_serde::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub reasoning_tokens: Option<Decimal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_tokens_details: Option<CompletionTokensDetails>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesUsage {
    #[serde(with = "decimal_serde")]
    pub input_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub output_tokens: Decimal,
    #[serde(with = "decimal_serde")]
    pub total_tokens: Decimal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens_details: Option<PromptTokensDetails>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens_details: Option<CompletionTokensDetails>,
}

fn or_nonzero(values: impl IntoIterator<Item = Option<Decimal>>) -> Decimal {
    for value in values.into_iter().flatten() {
        if !value.is_zero() {
            return value;
        }
    }
    Decimal::ZERO
}

fn nullish_first(values: impl IntoIterator<Item = Option<Decimal>>) -> Decimal {
    for value in values.into_iter().flatten() {
        return value;
    }
    Decimal::ZERO
}

fn sum_tokens(tokens: &[Decimal]) -> Decimal {
    tokens.iter().copied().sum()
}

fn cap_details_to_total(total: Decimal, details: &[Decimal]) -> Vec<Decimal> {
    let mut remaining = total;
    details
        .iter()
        .map(|token| {
            let capped = if *token < remaining {
                *token
            } else {
                remaining
            };
            remaining -= capped;
            capped
        })
        .collect()
}

fn detect_usage_convention(
    usage: &OpenAIUsage,
    prompt_detail_tokens: Decimal,
    completion_detail_tokens: Decimal,
    completion_reasoning_tokens: Decimal,
) -> (bool, bool) {
    let top_level_total = usage.prompt_tokens + usage.completion_tokens;
    let additive_details = usage.total_tokens - top_level_total;
    if additive_details <= Decimal::ZERO {
        return (false, false);
    }
    if additive_details == prompt_detail_tokens + completion_detail_tokens {
        return (
            prompt_detail_tokens > Decimal::ZERO,
            completion_detail_tokens > Decimal::ZERO,
        );
    }
    if completion_reasoning_tokens > Decimal::ZERO
        && additive_details == completion_reasoning_tokens
    {
        return (false, true);
    }
    let prompt_only = additive_details == prompt_detail_tokens
        && prompt_detail_tokens != completion_detail_tokens;
    let completion_only = additive_details == completion_detail_tokens
        && prompt_detail_tokens != completion_detail_tokens;
    (prompt_only, completion_only)
}

pub fn openai_usage_to_usage(usage: &OpenAIUsage) -> Usage {
    let prompt_details = usage.prompt_tokens_details.as_ref();
    let completion_details = usage.completion_tokens_details.as_ref();
    let prompt_cached_tokens = or_nonzero([
        prompt_details.and_then(|details| details.cached_tokens),
        usage.cached_input_tokens,
        usage.cache_read_input_tokens,
    ]);
    let prompt_cache_write_tokens = nullish_first([
        prompt_details.and_then(|details| details.cache_write_tokens),
        prompt_details.and_then(|details| details.cache_creation_input_tokens),
        usage.cache_creation_input_tokens,
    ]);
    let prompt_audio_tokens = or_nonzero([prompt_details.and_then(|details| details.audio_tokens)]);
    let prompt_image_tokens = or_nonzero([prompt_details.and_then(|details| details.image_tokens)]);
    let prompt_video_tokens = or_nonzero([prompt_details.and_then(|details| details.video_tokens)]);
    let raw_completion_reasoning_tokens = or_nonzero([
        completion_details.and_then(|details| details.reasoning_tokens),
        usage.reasoning_tokens,
    ]);
    let completion_audio_tokens =
        or_nonzero([completion_details.and_then(|details| details.audio_tokens)]);
    let completion_image_tokens =
        or_nonzero([completion_details.and_then(|details| details.image_tokens)]);
    let prompt_detail_values = [
        prompt_cached_tokens,
        prompt_cache_write_tokens,
        prompt_audio_tokens,
        prompt_image_tokens,
        prompt_video_tokens,
    ];
    let completion_detail_values = [
        completion_audio_tokens,
        completion_image_tokens,
        raw_completion_reasoning_tokens,
    ];
    let prompt_detail_tokens = sum_tokens(&prompt_detail_values);
    let completion_detail_tokens = sum_tokens(&completion_detail_values);
    let (prompt_additive, completion_additive) = detect_usage_convention(
        usage,
        prompt_detail_tokens,
        completion_detail_tokens,
        raw_completion_reasoning_tokens,
    );
    let capped_prompt = if prompt_additive {
        prompt_detail_values.to_vec()
    } else {
        cap_details_to_total(usage.prompt_tokens, &prompt_detail_values)
    };
    let capped_completion = if completion_additive {
        completion_detail_values.to_vec()
    } else {
        cap_details_to_total(usage.completion_tokens, &completion_detail_values)
    };
    let prompt_text_tokens = if prompt_additive {
        usage.prompt_tokens
    } else {
        usage.prompt_tokens - sum_tokens(&capped_prompt)
    };
    let completion_text_tokens = if completion_additive {
        usage.completion_tokens
    } else {
        usage.completion_tokens - sum_tokens(&capped_completion)
    };
    RateSheet::from_pairs(vec![
        (UsageType::PromptTextTokens, prompt_text_tokens),
        (UsageType::PromptCachedTokens, capped_prompt[0]),
        (UsageType::PromptCacheWriteTokens, capped_prompt[1]),
        (UsageType::PromptAudioTokens, capped_prompt[2]),
        (UsageType::PromptImageTokens, capped_prompt[3]),
        (UsageType::PromptVideoTokens, capped_prompt[4]),
        (UsageType::CompletionTextTokens, completion_text_tokens),
        (UsageType::CompletionAudioTokens, capped_completion[0]),
        (UsageType::CompletionImageTokens, capped_completion[1]),
        (UsageType::CompletionReasoningTokens, capped_completion[2]),
    ])
}

pub fn responses_usage_to_usage(usage: &ResponsesUsage) -> Usage {
    openai_usage_to_usage(&OpenAIUsage {
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        prompt_tokens_details: usage.input_tokens_details.clone(),
        completion_tokens_details: usage.output_tokens_details.clone(),
        ..Default::default()
    })
}

pub fn build_usage_headers(model_used: &str, usage: Option<&Usage>) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::from([(MODEL_USED_HEADER.to_string(), model_used.to_string())]);
    let Some(usage) = usage else {
        headers.insert(USAGE_MISSING_HEADER.to_string(), "true".to_string());
        return headers;
    };
    for (kind, header) in USAGE_TYPE_HEADERS {
        if let Some(value) = usage.get(kind) {
            if value > Decimal::ZERO {
                headers.insert(header.to_string(), value.to_string());
            }
        }
    }
    headers
}

pub fn parse_usage_headers(headers: &BTreeMap<String, String>) -> Usage {
    let mut usage = Vec::new();
    for (kind, header) in USAGE_TYPE_HEADERS {
        if let Some(value) = headers.get(header).filter(|value| !value.is_empty()) {
            if let Ok(number) =
                Decimal::from_str(value).or_else(|_| Decimal::from_scientific(value))
            {
                usage.push((kind, number));
            }
        }
    }
    RateSheet::from_pairs(usage)
}

pub fn create_audio_token_usage(completion_audio_tokens: Decimal) -> Usage {
    RateSheet::from_pairs(vec![(
        UsageType::CompletionAudioTokens,
        completion_audio_tokens,
    )])
}

pub fn create_audio_seconds_usage(prompt_audio_seconds: Decimal) -> Usage {
    RateSheet::from_pairs(vec![(UsageType::PromptAudioSeconds, prompt_audio_seconds)])
}

pub fn create_completion_audio_seconds_usage(completion_audio_seconds: Decimal) -> Usage {
    RateSheet::from_pairs(vec![(
        UsageType::CompletionAudioSeconds,
        completion_audio_seconds,
    )])
}
