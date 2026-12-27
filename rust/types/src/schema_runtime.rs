use std::collections::BTreeMap;

use serde_json::Value;

use crate::generation_event::{
    GenerationEventContentFilterParams, GenerationEventPriceParams, GenerationEventUsageParams,
};
use crate::openapi::chat::{ChatCompletionMessageToolCall, ExtraContent};
use crate::openapi::chat_response::{
    ContentFilterResult, ContentFilterSeverity, ContentFilterSeverityResult,
};
use crate::registry::UsageType::{
    CompletionAudioSeconds, CompletionAudioTokens, CompletionImageTokens,
    CompletionReasoningTokens, CompletionTextTokens, CompletionVideoSeconds, CompletionVideoTokens,
    PromptAudioSeconds, PromptAudioTokens, PromptCacheWriteTokens, PromptCachedTokens,
    PromptImageTokens, PromptTextTokens, PromptVideoSeconds, PromptVideoTokens,
};
use crate::registry::{effective_rates, js_nullish, js_or_zero, PriceDefinition, Usage};
use crate::response_function_items::{
    ItemStatus, ResponseFunctionCall, ResponseFunctionCallOutput,
};
use crate::{Field, JsonObject, ValidationError};

fn or_zero(value: Option<&Field<f64>>) -> f64 {
    value.map(js_or_zero).unwrap_or(0.0)
}

fn nullish_or_else(first: Option<&Field<f64>>, second: Option<&Field<f64>>) -> f64 {
    first
        .and_then(js_nullish)
        .or_else(|| second.and_then(js_nullish))
        .unwrap_or(0.0)
}

pub fn price_to_event_params(
    price_definition: Option<&PriceDefinition>,
) -> GenerationEventPriceParams {
    let billed = price_definition.map(effective_rates);
    let price = |kind| price_definition.map(|rates| rates.field(kind));
    let billed_price = |kind| billed.as_ref().map(|rates| rates.field(kind));
    GenerationEventPriceParams {
        token_price_prompt_text: or_zero(price(PromptTextTokens)),
        token_price_prompt_cached: or_zero(billed_price(PromptCachedTokens)),
        token_price_prompt_cache_write: or_zero(billed_price(PromptCacheWriteTokens)),
        token_price_prompt_audio: or_zero(price(PromptAudioTokens)),
        token_price_prompt_audio_seconds: or_zero(price(PromptAudioSeconds)),
        token_price_prompt_video_seconds: or_zero(price(PromptVideoSeconds)),
        token_price_prompt_image: nullish_or_else(
            price(PromptImageTokens),
            price(PromptTextTokens),
        ),
        token_price_prompt_video: or_zero(price(PromptVideoTokens)),
        token_price_completion_text: or_zero(price(CompletionTextTokens)),
        token_price_completion_reasoning: nullish_or_else(
            price(CompletionReasoningTokens),
            price(CompletionTextTokens),
        ),
        token_price_completion_audio: or_zero(price(CompletionAudioTokens)),
        token_price_completion_audio_seconds: or_zero(price(CompletionAudioSeconds)),
        token_price_completion_image: or_zero(price(CompletionImageTokens)),
        token_price_completion_video_seconds: or_zero(price(CompletionVideoSeconds)),
        token_price_completion_video_tokens: or_zero(price(CompletionVideoTokens)),
    }
}

pub fn usage_to_event_params(usage: Option<&Usage>) -> GenerationEventUsageParams {
    let value = |kind| usage.map(|usage| usage.field(kind));
    GenerationEventUsageParams {
        token_count_prompt_text: or_zero(value(PromptTextTokens)),
        token_count_prompt_cached: or_zero(value(PromptCachedTokens)),
        token_count_prompt_cache_write: or_zero(value(PromptCacheWriteTokens)),
        token_count_prompt_audio: or_zero(value(PromptAudioTokens)),
        token_count_prompt_image: or_zero(value(PromptImageTokens)),
        token_count_prompt_video: or_zero(value(PromptVideoTokens)),
        token_count_completion_text: or_zero(value(CompletionTextTokens)),
        token_count_completion_reasoning: or_zero(value(CompletionReasoningTokens)),
        token_count_completion_audio: or_zero(value(CompletionAudioTokens)),
        token_count_completion_image: or_zero(value(CompletionImageTokens)),
        token_count_completion_video_seconds: or_zero(value(CompletionVideoSeconds)),
        token_count_completion_video_tokens: or_zero(value(CompletionVideoTokens)),
        token_count_prompt_audio_seconds: or_zero(value(PromptAudioSeconds)),
        token_count_prompt_video_seconds: or_zero(value(PromptVideoSeconds)),
        token_count_completion_audio_seconds: or_zero(value(CompletionAudioSeconds)),
    }
}

fn severity_name(severity: ContentFilterSeverity) -> &'static str {
    match severity {
        ContentFilterSeverity::Safe => "safe",
        ContentFilterSeverity::Low => "low",
        ContentFilterSeverity::Medium => "medium",
        ContentFilterSeverity::High => "high",
    }
}

fn severity_field(result: &Option<ContentFilterSeverityResult>) -> Option<String> {
    result
        .as_ref()
        .map(|result| severity_name(result.severity).to_owned())
}

pub fn content_filter_results_to_event_params(
    prompt_filter_results: &ContentFilterResult,
    completion_filter_results: &ContentFilterResult,
) -> GenerationEventContentFilterParams {
    GenerationEventContentFilterParams {
        moderation_prompt_hate_severity: severity_field(&prompt_filter_results.hate),
        moderation_prompt_self_harm_severity: severity_field(&prompt_filter_results.self_harm),
        moderation_prompt_sexual_severity: severity_field(&prompt_filter_results.sexual),
        moderation_prompt_violence_severity: severity_field(&prompt_filter_results.violence),
        moderation_prompt_jailbreak_detected: prompt_filter_results
            .jailbreak
            .as_ref()
            .map(|result| result.detected),
        moderation_completion_hate_severity: severity_field(&completion_filter_results.hate),
        moderation_completion_self_harm_severity: severity_field(
            &completion_filter_results.self_harm,
        ),
        moderation_completion_sexual_severity: severity_field(&completion_filter_results.sexual),
        moderation_completion_violence_severity: severity_field(
            &completion_filter_results.violence,
        ),
        moderation_completion_protected_material_text_detected: completion_filter_results
            .protected_material_text
            .as_ref()
            .map(|result| result.detected),
        moderation_completion_protected_material_code_detected: completion_filter_results
            .protected_material_code
            .as_ref()
            .map(|result| result.detected),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompletedFunctionCalls {
    pub calls: BTreeMap<String, ResponseFunctionCall>,
    pub results: BTreeMap<String, ResponseFunctionCallOutput>,
}

pub fn completed_function_calls(
    output: &[JsonObject],
) -> Result<CompletedFunctionCalls, ValidationError> {
    let mut calls = BTreeMap::new();
    let mut results = BTreeMap::new();
    for item in output {
        match item.get("type").and_then(Value::as_str) {
            Some("function_call") => {
                let call: ResponseFunctionCall =
                    serde_json::from_value(Value::Object(item.clone()))
                        .map_err(|error| ValidationError::new(error.to_string()))?;
                call.validate()?;
                if calls.contains_key(&call.call_id) {
                    return Err(ValidationError::new("Duplicate function call"));
                }
                calls.insert(call.call_id.clone(), call);
            }
            Some("function_call_output") => {
                let result: ResponseFunctionCallOutput =
                    serde_json::from_value(Value::Object(item.clone()))
                        .map_err(|error| ValidationError::new(error.to_string()))?;
                result.validate()?;
                if matches!(result.status, Some(status) if status != ItemStatus::Completed) {
                    return Err(ValidationError::new("Incomplete function result"));
                }
                if results.contains_key(&result.call_id) {
                    return Err(ValidationError::new("Duplicate function result"));
                }
                results.insert(result.call_id.clone(), result);
            }
            _ => {}
        }
    }
    for call_id in results.keys() {
        let call = calls.get(call_id);
        if call.map_or(
            true,
            |call| matches!(call.status, Some(status) if status != ItemStatus::Completed),
        ) {
            return Err(ValidationError::new(
                "Function result has no completed matching call",
            ));
        }
    }
    Ok(CompletedFunctionCalls { calls, results })
}

/// Apply the tool-call schema transform to an already typed value. Malformed
/// `extra_content` is ignored by the parser below; here it simply contributes
/// no signature. The transform always removes `extra_content` from the result.
pub fn transform_chat_completion_tool_call(
    call: &ChatCompletionMessageToolCall,
) -> ChatCompletionMessageToolCall {
    let mut result = call.clone();
    let extra_signature: Option<String> = match &call.extra_content {
        Field::Value(extra) => extra
            .google
            .as_ref()
            .and_then(|google| google.thought_signature.clone()),
        Field::Undefined | Field::Null => None,
    };
    let candidate = result
        .function
        .thought_signature
        .clone()
        .or(extra_signature);
    if let Some(signature) = candidate {
        // The TypeScript transform uses a truthiness check after `??`.
        if !signature.is_empty() {
            result.function.thought_signature = Some(signature);
        }
    }
    result.extra_content = Field::Undefined;
    result
}

/// Parse and transform one raw tool call. Invalid `extra_content` is caught and
/// discarded, while malformed required call fields remain errors.
pub fn parse_chat_completion_tool_call(
    mut value: JsonObject,
) -> Result<ChatCompletionMessageToolCall, ValidationError> {
    let extra = value.remove("extra_content");
    let mut call: ChatCompletionMessageToolCall = serde_json::from_value(Value::Object(value))
        .map_err(|error| ValidationError::new(error.to_string()))?;
    call.extra_content = match extra {
        Some(value) => serde_json::from_value::<ExtraContent>(value)
            .map(Field::Value)
            .unwrap_or(Field::Undefined),
        None => Field::Undefined,
    };
    Ok(transform_chat_completion_tool_call(&call))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::openapi::chat_response::{ContentFilterDetectedResult, ContentFilterSeverityResult};
    use crate::registry::PriceDefinition;

    fn object(value: Value) -> JsonObject {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn price_conversion_applies_effective_rates_and_nullish_fallbacks() {
        let rates = PriceDefinition {
            prompt_text_tokens: Field::Value(2.0),
            prompt_cached_tokens: Field::Undefined,
            prompt_cache_write_tokens: Field::Value(0.0),
            prompt_image_tokens: Field::Null,
            completion_text_tokens: Field::Value(3.0),
            ..Default::default()
        };
        let params = price_to_event_params(Some(&rates));
        assert_eq!(params.token_price_prompt_cached, 2.0);
        assert_eq!(params.token_price_prompt_cache_write, 0.0);
        assert_eq!(params.token_price_prompt_image, 2.0);
        assert_eq!(params.token_price_completion_reasoning, 3.0);
        assert_eq!(params.token_price_prompt_audio, 0.0);
        assert_eq!(price_to_event_params(None).token_price_prompt_text, 0.0);
    }

    #[test]
    fn usage_conversion_defaults_every_missing_metric_to_zero() {
        let usage = Usage {
            prompt_text_tokens: Field::Value(4.0),
            prompt_audio_seconds: Field::Value(1.5),
            ..Default::default()
        };
        let params = usage_to_event_params(Some(&usage));
        assert_eq!(params.token_count_prompt_text, 4.0);
        assert_eq!(params.token_count_prompt_audio_seconds, 1.5);
        assert_eq!(params.token_count_completion_text, 0.0);
        assert_eq!(usage_to_event_params(None).token_count_prompt_text, 0.0);
    }

    #[test]
    fn moderation_conversion_uses_wire_severity_names() {
        let prompt = ContentFilterResult {
            hate: Some(ContentFilterSeverityResult {
                filtered: true,
                severity: ContentFilterSeverity::High,
            }),
            jailbreak: Some(ContentFilterDetectedResult {
                filtered: true,
                detected: true,
            }),
            ..Default::default()
        };
        let completion = ContentFilterResult {
            protected_material_text: Some(ContentFilterDetectedResult {
                filtered: true,
                detected: false,
            }),
            ..Default::default()
        };
        let params = content_filter_results_to_event_params(&prompt, &completion);
        assert_eq!(
            params.moderation_prompt_hate_severity.as_deref(),
            Some("high")
        );
        assert_eq!(params.moderation_prompt_jailbreak_detected, Some(true));
        assert_eq!(
            params.moderation_completion_protected_material_text_detected,
            Some(false)
        );
        assert!(params.moderation_completion_hate_severity.is_none());
    }

    #[test]
    fn completed_function_calls_matches_and_ignores_other_items() {
        let output: Vec<JsonObject> = serde_json::from_str(
            r#"[
                {"type":"function_call","call_id":"c1","name":"f","arguments":"{}","status":"completed"},
                {"type":"function_call_output","call_id":"c1","output":"ok","status":"completed"},
                {"type":"response.output_text.delta","delta":"ignored"}
            ]"#,
        )
        .unwrap();
        let completed = completed_function_calls(&output).unwrap();
        assert_eq!(completed.calls.len(), 1);
        assert_eq!(completed.results.len(), 1);
        assert_eq!(completed.results["c1"].text(), "ok");
    }

    #[test]
    fn completed_function_calls_rejects_duplicates_and_incomplete_matches() {
        let duplicate: Vec<JsonObject> = serde_json::from_str(
            r#"[
                {"type":"function_call","call_id":"c1","name":"f","arguments":"{}"},
                {"type":"function_call","call_id":"c1","name":"g","arguments":"{}"}
            ]"#,
        )
        .unwrap();
        assert!(completed_function_calls(&duplicate).is_err());
        let incomplete: Vec<JsonObject> = serde_json::from_str(
            r#"[{"type":"function_call_output","call_id":"missing","output":"x","status":"in_progress"}]"#,
        )
        .unwrap();
        assert!(completed_function_calls(&incomplete).is_err());
    }

    #[test]
    fn tool_call_transform_promotes_signature_and_catches_bad_extra_content() {
        let call = parse_chat_completion_tool_call(object(json!({
            "type": "function",
            "id": "call-1",
            "function": {"name": "f", "arguments": "{}"},
            "extra_content": {"google": {"thought_signature": "sig"}}
        })))
        .unwrap();
        assert_eq!(call.function.thought_signature.as_deref(), Some("sig"));
        assert!(call.extra_content.is_undefined());
        let json = serde_json::to_value(call).unwrap();
        assert!(json.get("extra_content").is_none());
        assert_eq!(json["function"]["thought_signature"], "sig");

        let malformed = parse_chat_completion_tool_call(object(json!({
            "type": "function",
            "id": "call-1",
            "function": {"name": "f", "arguments": "{}"},
            "extra_content": "not-an-object"
        })))
        .unwrap();
        assert!(malformed.function.thought_signature.is_none());
    }

    #[test]
    fn tool_call_transform_preserves_empty_existing_signature() {
        let call = parse_chat_completion_tool_call(object(json!({
            "type": "function",
            "id": "call-1",
            "function": {"name": "f", "arguments": "{}", "thought_signature": ""},
            "extra_content": {"google": {"thought_signature": "replacement"}}
        })))
        .unwrap();
        assert_eq!(call.function.thought_signature.as_deref(), Some(""));
    }
}
