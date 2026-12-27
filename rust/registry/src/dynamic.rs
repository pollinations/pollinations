use crate::registry::{
    cached_tokens, count_web_searches, decimal_from_json, long_context_above,
    long_context_at_least, match_resolution, output_events, reported_inference_port_cost,
    total_prompt_tokens, vercel_sonar_cost,
};
use crate::types::{DynamicCallback, PricingInput, StemVariation, Usage};
use rust_decimal::Decimal;
use serde_json::Value;
use std::collections::BTreeSet;
use std::str::FromStr;

fn parameter<'a>(callback: &'a DynamicCallback, key: &str) -> Option<&'a str> {
    callback.parameters.get(key).map(String::as_str)
}

fn decimal_parameter(callback: &DynamicCallback, key: &str, default: &str) -> Decimal {
    parameter(callback, key)
        .and_then(|value| Decimal::from_str(value).ok())
        .unwrap_or_else(|| Decimal::from_str(default).expect("valid decimal default"))
}

fn u64_parameter(callback: &DynamicCallback, key: &str) -> u64 {
    parameter(callback, key)
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
}

fn non_null<'a>(value: Option<&'a Value>) -> Option<&'a Value> {
    value.filter(|value| !value.is_null())
}

fn has_image(input: Option<&PricingInput>) -> bool {
    input.and_then(|input| input.has_image).unwrap_or(false)
}

fn has_reference_video(input: Option<&PricingInput>) -> bool {
    input
        .and_then(|input| input.has_reference_video)
        .unwrap_or(false)
}

fn has_references(input: Option<&PricingInput>) -> bool {
    input
        .and_then(|input| input.has_references)
        .unwrap_or(false)
}

fn has_explicit_cache_hit(input: Option<&PricingInput>) -> bool {
    input
        .and_then(|input| input.has_explicit_cache_hit)
        .unwrap_or(false)
}

fn has_prompt(input: Option<&PricingInput>) -> bool {
    input.and_then(|input| input.has_prompt).unwrap_or(false)
}

fn has_diarization(input: Option<&PricingInput>) -> bool {
    input
        .and_then(|input| input.has_diarization)
        .unwrap_or(false)
}

fn resolution(input: Option<&PricingInput>) -> Option<&str> {
    input?.resolution.as_deref()
}

fn quality(input: Option<&PricingInput>) -> Option<&str> {
    input?.quality.as_deref()
}

fn selected(value: Option<String>) -> Option<String> {
    value
}

pub(crate) fn select_variant(
    callback: &DynamicCallback,
    usage: &Usage,
    input: Option<&PricingInput>,
) -> Option<String> {
    let kind = callback.kind.as_str();
    match kind {
        "long_context_above" => {
            long_context_above(u64_parameter(callback, "minPromptTokens"), usage)
        }
        "long_context_at_least" => {
            long_context_at_least(u64_parameter(callback, "minPromptTokens"), usage)
        }
        "match_resolution" => {
            let resolutions: Vec<String> =
                serde_json::from_str(parameter(callback, "resolutions").unwrap_or("[]"))
                    .unwrap_or_default();
            match_resolution(&resolutions, input)
        }
        "qwen37_plus" => {
            let tier = long_context_above(256_000, usage);
            if !has_explicit_cache_hit(input) {
                return tier;
            }
            selected(Some(
                if tier.is_some() {
                    "long_context_explicit_cache"
                } else {
                    "explicit_cache"
                }
                .to_string(),
            ))
        }
        "explicit_cache" => has_explicit_cache_hit(input).then(|| "explicit_cache".to_string()),
        "qwen37_flash" => {
            let prompt_tokens = total_prompt_tokens(usage);
            let tier = if prompt_tokens > Decimal::from(256_000) {
                Some("context_256k")
            } else if prompt_tokens > Decimal::from(32_000) {
                Some("context_32k")
            } else {
                None
            };
            if !has_explicit_cache_hit(input) {
                return tier.map(str::to_string);
            }
            Some(
                match tier {
                    Some("context_256k") => "context_256k_explicit_cache",
                    Some("context_32k") => "context_32k_explicit_cache",
                    _ => "explicit_cache",
                }
                .to_string(),
            )
        }
        "qwen37_flash_ali" => {
            let prompt_tokens = total_prompt_tokens(usage);
            if prompt_tokens >= Decimal::from(256_000) {
                Some("context_256k".to_string())
            } else if prompt_tokens >= Decimal::from(32_000) {
                Some("context_32k".to_string())
            } else {
                None
            }
        }
        "reference_video" => has_reference_video(input).then(|| "video_in".to_string()),
        "seedance_20_mini" => {
            let resolution = resolution(input);
            if !has_reference_video(input) {
                return (resolution == Some("480p")).then(|| "480p".to_string());
            }
            Some(
                if resolution == Some("480p") {
                    "video_in_480p"
                } else {
                    "video_in_720p"
                }
                .to_string(),
            )
        }
        "seedance_25" => {
            let resolution = resolution(input);
            if !has_reference_video(input) {
                return (resolution == Some("720p")).then(|| "720p".to_string());
            }
            Some(
                if resolution == Some("720p") {
                    "video_in_720p"
                } else {
                    "video_in_480p"
                }
                .to_string(),
            )
        }
        "seedance_26" => {
            let hd = resolution(input) == Some("1080p");
            if has_reference_video(input) {
                Some(
                    if hd {
                        "video_in_1080p"
                    } else {
                        "video_in_720p"
                    }
                    .to_string(),
                )
            } else {
                hd.then(|| "1080p".to_string())
            }
        }
        "wan_27" => {
            if resolution(input) != Some("1080p") {
                return None;
            }
            Some(
                if has_image(input) {
                    "1080p_image"
                } else {
                    "1080p"
                }
                .to_string(),
            )
        }
        "image_edit" => has_image(input).then(|| "edit".to_string()),
        "dashscope_2k" => (input
            .and_then(|input| input.megapixels)
            .unwrap_or(Decimal::ZERO)
            > Decimal::new(225, 2))
        .then(|| "2k".to_string()),
        "grok_imagine_image" => {
            if quality(input) == Some("low") {
                Some(
                    if resolution(input) == Some("2k") {
                        "low_2k"
                    } else {
                        "low_1k"
                    }
                    .to_string(),
                )
            } else if resolution(input) == Some("2k") {
                Some("medium_2k".to_string())
            } else {
                None
            }
        }
        "video_edit" => has_reference_video(input).then(|| "edit".to_string()),
        "flux31_video" => {
            let hd = resolution(input) == Some("1080p");
            if has_references(input) {
                Some(if hd { "1080p_reference" } else { "reference" }.to_string())
            } else {
                hd.then(|| "1080p".to_string())
            }
        }
        "p_video_edit" => matches!(quality(input), Some("high" | "hd")).then(|| "full".to_string()),
        "stem_variation" => (input.and_then(|input| input.stem_variation)
            == Some(StemVariation::TwoStemsV1))
        .then(|| "two_stems_v1".to_string()),
        "assemblyai_diarization" => has_diarization(input).then(|| "diarization".to_string()),
        "assemblyai_prompting" => {
            if has_prompt(input) {
                Some(
                    if has_diarization(input) {
                        "prompting_diarization"
                    } else {
                        "prompting"
                    }
                    .to_string(),
                )
            } else {
                has_diarization(input).then(|| "diarization".to_string())
            }
        }
        _ => None,
    }
}

fn positive_counter(output: &Value, select: impl Fn(&Value) -> Option<Decimal>) -> Decimal {
    for event in output_events(output).into_iter().rev() {
        if let Some(value) = select(event) {
            if value > Decimal::ZERO {
                return value;
            }
        }
    }
    Decimal::ZERO
}

fn count_openrouter_cache_write_tokens(output: &Value) -> Decimal {
    positive_counter(output, |event| {
        event
            .get("usage")
            .and_then(|usage| usage.get("prompt_tokens_details"))
            .and_then(|details| details.get("cache_write_tokens"))
            .and_then(decimal_from_json)
    })
}

fn count_vertex_cache_write_tokens(output: &Value) -> Decimal {
    positive_counter(output, |event| {
        let usage = event.get("usage");
        let creation = non_null(usage.and_then(|usage| usage.get("cache_creation_input_tokens")));
        let cache_write = non_null(
            usage
                .and_then(|usage| usage.get("prompt_tokens_details"))
                .and_then(|details| details.get("cache_write_tokens")),
        );
        creation.or(cache_write).and_then(decimal_from_json)
    })
}

fn count_reported_web_search_requests(output: &Value) -> Decimal {
    positive_counter(output, |event| {
        let reported = non_null(
            event
                .get("usage")
                .and_then(|usage| usage.get("server_tool_use_details"))
                .and_then(|details| details.get("web_search_requests")),
        );
        if let Some(value) = reported {
            return decimal_from_json(value);
        }
        let mut maximum = Decimal::ZERO;
        if let Some(choices) = event.get("choices").and_then(Value::as_array) {
            for choice in choices {
                let message =
                    non_null(choice.get("message")).or_else(|| non_null(choice.get("delta")));
                let exa = message
                    .and_then(|message| message.get("provider_metadata"))
                    .and_then(|metadata| metadata.get("gateway"))
                    .and_then(|gateway| gateway.get("gatewayToolCalls"))
                    .and_then(|calls| calls.get("exa_search"));
                let value = non_null(exa)
                    .and_then(decimal_from_json)
                    .unwrap_or(Decimal::ZERO);
                if value > maximum {
                    maximum = value;
                }
            }
        }
        Some(maximum)
    })
}

fn count_gemini_web_search_queries(output: &Value) -> Decimal {
    let mut queries = BTreeSet::new();
    for event in output_events(output) {
        let Some(choices) = event.get("choices").and_then(Value::as_array) else {
            continue;
        };
        for choice in choices {
            let Some(metadata) = non_null(choice.get("groundingMetadata")) else {
                continue;
            };
            let Some(items) = metadata.get("webSearchQueries").and_then(Value::as_array) else {
                continue;
            };
            for query in items.iter().filter_map(Value::as_str) {
                let query = query.trim();
                if !query.is_empty() {
                    queries.insert(query.to_string());
                }
            }
        }
    }
    if queries.is_empty() {
        count_reported_web_search_requests(output)
    } else {
        Decimal::from(queries.len())
    }
}

fn gateway_cost(value: Option<&Value>) -> Option<Decimal> {
    let value = non_null(value)?.as_str()?;
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    Decimal::from_str(value)
        .or_else(|_| Decimal::from_scientific(value))
        .ok()
}

pub fn reported_text_cost(
    output: &Value,
    fee: Decimal,
    metadata_source: Option<&str>,
) -> Option<Decimal> {
    for event in output_events(output).into_iter().rev() {
        let response = non_null(event.get("response")).unwrap_or(event);
        let usage = response.get("usage");
        let primary = if metadata_source == Some("deepinfra") {
            usage.and_then(|usage| usage.get("estimated_cost"))
        } else {
            usage.and_then(|usage| usage.get("cost"))
        };
        let cost = match non_null(primary) {
            Some(value) => decimal_from_json(value),
            None if metadata_source == Some("vercel") => gateway_cost(
                response
                    .get("provider_metadata")
                    .and_then(|metadata| metadata.get("gateway"))
                    .and_then(|gateway| gateway.get("cost")),
            ),
            None => None,
        };
        if let Some(cost) = cost.filter(|cost| *cost >= Decimal::ZERO) {
            return Some(cost * fee);
        }
    }
    None
}

pub(crate) fn count_units(
    callback: &DynamicCallback,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Decimal {
    match callback.kind.as_str() {
        "guardrail_content_units" => input
            .and_then(|input| input.guardrail.as_ref())
            .map(|guardrail| guardrail.content_units)
            .unwrap_or(Decimal::ZERO),
        "provider_billing_units" => input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.units)
            .unwrap_or(Decimal::ZERO),
        "megapixels" => input
            .and_then(|input| input.megapixels)
            .unwrap_or(Decimal::ZERO)
            .max(Decimal::ZERO),
        "cached_audio" => cached_tokens(output, "audio"),
        "cached_image" => cached_tokens(output, "image"),
        "gemini_web_search_queries" => output
            .map(count_gemini_web_search_queries)
            .unwrap_or(Decimal::ZERO),
        "perplexity_web_searches" => output.map(count_web_searches).unwrap_or(Decimal::ZERO),
        "vertex_cache_write" => output
            .map(count_vertex_cache_write_tokens)
            .unwrap_or(Decimal::ZERO),
        "openrouter_cache_write" => output
            .map(count_openrouter_cache_write_tokens)
            .unwrap_or(Decimal::ZERO),
        "reported_web_search_requests" => output
            .map(count_reported_web_search_requests)
            .unwrap_or(Decimal::ZERO),
        "one" => Decimal::ONE,
        _ => Decimal::ZERO,
    }
}

pub(crate) fn resolve_total_cost(
    callback: &DynamicCallback,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Option<Decimal> {
    match callback.kind.as_str() {
        "reported_text_cost" => output.and_then(|output| {
            reported_text_cost(
                output,
                decimal_parameter(callback, "fee", "1"),
                parameter(callback, "metadataSource").filter(|source| !source.is_empty()),
            )
        }),
        "inference_port_cost" => output.and_then(reported_inference_port_cost),
        "vercel_sonar_cost" => output.and_then(vercel_sonar_cost),
        "provider_billing_units" => input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.units),
        "provider_billing_units_scaled" => input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.units * decimal_parameter(callback, "scale", "1")),
        "guardrail_cost" => input
            .and_then(|input| input.guardrail.as_ref())
            .map(|guardrail| guardrail.cost),
        _ => None,
    }
}

pub(crate) fn resolve_unit_cost(
    callback: &DynamicCallback,
    default: Decimal,
    input: Option<&PricingInput>,
) -> Decimal {
    if callback.kind == "provider_unit_cost_or" {
        return input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.unit_cost)
            .unwrap_or_else(|| decimal_parameter(callback, "fallback", &default.to_string()));
    }
    default
}
