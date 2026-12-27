use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Usage, UsageType};
use crate::{Field, ValidationError, ValidationResult};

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
    pub text_tokens: f64,
    pub image_tokens: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAIImageUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub total_tokens: f64,
    pub input_tokens_details: ImageUsageDetails,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAIEmbeddingUsage {
    pub prompt_tokens: f64,
    pub total_tokens: f64,
}

fn is_token_count(value: f64) -> bool {
    value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= 9_007_199_254_740_991.0
}

fn json_number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

pub fn get_openai_embedding_usage(value: &Value) -> Option<OpenAIEmbeddingUsage> {
    let usage = value.get("usage")?;
    if !usage.is_object() {
        return None;
    }
    let prompt_tokens = json_number(usage.get("prompt_tokens")?)?;
    let total_tokens = json_number(usage.get("total_tokens")?)?;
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
    let input_tokens = json_number(usage.get("input_tokens")?)?;
    let output_tokens = json_number(usage.get("output_tokens")?)?;
    let total_tokens = json_number(usage.get("total_tokens")?)?;
    let text_tokens = json_number(details.get("text_tokens")?)?;
    let image_tokens = json_number(details.get("image_tokens")?)?;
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

fn nullish_or_zero(value: &Field<f64>) -> f64 {
    match value {
        Field::Value(number) => *number,
        Field::Undefined | Field::Null => 0.0,
    }
}

pub fn usage_to_openai_image_usage(usage: &Usage) -> OpenAIImageUsage {
    let input_text_tokens = nullish_or_zero(&usage.prompt_text_tokens)
        + nullish_or_zero(&usage.prompt_cached_tokens)
        + nullish_or_zero(&usage.prompt_cache_write_tokens);
    let input_image_tokens = nullish_or_zero(&usage.prompt_image_tokens);
    let input_tokens = input_text_tokens + input_image_tokens;
    let output_tokens = nullish_or_zero(&usage.completion_text_tokens)
        + nullish_or_zero(&usage.completion_image_tokens);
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
    let mut result = Usage::default();
    result.prompt_text_tokens = Field::Value(usage.input_tokens_details.text_tokens);
    result.prompt_image_tokens = Field::Value(usage.input_tokens_details.image_tokens);
    result.completion_image_tokens = Field::Value(usage.output_tokens);
    result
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
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_write_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_creation_input_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub video_tokens: Field<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CompletionTokensDetails {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub audio_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub accepted_prediction_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub rejected_prediction_tokens: Field<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OpenAIUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    pub total_tokens: f64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub prompt_tokens_details: Field<PromptTokensDetails>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cached_input_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_read_input_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub cache_creation_input_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reasoning_tokens: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub completion_tokens_details: Field<CompletionTokensDetails>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub total_tokens: f64,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_tokens_details: Field<PromptTokensDetails>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_tokens_details: Field<CompletionTokensDetails>,
}

fn or_nonzero(values: impl IntoIterator<Item = Field<f64>>) -> f64 {
    for value in values {
        if let Field::Value(number) = value {
            if number != 0.0 && !number.is_nan() {
                return number;
            }
        }
    }
    0.0
}

fn nullish_first(values: impl IntoIterator<Item = Field<f64>>) -> f64 {
    for value in values {
        if let Field::Value(number) = value {
            return number;
        }
    }
    0.0
}

fn detail_field(
    details: &Field<PromptTokensDetails>,
    select: impl Fn(&PromptTokensDetails) -> &Field<f64>,
) -> Field<f64> {
    match details {
        Field::Value(details) => select(details).clone(),
        Field::Undefined | Field::Null => Field::Undefined,
    }
}

fn completion_detail_field(
    details: &Field<CompletionTokensDetails>,
    select: impl Fn(&CompletionTokensDetails) -> &Field<f64>,
) -> Field<f64> {
    match details {
        Field::Value(details) => select(details).clone(),
        Field::Undefined | Field::Null => Field::Undefined,
    }
}

fn sum_tokens(tokens: &[f64]) -> f64 {
    tokens.iter().sum()
}

fn cap_details_to_total(total: f64, details: &[f64]) -> Vec<f64> {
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
    prompt_detail_tokens: f64,
    completion_detail_tokens: f64,
    completion_reasoning_tokens: f64,
) -> (bool, bool) {
    let top_level_total = usage.prompt_tokens + usage.completion_tokens;
    let additive_details = usage.total_tokens - top_level_total;
    if additive_details <= 0.0 {
        return (false, false);
    }
    if additive_details == prompt_detail_tokens + completion_detail_tokens {
        return (prompt_detail_tokens > 0.0, completion_detail_tokens > 0.0);
    }
    if completion_reasoning_tokens > 0.0 && additive_details == completion_reasoning_tokens {
        return (false, true);
    }
    let prompt_only = additive_details == prompt_detail_tokens
        && prompt_detail_tokens != completion_detail_tokens;
    let completion_only = additive_details == completion_detail_tokens
        && prompt_detail_tokens != completion_detail_tokens;
    (prompt_only, completion_only)
}

pub fn openai_usage_to_usage(usage: &OpenAIUsage) -> Usage {
    let prompt_details = &usage.prompt_tokens_details;
    let completion_details = &usage.completion_tokens_details;
    let prompt_cached_tokens = or_nonzero([
        detail_field(prompt_details, |details| &details.cached_tokens),
        usage.cached_input_tokens.clone(),
        usage.cache_read_input_tokens.clone(),
    ]);
    let prompt_cache_write_tokens = nullish_first([
        detail_field(prompt_details, |details| &details.cache_write_tokens),
        detail_field(prompt_details, |details| {
            &details.cache_creation_input_tokens
        }),
        usage.cache_creation_input_tokens.clone(),
    ]);
    let prompt_audio_tokens = or_nonzero([detail_field(prompt_details, |details| {
        &details.audio_tokens
    })]);
    let prompt_image_tokens = or_nonzero([detail_field(prompt_details, |details| {
        &details.image_tokens
    })]);
    let prompt_video_tokens = or_nonzero([detail_field(prompt_details, |details| {
        &details.video_tokens
    })]);
    let raw_completion_reasoning_tokens = or_nonzero([
        completion_detail_field(completion_details, |details| &details.reasoning_tokens),
        usage.reasoning_tokens.clone(),
    ]);
    let completion_audio_tokens =
        or_nonzero([completion_detail_field(completion_details, |details| {
            &details.audio_tokens
        })]);
    let completion_image_tokens =
        or_nonzero([completion_detail_field(completion_details, |details| {
            &details.image_tokens
        })]);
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
    let mut result = Usage::default();
    result.prompt_text_tokens = Field::Value(prompt_text_tokens);
    result.prompt_cached_tokens = Field::Value(capped_prompt[0]);
    result.prompt_cache_write_tokens = Field::Value(capped_prompt[1]);
    result.prompt_audio_tokens = Field::Value(capped_prompt[2]);
    result.prompt_image_tokens = Field::Value(capped_prompt[3]);
    result.prompt_video_tokens = Field::Value(capped_prompt[4]);
    result.completion_text_tokens = Field::Value(completion_text_tokens);
    result.completion_audio_tokens = Field::Value(capped_completion[0]);
    result.completion_image_tokens = Field::Value(capped_completion[1]);
    result.completion_reasoning_tokens = Field::Value(capped_completion[2]);
    result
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

fn js_number_to_string(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }
    value.to_string()
}

pub fn build_usage_headers(model_used: &str, usage: Option<&Usage>) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::from([(MODEL_USED_HEADER.to_string(), model_used.to_string())]);
    let Some(usage) = usage else {
        headers.insert(USAGE_MISSING_HEADER.to_string(), "true".to_string());
        return headers;
    };
    for (kind, header) in USAGE_TYPE_HEADERS {
        if let Field::Value(value) = usage.field(kind) {
            if *value > 0.0 && !value.is_nan() {
                headers.insert(header.to_string(), js_number_to_string(*value));
            }
        }
    }
    usage.validate().ok();
    headers
}

fn parse_js_number(value: &str) -> f64 {
    let value = value.trim();
    if value.is_empty() {
        return 0.0;
    }
    match value {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    value.parse::<f64>().unwrap_or(f64::NAN)
}

pub fn parse_usage_headers(headers: &BTreeMap<String, String>) -> Usage {
    let mut usage = Usage::default();
    for (kind, header) in USAGE_TYPE_HEADERS {
        if let Some(value) = headers.get(header).filter(|value| !value.is_empty()) {
            *usage.field_mut(kind) = Field::Value(parse_js_number(value));
        }
    }
    usage
}

pub fn create_audio_token_usage(completion_audio_tokens: f64) -> Usage {
    let mut usage = Usage::default();
    usage.completion_audio_tokens = Field::Value(completion_audio_tokens);
    usage
}

pub fn create_audio_seconds_usage(prompt_audio_seconds: f64) -> Usage {
    let mut usage = Usage::default();
    usage.prompt_audio_seconds = Field::Value(prompt_audio_seconds);
    usage
}

pub fn create_completion_audio_seconds_usage(completion_audio_seconds: f64) -> Usage {
    let mut usage = Usage::default();
    usage.completion_audio_seconds = Field::Value(completion_audio_seconds);
    usage
}

pub fn validate_usage_headers(headers: &BTreeMap<String, String>) -> ValidationResult {
    for (_, header) in USAGE_TYPE_HEADERS {
        if let Some(value) = headers.get(header) {
            let number = parse_js_number(value);
            if !number.is_finite() {
                return Err(ValidationError::new(format!(
                    "Invalid numeric usage header: {header}"
                )));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_headers_round_trip_only_positive_values() {
        let mut usage = Usage::default();
        usage.prompt_text_tokens = Field::Value(12.0);
        usage.prompt_cached_tokens = Field::Value(0.0);
        usage.completion_audio_seconds = Field::Value(1.5);
        let headers = build_usage_headers("model", Some(&usage));
        assert_eq!(headers[MODEL_USED_HEADER], "model");
        assert_eq!(headers["x-usage-prompt-text-tokens"], "12");
        assert!(!headers.contains_key("x-usage-prompt-cached-tokens"));
        assert_eq!(headers["x-usage-completion-audio-seconds"], "1.5");
        let parsed = parse_usage_headers(&headers);
        assert_eq!(parsed.prompt_text_tokens, Field::Value(12.0));
        assert!(parsed.prompt_cached_tokens.is_undefined());
    }

    #[test]
    fn missing_usage_marks_the_header() {
        let headers = build_usage_headers("model", None);
        assert_eq!(headers[USAGE_MISSING_HEADER], "true");
    }

    #[test]
    fn openai_usage_caps_inclusive_details() {
        let usage = OpenAIUsage {
            prompt_tokens: 100.0,
            completion_tokens: 50.0,
            total_tokens: 150.0,
            prompt_tokens_details: Field::Value(PromptTokensDetails {
                cached_tokens: Field::Value(20.0),
                cache_write_tokens: Field::Value(10.0),
                ..Default::default()
            }),
            completion_tokens_details: Field::Value(CompletionTokensDetails {
                reasoning_tokens: Field::Value(5.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        let converted = openai_usage_to_usage(&usage);
        assert_eq!(converted.prompt_text_tokens, Field::Value(70.0));
        assert_eq!(converted.prompt_cached_tokens, Field::Value(20.0));
        assert_eq!(converted.completion_text_tokens, Field::Value(45.0));
        assert_eq!(converted.completion_reasoning_tokens, Field::Value(5.0));
    }

    #[test]
    fn openai_usage_detects_additive_reasoning() {
        let usage = OpenAIUsage {
            prompt_tokens: 100.0,
            completion_tokens: 50.0,
            total_tokens: 155.0,
            completion_tokens_details: Field::Value(CompletionTokensDetails {
                reasoning_tokens: Field::Value(5.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        let converted = openai_usage_to_usage(&usage);
        assert_eq!(converted.completion_text_tokens, Field::Value(50.0));
        assert_eq!(converted.completion_reasoning_tokens, Field::Value(5.0));
    }

    #[test]
    fn image_and_embedding_usage_validate_consistency() {
        let valid = serde_json::json!({
            "usage": {
                "input_tokens": 3,
                "output_tokens": 2,
                "total_tokens": 5,
                "input_tokens_details": {"text_tokens": 2, "image_tokens": 1}
            }
        });
        let image = get_openai_image_usage(&valid).unwrap();
        assert_eq!(image.input_tokens, 3.0);
        let converted = openai_image_usage_to_usage(&image);
        assert_eq!(converted.prompt_text_tokens, Field::Value(2.0));
        assert_eq!(converted.completion_image_tokens, Field::Value(2.0));
        let embedding = serde_json::json!({"usage": {"prompt_tokens": 4, "total_tokens": 4}});
        assert!(get_openai_embedding_usage(&embedding).is_some());
        let invalid = serde_json::json!({"usage": {"prompt_tokens": 4, "total_tokens": 5}});
        assert!(get_openai_embedding_usage(&invalid).is_none());
    }

    #[test]
    fn cache_hit_detection_recurses_through_responses_details() {
        let value = serde_json::json!({"x_details": [{"input_tokens_details": {"cache_type": "ephemeral"}}]});
        assert!(has_explicit_prompt_cache_hit(&value));
        assert!(!has_explicit_prompt_cache_hit(
            &serde_json::json!({"x_details": []})
        ));
    }
}
