//! Port of `apps/agents/polyrouter/agent.ts`: a code-only model router.
//!
//! Tiers come from request features (no classifier call); the winner is the
//! cheapest healthy model that fits the request, from the live catalog plus
//! the status feed. Published agents (`community/*`) are never targets.
//! Throws (`Err`) when no eligible text model can serve the request.

use crate::http::{
    js_template_string, js_truthy, post_json, remove_header, set_header, Pollinations, Request,
    Response,
};
use crate::text;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Fast,
    Balanced,
    Deep,
}

impl Tier {
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Fast => "fast",
            Tier::Balanced => "balanced",
            Tier::Deep => "deep",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModelHealth {
    pub requests: f64,
    /// 2xx share of recent calls, `None` when the model has no traffic.
    pub success_rate: Option<f64>,
    /// Worst generate.text rollup p95, `None` when unknown.
    pub p95: Option<f64>,
    /// Majority of recent calls failed server-side (5xx).
    pub broken: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RequestFeatures {
    pub tier: Tier,
    pub needs_tools: bool,
    pub needs_image: bool,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PickResult {
    pub id: String,
    pub tier: Tier,
    pub why: String,
}

fn reasoning_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        // Global + case-insensitive like the script's `/gi`; `find_iter`
        // counts every match. `(?-u)` keeps `\b` ASCII like JavaScript.
        Regex::new(
            r"(?i)(?-u)\b(prove|derive|step[- ]by[- ]step|trade-?offs?|architecture|root cause|analy[sz]e|compare and contrast|debug|refactor|design a|optimi[sz]e|algorithm|time complexity|explain why)\b",
        )
        .expect("reasoning hints regex")
    })
}

fn code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?-u)```|\bfunction\b|\bclass\b|=>\s*\{|Traceback \(").expect("code regex")
    })
}

struct ScanInput {
    text: String,
    turns: usize,
    has_image: bool,
}

/// Pull text and media flags out of a Responses API `input` value.
fn scan_input(input: Option<&Value>) -> ScanInput {
    match input {
        Some(Value::String(string)) => ScanInput {
            text: string.clone(),
            turns: 1,
            has_image: false,
        },
        Some(Value::Array(items)) => {
            let mut parts = Vec::new();
            let mut has_image = false;
            for item in items {
                if !item.is_object() {
                    continue;
                }
                match item.get("content") {
                    Some(Value::String(content)) => {
                        parts.push(content.clone());
                        continue;
                    }
                    Some(Value::Array(content)) => {
                        for part in content {
                            if !part.is_object() {
                                continue;
                            }
                            // `String(part.type ?? "")`.
                            let kind = match part.get("type") {
                                None | Some(Value::Null) => String::new(),
                                Some(other) => js_template_string(other),
                            };
                            if matches!(
                                kind.as_str(),
                                "input_image" | "image_url" | "input_audio" | "input_video"
                            ) {
                                has_image = true;
                            }
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                parts.push(text.to_string());
                            }
                        }
                    }
                    _ => continue,
                }
            }
            ScanInput {
                text: parts.join("\n"),
                turns: items.len(),
                has_image,
            }
        }
        _ => ScanInput {
            text: String::new(),
            turns: 0,
            has_image: false,
        },
    }
}

/// Classify the request in pure code — cheap and deterministic.
pub fn classify(body: &Value) -> RequestFeatures {
    let instructions = body
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("");
    let scan = scan_input(body.get("input"));
    let needs_tools = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());

    let full = format!("{instructions}\n{}", scan.text);
    let mut score = 0;
    let mut reasons: Vec<&str> = Vec::new();
    if text::len(&full) > 1500 {
        score += 1;
        reasons.push("long prompt");
    }
    if text::len(&full) > 6000 {
        score += 1;
        reasons.push("very long prompt");
    }
    if code_regex().is_match(&full) {
        score += 2;
        reasons.push("code");
    }
    let hints = reasoning_regex().find_iter(&full).count();
    if hints > 0 {
        score += hints.min(2) as i32;
        reasons.push("reasoning keywords");
    }
    if scan.turns >= 6 {
        score += 1;
        reasons.push("long conversation");
    }

    let mut tier = if score >= 4 {
        Tier::Deep
    } else if score >= 2 {
        Tier::Balanced
    } else {
        Tier::Fast
    };
    if scan.has_image && tier == Tier::Fast {
        tier = Tier::Balanced;
    }
    if needs_tools && tier == Tier::Fast {
        tier = Tier::Balanced;
    }

    let summary = [
        format!("score {score}"),
        if reasons.is_empty() {
            "simple prompt".to_string()
        } else {
            reasons.join(", ")
        },
        if scan.has_image {
            "has image".to_string()
        } else {
            String::new()
        },
        if needs_tools {
            "has tools".to_string()
        } else {
            String::new()
        },
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("; ");
    RequestFeatures {
        tier,
        needs_tools,
        needs_image: scan.has_image,
        summary,
    }
}

/// `row.field ?? 0` for the numeric status fields.
fn num_or_zero(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
        Some(Value::Bool(boolean)) => {
            if *boolean {
                1.0
            } else {
                0.0
            }
        }
        // Malformed non-numeric fields: JavaScript would concatenate; the
        // port treats them as absent.
        Some(_) => 0.0,
    }
}

/// Aggregate raw /models/status rows into per-model health. Only rollup rows
/// carry per-model totals; 4xx are client faults and do not count against a
/// model; low-traffic models get the benefit of the doubt.
pub fn aggregate_health(status_rows: &[Value]) -> HashMap<String, ModelHealth> {
    // model -> (requests, ok, errors_5xx, p95)
    let mut acc: HashMap<String, (f64, f64, f64, Option<f64>)> = HashMap::new();
    for row in status_rows {
        if !row.get("is_rollup").is_some_and(js_truthy) {
            continue;
        }
        let Some(model) = row.get("model").and_then(Value::as_str) else {
            continue;
        };
        let entry = acc
            .entry(model.to_string())
            .or_insert((0.0, 0.0, 0.0, None));
        entry.0 += num_or_zero(row.get("total_requests"));
        entry.1 += num_or_zero(row.get("status_2xx"));
        entry.2 += num_or_zero(row.get("errors_5xx"));
        if row.get("event_type").and_then(Value::as_str) == Some("generate.text") {
            if let Some(latency) = row.get("latency_p95_ms").and_then(Value::as_f64) {
                // `Math.max(entry.p95 ?? 0, latency)`.
                entry.3 = Some(entry.3.unwrap_or(0.0).max(latency));
            }
        }
    }
    acc.into_iter()
        .map(|(model, (requests, ok, errors_5xx, p95))| {
            (
                model,
                ModelHealth {
                    requests,
                    success_rate: if requests > 0.0 {
                        Some(ok / requests)
                    } else {
                        None
                    },
                    p95,
                    broken: requests >= 5.0 && errors_5xx / requests >= 0.5,
                },
            )
        })
        .collect()
}

/// `Number.parseFloat` of the pricing fields summed: parses the longest valid
/// float prefix (so `"5px"` reads as 5, unlike a strict parse).
fn parse_float_prefix(value: &str) -> f64 {
    let value = value.trim_start();
    let bytes = value.as_bytes();
    let mut end = 0;
    while end < bytes.len()
        && (bytes[end].is_ascii_digit() || matches!(bytes[end], b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        end += 1;
    }
    for prefix in (1..=end).rev() {
        if let Ok(parsed) = value[..prefix].parse::<f64>() {
            return parsed;
        }
    }
    f64::NAN
}

fn unit_price(model: &Value) -> f64 {
    let parse = |key: &str| -> f64 {
        match model.pointer(&format!("/pricing/{key}")) {
            // `?? "0"` then parseFloat("0").
            None | Some(Value::Null) => 0.0,
            Some(Value::String(string)) => parse_float_prefix(string),
            Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
            Some(other) => parse_float_prefix(&js_template_string(other)),
        }
    };
    parse("promptTextTokens") + parse("completionTextTokens")
}

fn includes(value: Option<&Value>, expected: &str) -> bool {
    value
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(expected)))
}

fn health_of<'a>(
    model: &Value,
    health: &'a HashMap<String, ModelHealth>,
) -> Option<&'a ModelHealth> {
    model
        .get("id")
        .and_then(Value::as_str)
        .and_then(|id| health.get(id))
}

fn is_usable(
    model: &Value,
    features: &RequestFeatures,
    tier_requirement: Option<Tier>,
    health: &HashMap<String, ModelHealth>,
) -> Option<&'static str> {
    if model.get("category").and_then(Value::as_str) != Some("text") {
        return Some("not a text model");
    }
    if !includes(model.get("supported_endpoints"), "/v1/responses") {
        return Some("no responses endpoint");
    }
    // Published agents (incl. other routers) are not routing targets.
    let id = model.get("id").and_then(Value::as_str).unwrap_or("");
    // `model.community === true` is strict: only boolean true counts.
    if model.get("community") == Some(&Value::Bool(true)) || id.starts_with("community/") {
        return Some("community agent");
    }
    if health.get(id).is_some_and(|health| health.broken) {
        return Some("unhealthy (5xx)");
    }
    if features.needs_image && !includes(model.get("input_modalities"), "image") {
        return Some("no image input");
    }
    if features.needs_tools && !includes(model.get("capabilities"), "tool_calling") {
        return Some("no tool_calling");
    }
    // Deep work goes to models that advertise explicit reasoning.
    if tier_requirement == Some(Tier::Deep) && !includes(model.get("capabilities"), "reasoning") {
        return Some("no reasoning");
    }
    None
}

/// Pick the winner: fast takes the cheapest candidate, balanced the
/// median-priced one, deep the priciest. If a tier has no candidates the
/// search escalates upward; as a last resort any eligible text model wins.
pub fn pick_model(
    catalog: &[Value],
    health: &HashMap<String, ModelHealth>,
    features: &RequestFeatures,
) -> Result<PickResult, String> {
    // Skip reasons in first-noticed order, with counts.
    let mut skipped: Vec<(String, usize)> = Vec::new();
    let note = |skipped: &mut Vec<(String, usize)>, reason: &str| {
        if let Some(entry) = skipped.iter_mut().find(|(known, _)| known == reason) {
            entry.1 += 1;
        } else {
            skipped.push((reason.to_string(), 1));
        }
    };

    let candidates_for =
        |tier_requirement: Option<Tier>, skipped: &mut Vec<(String, usize)>| -> Vec<&Value> {
            let mut usable: Vec<&Value> = Vec::new();
            for model in catalog {
                if let Some(reason) = is_usable(model, features, tier_requirement, health) {
                    note(skipped, reason);
                } else {
                    usable.push(model);
                }
            }
            usable.sort_by(|a, b| {
                // JavaScript sort treats a NaN comparator result as equality.
                let by_price = unit_price(a) - unit_price(b);
                if by_price.is_nan() {
                    return std::cmp::Ordering::Equal;
                }
                if by_price != 0.0 {
                    return by_price.partial_cmp(&0.0).unwrap();
                }
                let latency_a = health_of(a, health)
                    .and_then(|health| health.p95)
                    .unwrap_or(MAX_SAFE_INTEGER);
                let latency_b = health_of(b, health)
                    .and_then(|health| health.p95)
                    .unwrap_or(MAX_SAFE_INTEGER);
                let by_latency = latency_a - latency_b;
                if by_latency.is_nan() {
                    return std::cmp::Ordering::Equal;
                }
                if by_latency != 0.0 {
                    return by_latency.partial_cmp(&0.0).unwrap();
                }
                let rate_a = health_of(a, health)
                    .and_then(|health| health.success_rate)
                    .unwrap_or(0.0);
                let rate_b = health_of(b, health)
                    .and_then(|health| health.success_rate)
                    .unwrap_or(0.0);
                (rate_b - rate_a)
                    .partial_cmp(&0.0)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            usable
        };

    let order: Vec<Option<Tier>> = match features.tier {
        Tier::Fast => vec![
            Some(Tier::Fast),
            Some(Tier::Balanced),
            Some(Tier::Deep),
            None,
        ],
        Tier::Balanced => vec![Some(Tier::Balanced), Some(Tier::Deep), None],
        Tier::Deep => vec![Some(Tier::Deep), None],
    };

    for wanted in order {
        let candidates = candidates_for(
            if wanted == Some(Tier::Fast) {
                None
            } else {
                wanted
            },
            &mut skipped,
        );
        if candidates.is_empty() {
            continue;
        }
        let winner = match wanted {
            Some(Tier::Deep) | None => candidates.last().expect("non-empty"),
            Some(Tier::Balanced) => candidates[(candidates.len() - 1) / 2],
            _ => candidates.first().expect("non-empty"),
        };
        let skip_trace = skipped
            .iter()
            .map(|(reason, count)| format!("{count} {reason}"))
            .collect::<Vec<_>>()
            .join(", ");
        let escalated = if wanted != Some(features.tier) {
            format!(
                "escalated {}->{}; ",
                features.tier.as_str(),
                wanted.map(|tier| tier.as_str()).unwrap_or("any")
            )
        } else {
            String::new()
        };
        let picked_kind = match wanted {
            Some(Tier::Deep) | None => "strongest",
            Some(Tier::Balanced) => "median-priced",
            _ => "cheapest",
        };
        let why = format!(
            "{escalated}{}; picked {picked_kind} eligible of {}{}",
            features.summary,
            candidates.len(),
            if skip_trace.is_empty() {
                String::new()
            } else {
                format!("; skipped {skip_trace}")
            }
        );
        return Ok(PickResult {
            id: winner
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            tier: features.tier,
            why: text::slice(&why, 200),
        });
    }
    Err("No eligible text model in the catalog can serve this request".to_string())
}

pub fn agent(request: &Request, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let body = request.json()?;
    let features = classify(&body);

    // A catalog transport failure rejects the request; the status feed is
    // advisory and degrades to price-only routing on any failure.
    let catalog_response = pollinations.call("/v1/models?status=all", None)?;
    let status_response = pollinations.call("/models/status?minutes=30", None).ok();
    if !catalog_response.is_ok() {
        return Err(format!(
            "Model catalog request failed ({})",
            catalog_response.status
        ));
    }
    let catalog_json = catalog_response.json_body()?;
    let catalog = catalog_json
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let status_rows = match &status_response {
        Some(response) if response.is_ok() => response
            .json_body()?
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let health = aggregate_health(&status_rows);

    let choice = pick_model(&catalog, &health, &features)?;

    // `{ ...body, model }`: an existing model key keeps its position.
    let mut forwarded = body.as_object().cloned().unwrap_or_default();
    forwarded.insert("model".into(), Value::from(choice.id.as_str()));
    let upstream = pollinations.call(
        "/v1/responses",
        Some(post_json(
            &[("content-type", "application/json")],
            &Value::Object(forwarded),
        )),
    )?;

    let mut headers = upstream.headers.clone();
    set_header(&mut headers, "x-polyrouter-model", &choice.id);
    set_header(&mut headers, "x-polyrouter-tier", choice.tier.as_str());
    let safe_why: String = choice
        .why
        .chars()
        .map(|c| {
            if ('\x20'..='\x7e').contains(&c) {
                c
            } else {
                '?'
            }
        })
        .collect();
    set_header(&mut headers, "x-polyrouter-why", &safe_why);

    // The gateway strips upstream headers, so for non-streaming JSON
    // responses the trace also goes into the body as `polyrouter_trace`.
    let is_stream = body.get("stream") == Some(&Value::Bool(true));
    let content_type = upstream.header("content-type").unwrap_or("");
    if !is_stream && content_type.contains("application/json") {
        // Like the script, a JSON parse failure here propagates.
        let payload = upstream.json_body()?;
        if let Some(payload) = payload.as_object() {
            let mut payload = payload.clone();
            payload.insert(
                "polyrouter_trace".into(),
                json!({
                    "model": choice.id,
                    "tier": choice.tier.as_str(),
                    "why": choice.why
                }),
            );
            // The trace grows the body; a stale content-length would truncate.
            remove_header(&mut headers, "content-length");
            return Ok(Response {
                status: upstream.status,
                body: Value::Object(payload).to_string(),
                headers,
            });
        }
        // A non-object payload passes through unchanged.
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

    struct Entry<'a> {
        id: &'a str,
        price: f64,
        capabilities: &'a [&'a str],
        images: bool,
    }

    fn entry(id: &str, price: f64) -> Entry<'_> {
        Entry {
            id,
            price,
            capabilities: &[],
            images: false,
        }
    }

    fn catalog_of(entries: &[Entry]) -> Vec<Value> {
        entries
            .iter()
            .map(|entry| {
                json!({
                    "id": entry.id,
                    "category": "text",
                    "supported_endpoints": ["/v1/responses"],
                    "input_modalities": if entry.images { json!(["text", "image"]) } else { json!(["text"]) },
                    "capabilities": entry.capabilities,
                    "pricing": {
                        "promptTextTokens": (entry.price / 2.0).to_string(),
                        "completionTextTokens": (entry.price / 2.0).to_string()
                    }
                })
            })
            .collect()
    }

    /// Rollup rows for a model: n_req total, n5xx of them 5xx, optional p95.
    fn rollup_rows(model: &str, n_req: i64, n5xx: i64, p95: Option<f64>) -> Vec<Value> {
        vec![json!({
            "model": model,
            "event_type": "generate.text",
            "is_rollup": 1,
            "total_requests": n_req,
            "status_2xx": n_req - n5xx,
            "errors_4xx": 0,
            "errors_5xx": n5xx,
            "latency_p95_ms": p95.map(Value::from).unwrap_or(Value::Null)
        })]
    }

    fn no_health() -> HashMap<String, ModelHealth> {
        HashMap::new()
    }

    fn fast_features() -> RequestFeatures {
        classify(&json!({ "input": "hi" }))
    }

    #[test]
    fn classify_short_prompt_is_fast() {
        let features = classify(&json!({ "input": "What is 2+2?" }));
        assert_eq!(features.tier, Tier::Fast);
        assert!(!features.needs_tools);
        assert!(!features.needs_image);
    }

    #[test]
    fn classify_code_plus_reasoning_is_deep() {
        let features = classify(&json!({
            "input": "Analyze why this function deadlocks and explain step by step how to refactor it:\n```ts\nfunction lock() {}\n```"
        }));
        assert_eq!(features.tier, Tier::Deep);
    }

    #[test]
    fn classify_images_and_tools_lift_to_balanced() {
        let with_image = classify(&json!({
            "input": [
                {
                    "role": "user",
                    "content": [
                        { "type": "input_text", "text": "hi" },
                        { "type": "input_image", "image_url": "https://x/y.png" }
                    ]
                }
            ]
        }));
        assert_eq!(with_image.tier, Tier::Balanced);
        assert!(with_image.needs_image);

        let with_tools = classify(&json!({
            "input": "hi",
            "tools": [{ "type": "function", "name": "f" }]
        }));
        assert_eq!(with_tools.tier, Tier::Balanced);
        assert!(with_tools.needs_tools);
    }

    #[test]
    fn aggregate_health_sums_rollups_and_ignores_non_rollups() {
        let mut rows = rollup_rows("m", 6, 1, Some(800.0));
        rows.extend(rollup_rows("m", 4, 1, Some(1200.0)));
        rows.push(
            json!({ "model": "m", "is_rollup": 0, "total_requests": 999, "errors_5xx": 999 }),
        );
        let health = aggregate_health(&rows);
        let m = health.get("m").unwrap();
        assert_eq!(m.requests, 10.0);
        assert_eq!(m.success_rate, Some(0.8));
        assert_eq!(m.p95, Some(1200.0));
        assert!(!m.broken);
    }

    #[test]
    fn aggregate_health_marks_5xx_majority_broken_ignoring_4xx() {
        let broken = aggregate_health(&rollup_rows("bad", 10, 6, None));
        assert!(broken.get("bad").unwrap().broken);

        // Mostly 4xx (client faults): not broken.
        let client_faults = aggregate_health(&[json!({
            "model": "ok",
            "event_type": "generate.text",
            "is_rollup": 1,
            "total_requests": 10,
            "status_2xx": 1,
            "errors_4xx": 9,
            "errors_5xx": 0
        })]);
        assert!(!client_faults.get("ok").unwrap().broken);

        // Low traffic gets the benefit of the doubt even when all 5xx.
        let low_traffic = aggregate_health(&rollup_rows("new", 2, 2, None));
        assert!(!low_traffic.get("new").unwrap().broken);
    }

    #[test]
    fn pick_model_fast_takes_the_cheapest_eligible() {
        let catalog = catalog_of(&[
            entry("cheap", 0.0),
            entry("mid", 0.00001),
            Entry {
                capabilities: &["reasoning"],
                ..entry("pricey", 0.0001)
            },
        ]);
        let pick = pick_model(&catalog, &no_health(), &fast_features()).unwrap();
        assert_eq!(pick.id, "cheap");
        assert!(pick.why.contains("cheapest eligible of 3"), "{}", pick.why);
    }

    #[test]
    fn pick_model_broken_models_are_skipped_with_reasons() {
        let catalog = catalog_of(&[
            entry("cheap-down", 0.0),
            entry("cheap-also-down", 0.0),
            entry("cheap-ok", 0.000001),
        ]);
        let mut rows = rollup_rows("cheap-down", 8, 8, None);
        rows.extend(rollup_rows("cheap-also-down", 20, 12, None));
        let health = aggregate_health(&rows);
        let pick = pick_model(&catalog, &health, &fast_features()).unwrap();
        assert_eq!(pick.id, "cheap-ok");
        assert!(pick.why.contains("2 unhealthy (5xx)"), "{}", pick.why);
    }

    #[test]
    fn pick_model_community_agents_are_never_targets() {
        let mut agent_entry =
            catalog_of(&[entry("community/someone/triage-router", 0.0)])[0].clone();
        agent_entry
            .as_object_mut()
            .unwrap()
            .insert("community".into(), json!(true));
        let catalog = vec![
            agent_entry,
            catalog_of(&[entry("real-cheap", 0.00001)])[0].clone(),
        ];
        let pick = pick_model(&catalog, &no_health(), &fast_features()).unwrap();
        assert_eq!(pick.id, "real-cheap");
        assert!(pick.why.contains("1 community agent"), "{}", pick.why);

        // The id prefix alone is enough even without the flag.
        let prefix_only = catalog_of(&[entry("community/x/y", 0.0)]);
        let with_real: Vec<Value> = prefix_only
            .into_iter()
            .chain(catalog_of(&[entry("real2", 0.00001)]))
            .collect();
        assert_eq!(
            pick_model(&with_real, &no_health(), &fast_features())
                .unwrap()
                .id,
            "real2"
        );
    }

    #[test]
    fn pick_model_balanced_median_deep_priciest_reasoning() {
        let catalog = catalog_of(&[
            entry("a", 0.0),
            entry("b", 0.00001),
            entry("c", 0.00002),
            Entry {
                capabilities: &["reasoning"],
                ..entry("d", 0.00003)
            },
            Entry {
                capabilities: &["reasoning"],
                ..entry("e", 0.00004)
            },
        ]);
        // No model can call tools: the request genuinely cannot be served.
        assert!(pick_model(
            &catalog,
            &no_health(),
            &classify(&json!({ "input": "hi", "tools": [{ "type": "function" }] }))
        )
        .unwrap_err()
        .contains("No eligible"));

        let tool_catalog = catalog_of(&[
            entry("a", 0.0),
            Entry {
                capabilities: &["tool_calling"],
                ..entry("b", 0.00001)
            },
            Entry {
                capabilities: &["tool_calling"],
                ..entry("c", 0.00002)
            },
            Entry {
                capabilities: &["tool_calling", "reasoning"],
                ..entry("d", 0.00003)
            },
            Entry {
                capabilities: &["tool_calling", "reasoning"],
                ..entry("e", 0.00004)
            },
        ]);
        let median_pick = pick_model(
            &tool_catalog,
            &no_health(),
            &classify(&json!({ "input": "hi", "tools": [{ "type": "function" }] })),
        )
        .unwrap();
        assert_eq!(median_pick.id, "c");

        let deep_pick = pick_model(
            &tool_catalog,
            &no_health(),
            &classify(&json!({
                "input": "analyze and debug ```js\nclass A {}\n``` step by step, compare trade-offs"
            })),
        )
        .unwrap();
        assert_eq!(deep_pick.id, "e");
    }

    #[test]
    fn pick_model_empty_band_escalates_upward() {
        let catalog = catalog_of(&[
            Entry {
                capabilities: &["reasoning"],
                ..entry("only-reasoner", 0.00005)
            },
            entry("down", 0.0),
        ]);
        let health = aggregate_health(&rollup_rows("down", 9, 9, None));
        let deep_features = RequestFeatures {
            tier: Tier::Deep,
            needs_tools: false,
            needs_image: false,
            summary: "score 5".to_string(),
        };
        let pick = pick_model(&catalog, &health, &deep_features).unwrap();
        assert_eq!(pick.id, "only-reasoner");
        assert!(!pick.why.contains("escalated"), "{}", pick.why);
    }

    #[test]
    fn pick_model_latency_breaks_price_ties() {
        let catalog = catalog_of(&[entry("slow", 0.00001), entry("fast", 0.00001)]);
        let mut rows = rollup_rows("slow", 10, 0, Some(9000.0));
        rows.extend(rollup_rows("fast", 10, 0, Some(900.0)));
        let health = aggregate_health(&rows);
        let pick = pick_model(&catalog, &health, &fast_features()).unwrap();
        assert_eq!(pick.id, "fast");
    }

    #[test]
    fn pick_model_throws_when_everything_is_broken() {
        let catalog = catalog_of(&[entry("down", 0.0)]);
        let health = aggregate_health(&rollup_rows("down", 7, 7, None));
        assert!(pick_model(&catalog, &health, &fast_features())
            .unwrap_err()
            .contains("No eligible"));
    }

    #[test]
    fn agent_forwards_body_with_chosen_model_and_trace_headers() {
        let body = json!({
            "model": "afanasevmylife/polyrouter",
            "input": "hello there",
            "stream": true
        });
        let catalog = catalog_of(&[entry("cheap", 0.0), entry("pricey", 0.0001)]);
        let pollinations = MockPollinations::new(move |path, init| {
            if path == "/v1/models?status=all" {
                return Ok(Response::json(200, &json!({ "data": catalog.clone() })));
            }
            if path == "/models/status?minutes=30" {
                return Ok(Response::json(
                    200,
                    &json!({ "data": rollup_rows("pricey", 10, 9, None) }),
                ));
            }
            let _ = init;
            Ok(Response::text(200, "stream-body"))
        });
        let result = agent(&Request::new(&body.to_string()), &pollinations).unwrap();

        let calls = pollinations.recorded();
        let forwarded = calls
            .iter()
            .find(|call| call.path == "/v1/responses")
            .unwrap()
            .init
            .as_ref()
            .unwrap()
            .body_json()
            .unwrap();
        let mut expected = body.as_object().unwrap().clone();
        expected.insert("model".into(), json!("cheap"));
        assert_eq!(forwarded, Value::Object(expected));
        assert_eq!(result.header("x-polyrouter-model"), Some("cheap"));
        assert_eq!(result.header("x-polyrouter-tier"), Some("fast"));
        assert!(result
            .header("x-polyrouter-why")
            .unwrap_or("")
            .contains("simple prompt"));
        assert_eq!(result.status, 200);
        assert_eq!(result.body, "stream-body");
    }

    #[test]
    fn agent_routes_by_price_alone_when_status_feed_is_down() {
        let body = json!({
            "model": "afanasevmylife/polyrouter",
            "input": "hi"
        });
        // A 404 status feed is not ok: price-only routing.
        let pollinations = MockPollinations::new(move |path, init| {
            if path == "/v1/models?status=all" {
                return Ok(Response::json(
                    200,
                    &json!({ "data": catalog_of(&[entry("pricey", 0.0001), entry("cheap", 0.0)]) }),
                ));
            }
            if path == "/models/status?minutes=30" {
                return Ok(Response::text(404, "not found"));
            }
            let _ = init;
            Ok(Response::text(200, "ok"))
        });
        let result = agent(&Request::new(&body.to_string()), &pollinations).unwrap();
        assert_eq!(result.status, 200);
        let calls = pollinations.recorded();
        let forwarded = calls
            .iter()
            .find(|call| call.path == "/v1/responses")
            .unwrap()
            .init
            .as_ref()
            .unwrap()
            .body_json()
            .unwrap();
        assert_eq!(forwarded["model"], "cheap");
    }

    #[test]
    fn agent_rejecting_status_feed_still_degrades_to_price_only() {
        let body = json!({
            "model": "afanasevmylife/polyrouter",
            "input": "hi"
        });
        let pollinations = MockPollinations::new(move |path, init| {
            if path == "/v1/models?status=all" {
                return Ok(Response::json(
                    200,
                    &json!({ "data": catalog_of(&[entry("pricey", 0.0001), entry("cheap", 0.0)]) }),
                ));
            }
            if path == "/models/status?minutes=30" {
                return Err("status feed unreachable".to_string());
            }
            let _ = init;
            Ok(Response::text(200, "ok"))
        });
        let result = agent(&Request::new(&body.to_string()), &pollinations).unwrap();
        assert_eq!(result.status, 200);
        let calls = pollinations.recorded();
        let forwarded = calls
            .iter()
            .find(|call| call.path == "/v1/responses")
            .unwrap()
            .init
            .as_ref()
            .unwrap()
            .body_json()
            .unwrap();
        assert_eq!(forwarded["model"], "cheap");
    }

    #[test]
    fn agent_traced_json_responses_drop_stale_content_length() {
        let upstream_payload = json!({ "id": "resp_1", "output": [] }).to_string();
        let body = json!({
            "model": "afanasevmylife/polyrouter",
            "input": "hi"
        });
        let payload_for_mock = upstream_payload.clone();
        let pollinations = MockPollinations::new(move |path, _| {
            if path == "/v1/models?status=all" {
                return Ok(Response::json(
                    200,
                    &json!({ "data": catalog_of(&[entry("cheap", 0.0)]) }),
                ));
            }
            if path == "/models/status?minutes=30" {
                return Ok(Response::json(200, &json!({ "data": [] })));
            }
            Ok(Response {
                status: 200,
                body: payload_for_mock.clone(),
                headers: vec![
                    ("content-type".to_string(), "application/json".to_string()),
                    (
                        "content-length".to_string(),
                        payload_for_mock.len().to_string(),
                    ),
                ],
            })
        });
        let result = agent(&Request::new(&body.to_string()), &pollinations).unwrap();
        // The trace grew the body, so the original content-length is gone.
        assert!(result.header("content-length").is_none());
        assert!(result.body.len() > upstream_payload.len());
        let parsed: Value = serde_json::from_str(&result.body).unwrap();
        assert!(parsed.get("polyrouter_trace").is_some());
        assert_eq!(parsed["polyrouter_trace"]["model"], "cheap");
    }
}
