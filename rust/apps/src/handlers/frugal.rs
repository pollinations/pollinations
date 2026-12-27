//! Port of `apps/agents/frugal/agent.ts`: a cost-first, health-aware model
//! router. Classification is pure code (no classifier call); the live catalog
//! is ranked by estimated request cost with a continuous health penalty, and
//! the request goes to the cheapest healthy eligible model.
//!
//! Throws (`Err`) when no compatible healthy model exists. The original's
//! `console.log` trace line is not reproduced; the trace travels in the
//! `frugal_trace` body field and `X-Frugal-*` headers instead.

use crate::http::{
    js_number, js_truthy, post_json, remove_header, set_header, Pollinations, Request, Response,
};
use crate::text;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;

const MIN_SAMPLE: f64 = 10.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Fast,
    Balanced,
    Deep,
}

impl Tier {
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Fast => "FAST",
            Tier::Balanced => "BALANCED",
            Tier::Deep => "DEEP",
        }
    }
}

fn reasoning_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        // JavaScript `\b` is an ASCII word boundary; `(?-u)` matches that.
        Regex::new(
            r"(?i)(?-u)\b(prove|proof|derive|architecture|synthesi[sz]e|algorithm|rigorous|formal|explain why|step-by-step|design a)\b",
        )
        .expect("reasoning regex")
    })
}

fn long_form_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?i)(?-u)\b(essay|long-form|comprehensive report|detailed analysis)\b")
            .expect("long-form regex")
    })
}

fn code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        // Case-sensitive, like the script's regex without the `i` flag.
        Regex::new(r"(?-u)```|\bfunction\b|\bclass\b|\bimport\b|\bconst\b|\bdef\b")
            .expect("code regex")
    })
}

/// `flatText`: recursively flatten input parts into searchable text.
pub fn flat_text(value: &Value) -> String {
    match value {
        Value::String(string) => string.clone(),
        Value::Array(items) => items
            .iter()
            .map(flat_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        Value::Object(object) => {
            if let Some(text) = object.get("text").and_then(Value::as_str) {
                return text.to_string();
            }
            if let Some(text) = object.get("input_text").and_then(Value::as_str) {
                return text.to_string();
            }
            ["content", "output", "arguments"]
                .iter()
                .map(|key| object.get(*key).map(flat_text).unwrap_or_default())
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
        }
        _ => String::new(),
    }
}

/// `countImages`: count image parts, structurally.
pub fn count_images(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.iter().map(count_images).sum(),
        Value::Object(object) => {
            // `!== undefined` is true for a present key, even when null.
            if object.get("type").and_then(Value::as_str) == Some("input_image")
                || object.contains_key("image_url")
                || object.contains_key("input_image")
            {
                return 1;
            }
            if object.contains_key("content") {
                return count_images(&object["content"]);
            }
            0
        }
        _ => 0,
    }
}

/// Pure classification: no LLM call, no tokens spent on routing.
pub fn tier_for_body(body: &Value) -> (Tier, bool) {
    let input = body.get("input");
    let text = match input {
        Some(Value::String(string)) => string.clone(),
        other => flat_text(other.unwrap_or(&Value::Null)),
    };
    let instructions = body
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("");
    let len = text::len(&text) + text::len(instructions);

    let is_continued = body
        .get("previous_response_id")
        .is_some_and(Value::is_string)
        || input.is_some_and(|input| input.as_array().is_some_and(|items| items.len() > 1));
    let greedy = body
        .get("max_output_tokens")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        > 1600.0;
    let images = count_images(input.unwrap_or(&Value::Null));
    let has_tools = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    let asks_reasoning = reasoning_regex().is_match(&text);
    let asks_long_form = long_form_regex().is_match(&text);
    let asks_code = code_regex().is_match(&text);
    let is_long = len > 1800;

    let tier = if is_long || greedy || asks_reasoning || asks_long_form {
        Tier::Deep
    } else if is_continued || images > 0 || has_tools || asks_code || len > 400 {
        Tier::Balanced
    } else {
        Tier::Fast
    };
    (tier, is_long)
}

/// Measured input characters over four, floored at one.
pub fn input_tokens_for(body: &Value) -> u64 {
    let input = body.get("input");
    let chars = match input {
        Some(Value::String(string)) => text::len(string),
        other => text::len(&flat_text(other.unwrap_or(&Value::Null))),
    };
    // `body.instructions?.length ?? 0`: only strings have a length.
    let instructions = body
        .get("instructions")
        .and_then(Value::as_str)
        .map(text::len)
        .unwrap_or(0);
    let total = chars + instructions;
    // Math.max(1, Math.ceil(total / 4)) with exact integer ceiling division.
    std::cmp::max(1, (total + 3) / 4) as u64
}

pub fn output_tokens_for(tier: Tier) -> u64 {
    match tier {
        Tier::Fast => 128,
        Tier::Balanced => 512,
        Tier::Deep => 2048,
    }
}

fn price_of(model: &Value) -> (f64, f64) {
    (
        js_number(model.pointer("/pricing/promptTextTokens")),
        js_number(model.pointer("/pricing/completionTextTokens")),
    )
}

pub fn estimated_cost(model: &Value, input_tokens: u64, output_tokens: u64) -> f64 {
    let (prompt, completion) = price_of(model);
    input_tokens as f64 * prompt + output_tokens as f64 * completion
}

fn total_requests(row: &Value) -> Option<f64> {
    row.get("total_requests").and_then(Value::as_f64)
}

fn error_rate(row: &Value) -> f64 {
    match (
        row.get("errors_5xx").and_then(Value::as_f64),
        total_requests(row),
    ) {
        (Some(errors), Some(total)) => errors / total,
        // Missing fields read as `undefined` in JS: the division is NaN and
        // every comparison below is false.
        _ => f64::NAN,
    }
}

/// A continuous penalty: sick models become more expensive, rarely picked.
pub fn health_penalty(row: Option<&Value>) -> f64 {
    let Some(row) = row else {
        return 1.15;
    };
    // JS: `row.total_requests < MIN_SAMPLE` — undefined < 10 is false.
    if total_requests(row).is_some_and(|total| total < MIN_SAMPLE) {
        return 1.15;
    }
    let rate = error_rate(row);
    if rate >= 0.1 {
        5.0
    } else if rate >= 0.05 {
        2.5
    } else if rate >= 0.02 {
        1.35
    } else {
        1.0
    }
}

/// A hard ban only for genuinely dead models.
fn is_dead(row: Option<&Value>) -> bool {
    let Some(row) = row else {
        return false;
    };
    if total_requests(row).is_some_and(|total| total < MIN_SAMPLE) {
        return false;
    }
    if error_rate(row) >= 0.15 {
        return true;
    }
    // `row.status_2xx === 0 && row.total_requests > 0` (strict equality).
    row.get("status_2xx").and_then(Value::as_f64) == Some(0.0)
        && total_requests(row).is_some_and(|total| total > 0.0)
}

fn get_catalog(pollinations: &dyn Pollinations) -> Vec<Value> {
    // Selection fails explicitly when the catalog is unavailable: any error
    // or non-OK response means an empty catalog.
    let Ok(response) = pollinations.call("/v1/models", None) else {
        return Vec::new();
    };
    if !response.is_ok() {
        return Vec::new();
    }
    let Ok(json) = response.json_body() else {
        return Vec::new();
    };
    json.get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|model| model.get("category").and_then(Value::as_str) == Some("text"))
        .collect()
}

fn get_health(pollinations: &dyn Pollinations) -> HashMap<String, Value> {
    // The status feed is advisory: price-only routing beats failing.
    let mut map = HashMap::new();
    let Ok(response) = pollinations.call("/models/status?minutes=30", None) else {
        return map;
    };
    if !response.is_ok() {
        return map;
    }
    let Ok(json) = response.json_body() else {
        return map;
    };
    for row in json
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        let is_rollup = row.get("is_rollup").and_then(Value::as_f64) == Some(1.0);
        let event_type = row.get("event_type").and_then(Value::as_str) == Some("generate.text");
        let Some(model) = row.get("model").and_then(Value::as_str) else {
            continue;
        };
        // The first rollup row per model wins.
        if is_rollup && event_type && !map.contains_key(model) {
            map.insert(model.to_string(), row);
        }
    }
    map
}

fn includes_string(value: Option<&Value>, expected: &str, default: &[&str]) -> bool {
    match value.and_then(Value::as_array) {
        Some(items) => items.iter().any(|item| item.as_str() == Some(expected)),
        None => default.contains(&expected),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Pick {
    pub model: String,
    pub tier: Tier,
    pub reason: String,
}

pub fn select(body: &Value, pollinations: &dyn Pollinations) -> Result<Pick, String> {
    let (want_tier, _) = tier_for_body(body);
    let input_tokens = input_tokens_for(body);
    // The original runs these concurrently with Promise.all; sequentially here.
    let catalog = get_catalog(pollinations);
    let health = get_health(pollinations);

    let need_tools = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    let has_images = count_images(body.get("input").unwrap_or(&Value::Null)) > 0;

    let health_of = |model: &Value| {
        model
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| health.get(id))
    };

    // Candidates that can actually serve this request.
    let eligible: Vec<&Value> = catalog
        .iter()
        .filter(|model| {
            if is_dead(health_of(model)) {
                return false;
            }
            if !includes_string(model.get("supported_endpoints"), "/v1/responses", &[]) {
                return false;
            }
            let id = model.get("id").and_then(Value::as_str).unwrap_or("");
            if id.to_lowercase().contains("frugal") {
                return false; // never route to yourself
            }
            if model.get("agent").is_some_and(js_truthy) {
                return false; // never route into another agent
            }
            // Unpriced entries distort cost ranking: both prices must be
            // present (a present null passes the `=== undefined` check) and
            // their sum must be a positive finite number.
            let (prompt, completion) = price_of(model);
            if model.pointer("/pricing/promptTextTokens").is_none()
                || model.pointer("/pricing/completionTextTokens").is_none()
                || !(prompt + completion).is_finite()
                || prompt < 0.0
                || completion < 0.0
                || prompt + completion <= 0.0
            {
                return false;
            }
            if !includes_string(model.get("input_modalities"), "text", &["text"]) {
                return false;
            }
            if has_images && !includes_string(model.get("input_modalities"), "image", &[]) {
                return false;
            }
            if need_tools && !includes_string(model.get("capabilities"), "tool_calling", &[]) {
                return false;
            }
            if let Some(context_length) = model
                .get("context_length")
                .and_then(Value::as_f64)
                .filter(|length| *length != 0.0)
            {
                let max_output = body
                    .get("max_output_tokens")
                    .and_then(Value::as_f64)
                    .unwrap_or(output_tokens_for(want_tier) as f64);
                if input_tokens as f64 + max_output > context_length {
                    return false;
                }
            }
            true
        })
        .collect();

    if eligible.is_empty() {
        return Err("No compatible healthy model in catalog".to_string());
    }

    // Rank by estimated request cost, adjusted for health: a sick model must
    // be remarkably cheaper to win.
    let mut ranked: Vec<(&Value, f64, f64)> = eligible
        .iter()
        .map(|model| {
            let base = estimated_cost(model, input_tokens, output_tokens_for(want_tier));
            let adj = base * health_penalty(health_of(model));
            (*model, base, adj)
        })
        .collect();
    ranked.sort_by(|a, b| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal));

    let n = ranked.len();
    let third = std::cmp::max(1, (n as f64 / 3.0).ceil() as usize);
    let clamp = |index: usize| index.min(n);

    let mut slice = match want_tier {
        Tier::Fast => (0, clamp(third)),
        Tier::Balanced => (clamp(third), clamp(third * 2)),
        Tier::Deep => (clamp(third * 2), n),
    };
    // An empty middle/slow slice means the catalog skews tiny: widen outward.
    if slice.0 >= slice.1 {
        slice = match want_tier {
            Tier::Balanced => (0, clamp(third * 2)),
            Tier::Deep => (clamp(third), n),
            Tier::Fast => slice,
        };
    }

    let picked_index = if slice.0 < slice.1 { slice.0 } else { 0 };
    let (picked, base, adj) = ranked[picked_index];
    let penalty = health_penalty(health_of(picked));
    let reason = format!(
        "{}: estimated {}+{} tokens ≈ ${:.10} ×{:.2} health (${:.10}) — cheapest of {}",
        want_tier.as_str(),
        input_tokens,
        output_tokens_for(want_tier),
        base,
        penalty,
        adj,
        slice.1 - slice.0
    );
    Ok(Pick {
        model: picked
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        tier: want_tier,
        reason,
    })
}

pub fn agent(request: &Request, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let body = request.json()?;
    let picked = select(&body, pollinations)?;

    let trace = json!({
        "model": picked.model,
        "tier": picked.tier.as_str(),
        "reason": picked.reason
    });

    // `{ ...body, model }`: an existing model key keeps its position.
    let mut forwarded = body.as_object().cloned().unwrap_or_default();
    forwarded.insert("model".into(), Value::from(picked.model.as_str()));
    let upstream = pollinations.call(
        "/v1/responses",
        Some(post_json(
            &[("content-type", "application/json")],
            &Value::Object(forwarded),
        )),
    )?;

    let mut headers = upstream.headers.clone();
    set_header(&mut headers, "X-Frugal-Tier", picked.tier.as_str());
    set_header(&mut headers, "X-Frugal-Model", &picked.model);
    // Header values must stay printable ASCII.
    let safe_reason: String = picked
        .reason
        .chars()
        .map(|c| {
            if ('\x20'..='\x7e').contains(&c) {
                c
            } else {
                '?'
            }
        })
        .collect();
    set_header(&mut headers, "X-Frugal-Reason", &safe_reason);

    // Best-effort headers aside, the trace travels inside a JSON body because
    // the gateway caches answers and strips per-response headers.
    let content_type = upstream.header("content-type").unwrap_or("");
    if body.get("stream") != Some(&Value::Bool(true)) && content_type.contains("application/json") {
        if let Ok(payload) = upstream.json_body() {
            if let Some(payload) = payload.as_object() {
                let mut merged = payload.clone();
                merged.insert("frugal_trace".into(), trace);
                remove_header(&mut headers, "content-length");
                return Ok(Response {
                    status: upstream.status,
                    body: Value::Object(merged).to_string(),
                    headers,
                });
            }
        }
        // Non-JSON body despite the content type: pass it through.
    }
    Ok(Response {
        status: upstream.status,
        body: upstream.body,
        headers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::MockPollinations;

    fn priced(id: &str) -> Value {
        json!({
            "id": id,
            "category": "text",
            "supported_endpoints": ["/v1/responses"],
            "input_modalities": ["text"],
            "pricing": {
                "promptTextTokens": "0.0000001",
                "completionTextTokens": "0.0000001"
            }
        })
    }

    fn priced_with(id: &str, over: Value) -> Value {
        let mut model = priced(id);
        for (key, value) in over.as_object().unwrap() {
            model
                .as_object_mut()
                .unwrap()
                .insert(key.clone(), value.clone());
        }
        model
    }

    fn row(model: &str, over: Value) -> Value {
        let mut row = json!({
            "model": model,
            "is_rollup": 1,
            "event_type": "generate.text",
            "total_requests": 100,
            "errors_5xx": 0,
            "status_2xx": 100,
            "served": 100,
            "fallback_rescues": 0,
            "retried_503s": 0
        });
        for (key, value) in over.as_object().unwrap() {
            row.as_object_mut()
                .unwrap()
                .insert(key.clone(), value.clone());
        }
        row
    }

    /// The test-suite fake: catalog and status feeds, 404 anywhere else.
    fn fake(models: Vec<Value>, status: Vec<Value>) -> MockPollinations {
        MockPollinations::new(move |path, _| {
            if path.starts_with("/v1/models") {
                return Ok(Response::json(200, &json!({ "data": models.clone() })));
            }
            if path.starts_with("/models/status") {
                return Ok(Response::json(200, &json!({ "data": status.clone() })));
            }
            Ok(Response::text(404, "not found"))
        })
    }

    #[test]
    fn flat_text_reads_strings_parts_and_nested_content() {
        assert_eq!(flat_text(&json!("hello")), "hello");
        assert_eq!(
            flat_text(&json!([{ "text": "a" }, { "input_text": "b" }])),
            "a b"
        );
        assert_eq!(
            flat_text(&json!([{ "content": [{ "text": "deep" }] }])),
            "deep"
        );
    }

    #[test]
    fn count_images_sees_input_image_items_and_nested_content() {
        assert_eq!(count_images(&json!("plain")), 0);
        assert_eq!(count_images(&json!([{ "type": "input_image" }])), 1);
        assert_eq!(
            count_images(&json!([{ "content": [{ "type": "input_image" }, { "text": "t" }] }])),
            1
        );
    }

    #[test]
    fn tier_for_body_classifies_like_the_script() {
        assert_eq!(
            tier_for_body(&json!({ "input": "What is 2+2?" })).0,
            Tier::Fast
        );
        assert_eq!(
            tier_for_body(&json!({ "input": "Prove the Pythagorean theorem" })).0,
            Tier::Deep
        );
        let (tier, is_long) = tier_for_body(&json!({ "input": "word ".repeat(400) }));
        assert_eq!(tier, Tier::Deep);
        assert!(is_long);
        assert_eq!(
            tier_for_body(&json!({ "input": "```js\nconst x = 1;\n```" })).0,
            Tier::Balanced
        );
        assert_eq!(
            tier_for_body(&json!({ "input": "hi", "tools": [{ "type": "function" }] })).0,
            Tier::Balanced
        );
        assert_eq!(
            tier_for_body(&json!({ "input": [{ "type": "input_image" }] })).0,
            Tier::Balanced
        );
        assert_eq!(
            tier_for_body(&json!({ "input": "hi", "previous_response_id": "resp_1" })).0,
            Tier::Balanced
        );
        assert_eq!(
            tier_for_body(&json!({ "input": "hi", "max_output_tokens": 2000 })).0,
            Tier::Deep
        );
    }

    #[test]
    fn input_tokens_measure_characters_over_four() {
        assert_eq!(input_tokens_for(&json!({ "input": "" })), 1);
        assert_eq!(input_tokens_for(&json!({ "input": "abcd" })), 1);
        assert_eq!(input_tokens_for(&json!({ "input": "a".repeat(40) })), 10);
    }

    #[test]
    fn output_tokens_map_tiers_to_estimates() {
        assert_eq!(output_tokens_for(Tier::Fast), 128);
        assert_eq!(output_tokens_for(Tier::Balanced), 512);
        assert_eq!(output_tokens_for(Tier::Deep), 2048);
    }

    #[test]
    fn estimated_cost_prices_input_and_output_separately() {
        let cost = estimated_cost(&priced("a/b"), 100, 50);
        assert_eq!(cost, 100.0 * 1e-7 + 50.0 * 1e-7);
    }

    #[test]
    fn health_penalty_escalates_with_the_5xx_rate() {
        assert_eq!(health_penalty(None), 1.15);
        assert_eq!(
            health_penalty(Some(&row("m", json!({ "total_requests": 3 })))),
            1.15
        );
        assert_eq!(
            health_penalty(Some(&row(
                "m",
                json!({ "errors_5xx": 0, "status_2xx": 100 })
            ))),
            1.0
        );
        assert_eq!(
            health_penalty(Some(&row(
                "m",
                json!({ "errors_5xx": 3, "status_2xx": 97 })
            ))),
            1.35
        );
        assert_eq!(
            health_penalty(Some(&row(
                "m",
                json!({ "errors_5xx": 6, "status_2xx": 94 })
            ))),
            2.5
        );
        assert_eq!(
            health_penalty(Some(&row(
                "m",
                json!({ "errors_5xx": 12, "status_2xx": 88 })
            ))),
            5.0
        );
    }

    #[test]
    fn select_picks_the_cheapest_eligible_model() {
        let cheap = priced("a/cheap");
        let pricey = priced_with(
            "b/pricey",
            json!({
                "pricing": {
                    "promptTextTokens": "0.00001",
                    "completionTextTokens": "0.00001"
                }
            }),
        );
        let pollinations = fake(vec![pricey, cheap], vec![]);
        let pick = select(&json!({ "input": "hi" }), &pollinations).unwrap();
        assert_eq!(pick.model, "a/cheap");
        assert_eq!(pick.tier, Tier::Fast);
    }

    #[test]
    fn select_never_routes_to_an_agent_or_to_itself() {
        let agent = priced_with(
            "community/x/other",
            json!({ "community": true, "agent": true }),
        );
        let real = priced("a/real");
        let pollinations = fake(vec![agent, real.clone()], vec![]);
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "a/real"
        );

        let self_model = priced("x/frugal");
        let pollinations = fake(vec![self_model, real], vec![]);
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "a/real"
        );
    }

    #[test]
    fn select_skips_unpriced_and_partially_priced_models() {
        let free = priced_with("a/free", json!({ "pricing": {} }));
        let real = priced("b/real");
        let pollinations = fake(vec![free, real.clone()], vec![]);
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "b/real"
        );

        let unknown = priced_with(
            "unknown",
            json!({ "pricing": { "completionTextTokens": "0.000001" } }),
        );
        let known = priced("known");
        let pollinations = fake(vec![unknown, known], vec![]);
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "known"
        );
    }

    #[test]
    fn select_skips_models_without_a_responses_endpoint() {
        let legacy = priced_with(
            "a/legacy",
            json!({ "supported_endpoints": ["/v1/chat/completions"] }),
        );
        let real = priced("b/real");
        let pollinations = fake(vec![legacy, real], vec![]);
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "b/real"
        );
    }

    #[test]
    fn select_honours_image_and_tool_requests() {
        let text_only = priced("a/text");
        let vision = priced_with("b/vision", json!({ "input_modalities": ["text", "image"] }));
        let pollinations = fake(vec![text_only, vision], vec![]);
        assert_eq!(
            select(
                &json!({ "input": [{ "type": "input_image" }] }),
                &pollinations
            )
            .unwrap()
            .model,
            "b/vision"
        );

        let no_tools = priced("a/plain");
        let tools = priced_with("b/tools", json!({ "capabilities": ["tool_calling"] }));
        let pollinations = fake(vec![no_tools, tools], vec![]);
        assert_eq!(
            select(
                &json!({ "input": "hi", "tools": [{ "type": "function" }] }),
                &pollinations
            )
            .unwrap()
            .model,
            "b/tools"
        );
    }

    #[test]
    fn select_skips_a_model_that_is_failing_5xx() {
        let sick = priced("a/sick");
        let healthy = priced_with(
            "b/healthy",
            json!({
                "pricing": {
                    "promptTextTokens": "0.00001",
                    "completionTextTokens": "0.00001"
                }
            }),
        );
        let pollinations = fake(
            vec![sick, healthy],
            vec![row("a/sick", json!({ "errors_5xx": 30, "status_2xx": 70 }))],
        );
        assert_eq!(
            select(&json!({ "input": "hi" }), &pollinations)
                .unwrap()
                .model,
            "b/healthy"
        );
    }

    #[test]
    fn select_fails_on_an_empty_or_unavailable_catalog() {
        let pollinations = fake(vec![], vec![]);
        assert!(select(&json!({ "input": "hi" }), &pollinations)
            .unwrap_err()
            .contains("No compatible"));

        let pollinations = MockPollinations::new(|_, _| Err("network".to_string()));
        assert!(select(&json!({ "input": "hi" }), &pollinations)
            .unwrap_err()
            .contains("No compatible"));
    }

    #[test]
    fn a_deep_request_with_one_eligible_model_stays_in_the_pool() {
        let model = priced("a/only");
        let pollinations = fake(vec![model.clone()], vec![]);
        assert_eq!(
            select(&json!({ "input": "Prove this theorem" }), &pollinations)
                .unwrap()
                .model,
            model["id"]
        );
    }

    #[test]
    fn request_instructions_count_toward_context_fit() {
        let tiny = priced_with("a/tiny", json!({ "context_length": 100 }));
        let pollinations = fake(vec![tiny], vec![]);
        assert!(select(
            &json!({
                "input": "hi",
                "instructions": "x".repeat(400),
                "max_output_tokens": 20
            }),
            &pollinations
        )
        .unwrap_err()
        .contains("No compatible"));
    }

    #[test]
    fn agent_preserves_roles_calls_results_and_streaming_bytes() {
        let body = json!({
            "instructions": "Keep roles",
            "input": [
                { "role": "developer", "content": "Be concise" },
                {
                    "type": "function_call",
                    "call_id": "call1",
                    "name": "weather",
                    "arguments": "{}"
                },
                { "type": "function_call_output", "call_id": "call1", "output": "sunny" }
            ],
            "tools": [
                {
                    "type": "function",
                    "name": "weather",
                    "parameters": { "type": "object" }
                }
            ],
            "stream": true,
            "max_output_tokens": 100
        });
        let model = priced_with("a/tools", json!({ "capabilities": ["tool_calling"] }));
        let pollinations = MockPollinations::new(move |path, init| {
            if init.is_none() {
                // Catalog and health feeds.
                if path.starts_with("/v1/models") {
                    return Ok(Response::json(200, &json!({ "data": [model.clone()] })));
                }
                return Ok(Response::json(200, &json!({ "data": [] })));
            }
            Ok(Response {
                status: 200,
                body: "data: unchanged\n\n".to_string(),
                headers: vec![("content-type".to_string(), "text/event-stream".to_string())],
            })
        });
        let response = agent(&Request::new(&body.to_string()), &pollinations).unwrap();

        let calls = pollinations.recorded();
        let forwarded_call = calls
            .iter()
            .find(|call| call.path == "/v1/responses")
            .unwrap();
        let forwarded = forwarded_call.init.as_ref().unwrap().body_json().unwrap();
        let mut expected = body.as_object().unwrap().clone();
        expected.insert("model".into(), json!("a/tools"));
        assert_eq!(forwarded, Value::Object(expected));

        assert_eq!(response.body, "data: unchanged\n\n");
        assert_eq!(response.header("X-Frugal-Tier"), Some("BALANCED"));
        assert_eq!(response.header("X-Frugal-Model"), Some("a/tools"));
        // The reason keeps only printable ASCII in the header.
        let reason = response.header("X-Frugal-Reason").unwrap();
        assert!(reason.chars().all(|c| ('\x20'..='\x7e').contains(&c)));
    }

    #[test]
    fn agent_attaches_the_trace_to_json_bodies() {
        let model = priced("a/cheap");
        let pollinations = MockPollinations::new(move |path, init| {
            if init.is_none() {
                if path.starts_with("/v1/models") {
                    return Ok(Response::json(200, &json!({ "data": [model.clone()] })));
                }
                return Ok(Response::json(200, &json!({ "data": [] })));
            }
            Ok(Response::json(
                200,
                &json!({ "id": "resp_1", "output": [] }),
            ))
        });
        let response = agent(&Request::new(r#"{"input": "hi"}"#), &pollinations).unwrap();
        let body: Value = serde_json::from_str(&response.body).unwrap();
        assert_eq!(body["id"], "resp_1");
        let trace = &body["frugal_trace"];
        assert_eq!(trace["model"], "a/cheap");
        assert_eq!(trace["tier"], "FAST");
        assert!(trace["reason"].as_str().unwrap().contains("cheapest of 1"));
        assert!(response.header("content-length").is_none());
    }
}
