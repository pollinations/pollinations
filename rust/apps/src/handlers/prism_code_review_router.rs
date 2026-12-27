//! Port of `apps/agents/prism-code-review-router/agent.ts`.
//!
//! Picks the model that answers each request, then answers as that model.
//! Classification is local and deterministic (regex + size features); model
//! selection uses the live `/v1/models` catalog and `/models/status` health
//! rows plus the caller's visible balance as an estimated budget.
//!
//! Throws (`Err`) when the catalog fails or no eligible model exists. The
//! original's `console.log` trace line is not reproduced; the same trace
//! travels in the `x-pollinations-router-reason` header.

use crate::http::{
    js_number, js_template_string, js_truthy, post_json, remove_header, set_header, Pollinations,
    Request, Response,
};
use crate::text;
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::OnceLock;

const MIN_HEALTH_SAMPLE: f64 = 10.0;
const MAX_5XX_RATE: f64 = 0.1;
const MIN_SUCCESS_RATE: f64 = 95.0;
const LARGE_REQUEST_CHARS: usize = 24_000;
const CHARS_PER_TOKEN: f64 = 3.0;
const BALANCE_SAFETY: f64 = 2.0;
const DEFAULT_COMPLETION_TOKENS: f64 = 500.0;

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

macro_rules! regex {
    ($name:ident, $pattern:literal) => {
        fn $name() -> &'static Regex {
            static REGEX: OnceLock<Regex> = OnceLock::new();
            REGEX.get_or_init(|| Regex::new($pattern).expect("classification regex"))
        }
    };
}

// The caller lowercases the text before classifying, so the patterns are
// lowercase and case-sensitive, like the script. `(?-u)` keeps `\b` ASCII.
regex!(
    code_re,
    r"(?-u)typescript|javascript|python|rust|golang|java|kotlin|swift|c\+\+|c#|php|ruby|sql|graphql|function|class|api|sdk|library|package|dependency|test|bug|compile|implement|debug"
);
regex!(
    review_re,
    r"(?-u)pull request|\bpr\b|diff|patch|review|merge|regression|changed files|code review|test failure|failing test"
);
regex!(
    security_re,
    r"(?-u)security|auth|oauth|permission|secret|credential|injection|vulnerability|\bcve\b|xss|csrf|cryptograph|privacy|token"
);
regex!(
    deep_re,
    r"(?-u)architecture|migration|refactor|distributed|concurrency|race condition|performance|deadlock|database schema|production|outage|incident|root cause|trade-?off|investigate|benchmark|scale|scaling|postmortem|threat model|compliance|multi-tenant|eventual consistency"
);
regex!(
    ops_re,
    r"(?-u)docker|kubernetes|k8s|terraform|cloudflare|aws|gcp|azure|ci/cd|github actions|deploy|deployment|infrastructure|monitoring|observability|rollback"
);
regex!(
    planning_re,
    r"(?-u)design|plan|roadmap|specification|requirements|estimate|break down|milestone|acceptance criteria|technical decision|adr|rfc"
);
regex!(
    data_re,
    r"(?-u)\betl\b|pipeline|analytics|warehouse|dashboard|transform|parse|extract|dataset"
);
regex!(
    writing_re,
    r"(?-u)documentation|readme|changelog|release notes|tutorial|how-to|explain|summarize|rewrite|proofread|grammar|translate|brainstorm|copywriting|marketing|blog|story|caption"
);
regex!(hunks_re, r"(?m)^@@");
regex!(diff_lines_re, r"(?m)^[+-][^\n]");

/// `textOf`: flatten a value to text, keeping empty parts (no filtering).
pub fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(string)) => string.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| text_of(Some(item)))
            .collect::<Vec<_>>()
            .join(" "),
        Some(Value::Object(object)) => ["text", "content", "input", "output"]
            .iter()
            .map(|key| text_of(object.get(*key)))
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

/// Requests that carry image parts need image-capable models.
pub fn has_image_part(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Array(items)) => items.iter().any(|item| has_image_part(Some(item))),
        Some(Value::Object(object)) => {
            if object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind.contains("image"))
            {
                return true;
            }
            object.values().any(|value| has_image_part(Some(value)))
        }
        _ => false,
    }
}

/// Unified-diff signals: `@@` hunk headers and +/- payload lines.
fn diff_signals(text: &str) -> (usize, usize) {
    (
        hunks_re().find_iter(text).count(),
        diff_lines_re().find_iter(text).count(),
    )
}

/// Local deterministic classification of the (already lowercased) text.
pub fn classify(text: &str) -> (Tier, String) {
    let code = code_re().is_match(text);
    let review = review_re().is_match(text);
    let security = security_re().is_match(text);
    let deep = deep_re().is_match(text);
    let ops = ops_re().is_match(text);
    let planning = planning_re().is_match(text);
    let data = data_re().is_match(text);
    let writing = writing_re().is_match(text);

    let (hunks, diff_lines) = diff_signals(text);
    let diff_payload = hunks >= 2 || diff_lines >= 20;
    let size = text::len(text);

    if security {
        return (Tier::Deep, "security-sensitive change".to_string());
    }
    if review && deep {
        return (Tier::Deep, "architectural PR analysis".to_string());
    }
    if deep && ops {
        return (
            Tier::Deep,
            "high-impact systems or operations work".to_string(),
        );
    }
    if size > LARGE_REQUEST_CHARS {
        return (Tier::Deep, "large-context request".to_string());
    }
    if review {
        return (Tier::Balanced, "code review or diff context".to_string());
    }
    if deep {
        let tier = if diff_payload || size > 8000 {
            Tier::Deep
        } else {
            Tier::Balanced
        };
        return (tier, "non-trivial engineering depth".to_string());
    }
    if planning || ops {
        return (
            Tier::Balanced,
            if planning {
                "design and planning work"
            } else {
                "infrastructure or deployment task"
            }
            .to_string(),
        );
    }
    // Small code questions stay cheap: keyword matches alone don't justify a
    // mid-tier model when the payload is tiny.
    if code && size < 500 && !data {
        return (Tier::Fast, "small targeted coding request".to_string());
    }
    if code || data {
        return (
            Tier::Balanced,
            "multi-step engineering or data task".to_string(),
        );
    }
    (
        Tier::Fast,
        if writing {
            "documentation or language task"
        } else {
            "short general request"
        }
        .to_string(),
    )
}

/// `Number(value ?? Infinity)`, kept only when finite and non-negative.
fn price(value: Option<&Value>) -> f64 {
    let parsed = match value {
        None | Some(Value::Null) => f64::INFINITY,
        Some(other) => js_number(Some(other)),
    };
    if parsed.is_finite() && parsed >= 0.0 {
        parsed
    } else {
        f64::INFINITY
    }
}

pub fn token_cost(model: &Value) -> f64 {
    price(model.pointer("/pricing/promptTextTokens"))
        + price(model.pointer("/pricing/completionTextTokens"))
}

/// Only explicitly zero-priced token rates count as free.
pub fn is_free(model: &Value) -> bool {
    token_cost(model) == 0.0
}

/// `Number(pricing?.field ?? Infinity)` for cost estimates.
fn number_or_infinity(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => f64::INFINITY,
        Some(other) => js_number(Some(other)),
    }
}

/// Estimated USD cost of this request on a model, at catalog prices.
pub fn estimate_cost(model: &Value, prompt_tokens: f64, completion_tokens: f64) -> f64 {
    if is_free(model) {
        return 0.0;
    }
    prompt_tokens * number_or_infinity(model.pointer("/pricing/promptTextTokens"))
        + completion_tokens * number_or_infinity(model.pointer("/pricing/completionTextTokens"))
}

pub fn supports_reasoning(model: &Value) -> bool {
    includes(model.get("capabilities"), "reasoning")
        || includes(model.get("supported_parameters"), "reasoning_effort")
}

fn includes(value: Option<&Value>, expected: &str) -> bool {
    value
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(expected)))
}

/// `(value ?? default).includes(expected)`; `??` catches an explicit null too.
/// A present non-array is treated as not including (the script would throw on
/// malformed catalog entries).
fn includes_or(value: Option<&Value>, expected: &str, default: &[&str]) -> bool {
    match value {
        None | Some(Value::Null) => default.contains(&expected),
        Some(value) => includes(Some(value), expected),
    }
}

/// Degrade detection: only positive evidence of degradation excludes a model.
pub fn is_healthy(model: &Value, status: Option<&Value>) -> bool {
    if let Some(health) = model.get("health") {
        if let Some(status_value) = health.get("status") {
            if js_truthy(status_value) {
                let kind = status_value.as_str().unwrap_or("");
                if kind != "healthy" && kind != "unknown" {
                    return false;
                }
            }
        }
        // `success_rate !== undefined && !== null` — a present null is skipped.
        if let Some(rate) = health.get("success_rate").filter(|value| !value.is_null()) {
            let requests = health
                .get("requests")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            if requests >= MIN_HEALTH_SAMPLE {
                if let Some(rate) = rate.as_f64() {
                    if rate < MIN_SUCCESS_RATE {
                        return false;
                    }
                }
                // A non-numeric rate compares false in JS and passes.
            }
        }
    }
    if let Some(status) = status {
        let total = status
            .get("total_requests")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        if total >= MIN_HEALTH_SAMPLE {
            let errors = status
                .get("errors_5xx")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            if errors / total > MAX_5XX_RATE {
                return false;
            }
            // `(status.status_2xx ?? 0) === 0`: an absent or null status_2xx
            // counts as zero and is unhealthy; a non-numeric value fails the
            // strict `===` comparison and passes.
            let zero_2xx = match status.get("status_2xx") {
                None | Some(Value::Null) => true,
                Some(Value::Number(number)) => number.as_f64() == Some(0.0),
                Some(_) => false,
            };
            if zero_2xx {
                return false;
            }
        }
    }
    true
}

/// The caller's wallet, read before any routing decision.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Budget {
    pub balance: f64,
    pub max_cost: f64,
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
}

fn model_id(model: &Value) -> String {
    model
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn context_length(model: &Value) -> f64 {
    model
        .get("context_length")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
}

/// Pick a concrete model id for the request.
///
/// Policy, in order: hard capability gates (health, Responses-API support,
/// context fit, modality, tools) → estimated wallet budget → free-community
/// preference with automatic switchover on degradation, cost ranking for
/// fast/balanced, reasoning-first quality ranking for deep.
pub fn choose(
    models: &[Value],
    statuses: &[Value],
    tier: Tier,
    body: &Value,
    budget: Option<&Budget>,
) -> Result<(String, String), String> {
    let status_by_model: HashMap<String, &Value> = statuses
        .iter()
        .filter(|row| row.get("is_rollup").and_then(Value::as_f64) == Some(1.0))
        .filter_map(|row| {
            row.get("model")
                .and_then(Value::as_str)
                .map(|model| (model.to_string(), row))
        })
        .collect();

    let text = [body.get("instructions"), body.get("input")]
        .iter()
        .map(|value| text_of(*value))
        .collect::<Vec<_>>()
        .join(" ");
    let needs_tools = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    let needs_image = has_image_part(body.get("input"));
    let max_output = match body.get("max_output_tokens") {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(DEFAULT_COMPLETION_TOKENS),
        _ => DEFAULT_COMPLETION_TOKENS,
    };
    let min_context = (text::len(&text) as f64 / CHARS_PER_TOKEN).ceil() + max_output;

    let eligible: Vec<&Value> = models
        .iter()
        .filter(|model| {
            model.get("category").and_then(Value::as_str) == Some("text")
                && !model.get("agent").is_some_and(js_truthy)
                && token_cost(model).is_finite()
                && is_healthy(
                    model,
                    status_by_model
                        .get(model.get("id").and_then(Value::as_str).unwrap_or(""))
                        .copied(),
                )
                // The router forwards to the stateless Responses API.
                && includes_or(model.get("supported_endpoints"), "/v1/responses", &[])
                && context_length(model) >= min_context
                && includes_or(model.get("input_modalities"), "text", &["text"])
                && (!needs_image
                    || includes_or(model.get("input_modalities"), "image", &[]))
                && (!needs_tools
                    || model.get("tools").is_some_and(js_truthy)
                    || includes(model.get("capabilities"), "tool_calling"))
        })
        .collect();
    if eligible.is_empty() {
        return Err("no eligible model".to_string());
    }

    // Prefer models whose estimated request cost fits the visible wallet budget.
    let mut pool = eligible.clone();
    let mut budget_note = String::new();
    if let Some(budget) = budget {
        let affordable: Vec<&Value> = eligible
            .iter()
            .copied()
            .filter(|model| {
                estimate_cost(model, budget.prompt_tokens, budget.completion_tokens)
                    <= budget.max_cost
            })
            .collect();
        if !affordable.is_empty() {
            if affordable.len() < eligible.len() {
                pool = affordable;
                budget_note = format!(
                    "; wallet estimate (balance {}, budget {:.4})",
                    budget.balance, budget.max_cost
                );
            }
        } else {
            // Nothing fits the cap — route to the cheapest so the caller gets
            // a real answer if it lands under budget, or a clean 402 if broke.
            let mut sorted = eligible.clone();
            sorted.sort_by(|a, b| {
                estimate_cost(a, budget.prompt_tokens, budget.completion_tokens)
                    .partial_cmp(&estimate_cost(
                        b,
                        budget.prompt_tokens,
                        budget.completion_tokens,
                    ))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            let cheapest = sorted[0];
            return Ok((
                model_id(cheapest),
                format!(
                    "no model fits estimated budget {:.4}; cheapest eligible request",
                    budget.max_cost
                ),
            ));
        }
    }

    // Deep tier pays for quality: reasoning-capable models first, then the
    // largest context, then the highest listed price.
    if tier == Tier::Deep {
        let mut ranked = pool.clone();
        ranked.sort_by(|a, b| {
            let reasoning = (supports_reasoning(b) as i32) - (supports_reasoning(a) as i32);
            if reasoning != 0 {
                return reasoning.cmp(&0);
            }
            let context = context_length(b) - context_length(a);
            // A NaN difference is falsy in the script's `||` chain.
            if context != 0.0 && !context.is_nan() {
                return context.partial_cmp(&0.0).unwrap();
            }
            let cost = token_cost(b) - token_cost(a);
            if cost != 0.0 && !cost.is_nan() {
                return cost.partial_cmp(&0.0).unwrap();
            }
            std::cmp::Ordering::Equal
        });
        let selected = ranked[0];
        let reasoning = supports_reasoning(selected);
        let context = match selected.pointer("/context_length") {
            None | Some(Value::Null) => "?".to_string(),
            Some(value) => js_template_string(value),
        };
        return Ok((
            model_id(selected),
            format!(
                "strongest affordable model ({}, {} ctx){}",
                if reasoning {
                    "reasoning-capable"
                } else {
                    "largest context"
                },
                context,
                budget_note
            ),
        ));
    }

    // Fast/balanced tiers prefer free community models, switching away when a
    // community model degrades, then rank by live token price: lowest for
    // fast, median for balanced.
    let free: Vec<&Value> = pool
        .iter()
        .copied()
        .filter(|model| is_free(model))
        .collect();
    let priced: Vec<&Value> = if free.is_empty() {
        pool.clone()
    } else {
        free.clone()
    };
    let mut ranked = priced;
    ranked.sort_by(|a, b| {
        token_cost(a)
            .partial_cmp(&token_cost(b))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let selected = if tier == Tier::Fast {
        ranked.first()
    } else {
        ranked.get((ranked.len() - 1) / 2)
    };
    let Some(selected) = selected else {
        return Err("no eligible model".to_string());
    };
    Ok((
        model_id(selected),
        format!(
            "{} tier; {} at {} live token price{}",
            tier.as_str(),
            if free.is_empty() {
                "healthy catalog model"
            } else {
                "healthy free community model"
            },
            if tier == Tier::Fast {
                "lowest"
            } else {
                "median"
            },
            budget_note
        ),
    ))
}

struct Catalog {
    models: Vec<Value>,
    statuses: Vec<Value>,
}

fn load_catalog(pollinations: &dyn Pollinations) -> Result<Catalog, String> {
    // The status feed is advisory: a network failure must degrade to
    // price-only routing, not abort the request.
    let models_response = pollinations.call("/v1/models", None)?;
    let status_response = pollinations.call("/models/status?minutes=30", None).ok();
    if !models_response.is_ok() {
        return Err(format!(
            "models catalog failed ({})",
            models_response.status
        ));
    }
    let models_json = models_response.json_body()?;
    let statuses = match &status_response {
        Some(response) if response.is_ok() => response
            .json_body()?
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    Ok(Catalog {
        models: models_json
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        statuses,
    })
}

/// Read the caller's balance before routing. `None` when the balance isn't
/// visible — routing then proceeds uncapped instead of failing.
fn load_balance(pollinations: &dyn Pollinations) -> Option<f64> {
    let response = pollinations.call("/account/balance", None).ok()?;
    if !response.is_ok() {
        return None;
    }
    let data = response.json_body().ok()?;
    let balance = data.get("balance").and_then(Value::as_f64)?;
    if balance >= 0.0 {
        Some(balance)
    } else {
        None
    }
}

/// Append the engineering rubric for non-trivial work. Only balanced and deep
/// get it — fast requests are usually one-shot questions.
fn rubric_for(tier: Tier) -> &'static str {
    if tier == Tier::Fast {
        return "";
    }
    "\n\nbe rigorous and useful: separate confirmed facts from hypotheses, state assumptions, and never invent repository context. for code, pr, or diff work, prioritize correctness, security, regressions, data loss, concurrency, performance, api compatibility, maintainability, accessibility, observability, and missing tests; cite exact files, symbols, or hunks when available and explain impact, confidence, and a practical fix. for plans and operations work, include risks, rollback, verification, and edge cases. for data work, validate nulls, boundaries, and reproducibility."
}

pub fn agent(request: &Request, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let body = request.json()?;

    let text = [
        body.get("instructions"),
        body.get("input"),
        body.get("messages"),
    ]
    .iter()
    .map(|value| text_of(*value))
    .collect::<Vec<_>>()
    .join(" ");
    let (tier, reason) = classify(&text.to_lowercase());

    // Wallet information guides selection; actual usage and gateway billing
    // decide the charge.
    let balance = load_balance(pollinations);
    let prompt_tokens = (text::len(&text) as f64 / CHARS_PER_TOKEN).ceil();
    let completion_tokens = match body.get("max_output_tokens") {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(DEFAULT_COMPLETION_TOKENS),
        _ => DEFAULT_COMPLETION_TOKENS,
    };
    let budget = balance.map(|balance| Budget {
        balance,
        max_cost: balance / BALANCE_SAFETY,
        prompt_tokens,
        completion_tokens,
    });

    let catalog = load_catalog(pollinations)?;
    let (model, routed_reason) = choose(
        &catalog.models,
        &catalog.statuses,
        tier,
        &body,
        budget.as_ref(),
    )?;

    // Note: the Responses API body schema rejects `reasoning_effort`, so
    // deep-tier rigor comes from the rubric and reasoning-capable models.
    // `{ ...body, model, instructions }`: existing keys keep their position.
    let mut routed_body = body.as_object().cloned().unwrap_or_default();
    routed_body.insert("model".into(), Value::from(model.as_str()));
    let instructions = body
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("");
    routed_body.insert(
        "instructions".into(),
        Value::from(format!("{instructions}{}", rubric_for(tier))),
    );

    let trace = format!(
        "{reason}; {routed_reason}{}",
        match balance {
            None => "; balance=private".to_string(),
            Some(balance) => format!("; balance={balance}"),
        }
    );

    let response = pollinations.call(
        "/v1/responses",
        Some(post_json(
            &[("content-type", "application/json")],
            &Value::Object(routed_body),
        )),
    )?;

    // The forwarded body is re-streamed verbatim, so length/encoding headers
    // are stale; the trace travels in router headers.
    let mut headers = response.headers.clone();
    remove_header(&mut headers, "content-length");
    remove_header(&mut headers, "content-encoding");
    set_header(&mut headers, "x-pollinations-router", "prism");
    set_header(&mut headers, "x-pollinations-router-model", &model);
    set_header(&mut headers, "x-pollinations-router-tier", tier.as_str());
    set_header(&mut headers, "x-pollinations-router-reason", &trace);
    Ok(Response {
        status: response.status,
        body: response.body,
        headers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::MockPollinations;
    use serde_json::json;

    fn model(id: &str, extra: Value) -> Value {
        let mut model = json!({
            "id": id,
            "category": "text",
            "context_length": 100000,
            "input_modalities": ["text"],
            "supported_endpoints": ["/v1/responses"],
            "pricing": { "promptTextTokens": "0.000001", "completionTextTokens": "0.000002" }
        });
        for (key, value) in extra.as_object().unwrap() {
            model
                .as_object_mut()
                .unwrap()
                .insert(key.clone(), value.clone());
        }
        model
    }

    #[test]
    fn images_and_tools_are_detected_from_the_request() {
        let body = json!({
            "input": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_image",
                            "image_url": "https://example.com/a.png"
                        }
                    ]
                }
            ],
            "tools": [{ "type": "function", "name": "lookup" }]
        });
        let capable = model(
            "capable",
            json!({
                "input_modalities": ["text", "image"],
                "capabilities": ["tool_calling"]
            }),
        );
        assert_eq!(
            choose(
                &[model("plain", json!({})), capable],
                &[],
                Tier::Fast,
                &body,
                None
            )
            .unwrap()
            .0,
            "capable"
        );
        assert!(
            choose(&[model("plain", json!({}))], &[], Tier::Fast, &body, None)
                .unwrap_err()
                .contains("no eligible")
        );
    }

    #[test]
    fn unknown_prices_and_agents_cannot_masquerade_as_free() {
        let real = model("real", json!({}));
        assert_eq!(
            choose(
                &[
                    model("unknown", json!({ "pricing": {} })),
                    model("agent", json!({ "agent": true })),
                    real
                ],
                &[],
                Tier::Fast,
                &json!({ "input": "hello" }),
                None
            )
            .unwrap()
            .0,
            "real"
        );
    }

    #[test]
    fn output_context_is_checked_even_when_the_wallet_is_private() {
        assert!(choose(
            &[model("small", json!({ "context_length": 600 }))],
            &[],
            Tier::Fast,
            &json!({ "input": "hello", "max_output_tokens": 1000 }),
            None
        )
        .unwrap_err()
        .contains("no eligible"));
    }

    #[test]
    fn wallet_estimate_limits_deep_selection_to_affordable_candidates() {
        let expensive = model(
            "expensive",
            json!({
                "capabilities": ["reasoning"],
                "pricing": { "promptTextTokens": "1", "completionTextTokens": "1" }
            }),
        );
        let budget = Budget {
            balance: 1.0,
            max_cost: 0.5,
            prompt_tokens: 100.0,
            completion_tokens: 500.0,
        };
        assert_eq!(
            choose(
                &[expensive, model("cheap", json!({}))],
                &[],
                Tier::Deep,
                &json!({ "input": "audit" }),
                Some(&budget)
            )
            .unwrap()
            .0,
            "cheap"
        );
    }

    #[test]
    fn free_community_providers_are_allowed_but_unhealthy_ones_are_skipped() {
        let free = model(
            "community/free",
            json!({
                "pricing": { "promptTextTokens": "0", "completionTextTokens": "0" }
            }),
        );
        assert_eq!(
            choose(
                &[free.clone(), model("paid", json!({}))],
                &[],
                Tier::Fast,
                &json!({ "input": "hello" }),
                None
            )
            .unwrap()
            .0,
            free["id"]
        );
        assert_eq!(
            choose(
                &[free.clone(), model("paid", json!({}))],
                &[json!({
                    "model": free["id"],
                    "is_rollup": 1,
                    "total_requests": 40,
                    "status_2xx": 0,
                    "errors_5xx": 40
                })],
                Tier::Fast,
                &json!({ "input": "hello" }),
                None
            )
            .unwrap()
            .0,
            "paid"
        );
    }

    #[test]
    fn private_balance_and_unavailable_status_preserve_history_and_sse() {
        let body = json!({
            "input": [
                {
                    "type": "function_call",
                    "call_id": "c1",
                    "name": "lookup",
                    "arguments": "{}"
                },
                { "type": "function_call_output", "call_id": "c1", "output": "sunny" }
            ],
            "tools": [{ "type": "function", "name": "lookup" }],
            "stream": true
        });
        let pollinations = MockPollinations::new(|path, _| {
            if path == "/account/balance" {
                return Ok(Response::text(403, "private"));
            }
            if path == "/v1/models" {
                return Ok(Response::json(
                    200,
                    &json!({ "data": [model("capable", json!({ "capabilities": ["tool_calling"] }))] }),
                ));
            }
            if path.starts_with("/models/status") {
                return Err("offline".to_string());
            }
            Ok(Response {
                status: 200,
                body: "data: unchanged\n\n".to_string(),
                headers: vec![("content-type".to_string(), "text/event-stream".to_string())],
            })
        });
        let response = agent(&Request::new(&body.to_string()), &pollinations).unwrap();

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
        assert_eq!(forwarded["input"], body["input"]);
        assert_eq!(forwarded["tools"], body["tools"]);
        assert_eq!(forwarded["model"], "capable");
        assert_eq!(response.body, "data: unchanged\n\n");
        assert_eq!(response.header("x-pollinations-router"), Some("prism"));
        assert_eq!(
            response.header("x-pollinations-router-model"),
            Some("capable")
        );
        assert_eq!(response.header("x-pollinations-router-tier"), Some("fast"));
        assert!(response
            .header("x-pollinations-router-reason")
            .unwrap()
            .contains("balance=private"));
    }

    #[test]
    fn an_empty_catalog_never_dispatches_an_unchecked_fallback() {
        let pollinations = MockPollinations::new(|path, _| {
            if path == "/account/balance" {
                return Ok(Response::text(403, "private"));
            }
            Ok(Response::json(200, &json!({ "data": [] })))
        });
        assert!(agent(&Request::new(r#"{"input": "hello"}"#), &pollinations)
            .unwrap_err()
            .contains("no eligible"));
    }

    #[test]
    fn absent_status_2xx_counts_as_zero_and_null_fields_use_defaults() {
        let model = model("m", json!({}));
        // `(status.status_2xx ?? 0) === 0`: a status row without any 2xx count
        // is unhealthy once it has a real sample.
        let row = json!({
            "is_rollup": 1,
            "model": "m",
            "total_requests": 100,
            "errors_5xx": 0
        });
        assert!(!is_healthy(&model, Some(&row)));
        let mut with_2xx = row.clone();
        with_2xx["status_2xx"] = json!(100);
        assert!(is_healthy(&model, Some(&with_2xx)));
        let mut null_2xx = row.clone();
        null_2xx["status_2xx"] = Value::Null;
        assert!(!is_healthy(&model, Some(&null_2xx)));
        // `?? default` also catches an explicit null, like the script.
        assert!(includes_or(None, "text", &["text"]));
        assert!(includes_or(Some(&Value::Null), "text", &["text"]));
        assert!(!includes_or(Some(&json!(["image"])), "text", &["text"]));
    }
}
