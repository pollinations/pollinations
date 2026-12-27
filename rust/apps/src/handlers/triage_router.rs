//! Port of `apps/agents/triage-router/agent.ts`.
//!
//! Routes incoming chat-style or responses-style bodies to a compatible model
//! from three capability pools, using catalog metadata, health signals, and a
//! trace in the response headers/body. The public health cache is module state
//! shared by consecutive callers, exactly like the TypeScript module-level
//! `cachedHealth`; `reset_signal_cache` mirrors `resetSignalCache()`.

use crate::http::{
    js_template_string, post_json, remove_header, set_header, Pollinations, Request, Response,
};
use crate::text;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Tier {
    Fast,
    Balanced,
    Deep,
}

impl Tier {
    fn as_str(self) -> &'static str {
        match self {
            Tier::Fast => "fast",
            Tier::Balanced => "balanced",
            Tier::Deep => "deep",
        }
    }
}

fn pool(tier: Tier) -> &'static [&'static str] {
    match tier {
        Tier::Fast => &[
            "amazon/nova-micro-v1",
            "openai/gpt-oss-20b",
            "openai/gpt-5-nano",
        ],
        Tier::Balanced => &[
            "deepseek/deepseek-v4.1-flash-1017",
            "openai/gpt-5.6-luna",
            "z-ai/glm-5.3-flash",
            "openai/gpt-5.4-nano",
        ],
        Tier::Deep => &[
            "deepseek/deepseek-v4-pro",
            "openai/gpt-5.6-sol",
            "x-ai/grok-4.3",
        ],
    }
}

fn escalation(tier: Tier) -> &'static [Tier] {
    match tier {
        Tier::Fast => &[Tier::Balanced, Tier::Deep],
        Tier::Balanced => &[Tier::Deep],
        Tier::Deep => &[],
    }
}

// ---------------------------------------------------------------------------
// Health cache (module state, mirroring `cachedHealth` + `resetSignalCache`)
// ---------------------------------------------------------------------------

struct CachedHealth {
    until_ms: i64,
    status: HashMap<String, Value>,
}

static CACHED_HEALTH: OnceLock<Mutex<Option<CachedHealth>>> = OnceLock::new();

fn cached_health() -> &'static Mutex<Option<CachedHealth>> {
    CACHED_HEALTH.get_or_init(|| Mutex::new(None))
}

/// `resetSignalCache()` — drops the shared health cache.
pub fn reset_signal_cache() {
    *cached_health().lock().unwrap() = None;
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/// `num(value, fallback = 0)`: strings go through `Number(...)` (full parse,
/// empty string is 0, non-numeric is NaN), numbers must be finite, everything
/// else falls back.
fn num_or(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let parsed = if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            };
            if parsed.is_finite() {
                parsed
            } else {
                fallback
            }
        }
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .unwrap_or(fallback),
        _ => fallback,
    }
}

fn num(value: Option<&Value>) -> f64 {
    num_or(value, 0.0)
}

fn code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?-u)```|\bfunction\b|\bclass\b|\bimport\b").unwrap())
}

fn hard_words_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?-u)\b(architect|architecture|design|derive|prove|refactor|research|compare|analyz|analys|strateg|debug|optimi|migrat|benchmark|trade-?off|review)\b",
        )
        .unwrap()
    })
}

// ---------------------------------------------------------------------------
// Signals: catalog + health
// ---------------------------------------------------------------------------

/// `loadCatalog` — any failure yields whatever was collected (usually empty).
fn load_catalog(pollinations: &dyn Pollinations) -> HashMap<String, Value> {
    let mut models = HashMap::new();
    let Ok(catalog) = pollinations.call("/v1/models", None) else {
        return models;
    };
    if catalog.is_ok() {
        if let Ok(payload) = catalog.json_body() {
            if let Some(data) = payload.get("data").and_then(Value::as_array) {
                for model in data {
                    if let Some(id) = model.get("id").and_then(Value::as_str) {
                        models.insert(id.to_string(), model.clone());
                    }
                }
            }
        }
    }
    models
}

/// `loadHealth` — cached for 60s when the last fetch produced any rows;
/// failures and empty results are not cached.
fn load_health(pollinations: &dyn Pollinations) -> HashMap<String, Value> {
    {
        let cache = cached_health().lock().unwrap();
        if let Some(cached) = cache.as_ref() {
            if now_millis() < cached.until_ms {
                return cached.status.clone();
            }
        }
    }
    let mut status = HashMap::new();
    let Ok(health) = pollinations.call("/models/status?minutes=30", None) else {
        return status;
    };
    if health.is_ok() {
        if let Ok(payload) = health.json_body() {
            if let Some(data) = payload.get("data").and_then(Value::as_array) {
                for row in data {
                    if row.get("is_rollup").and_then(Value::as_f64) == Some(1.0) {
                        if let Some(model) = row.get("model").and_then(Value::as_str) {
                            status.insert(model.to_string(), row.clone());
                        }
                    }
                }
            }
        }
    }
    if !status.is_empty() {
        *cached_health().lock().unwrap() = Some(CachedHealth {
            until_ms: now_millis() + 60_000,
            status: status.clone(),
        });
    }
    status
}

fn price_of(model: Option<&Value>) -> f64 {
    let Some(pricing) = model
        .and_then(|model| model.get("pricing"))
        .and_then(Value::as_object)
    else {
        return 0.0;
    };
    num(pricing.get("promptTextTokens")) + num(pricing.get("completionTextTokens"))
}

struct Penalty {
    penalty: f64,
    note: String,
}

/// `penaltyOf` — health rows degrade a model's effective price.
fn penalty_of(row: Option<&Value>) -> Penalty {
    let Some(row) = row else {
        return Penalty {
            penalty: 1.0,
            note: "no recent traffic".to_string(),
        };
    };
    if num(row.get("total_requests")) < 5.0 {
        return Penalty {
            penalty: 1.0,
            note: "no recent traffic".to_string(),
        };
    }
    let outcomes = num(row.get("status_2xx")) + num(row.get("errors_5xx"));
    if outcomes < 5.0 {
        return Penalty {
            penalty: 1.0,
            note: "no recent outcomes".to_string(),
        };
    }
    let err_rate = num(row.get("errors_5xx")) / outcomes;
    let ok_rate = num(row.get("status_2xx")) / outcomes;
    let rescue_rate = num(row.get("fallback_rescues")) / num(row.get("served")).max(1.0);
    let p95 = num(row.get("latency_p95_ms"));
    let tps = num(row.get("tokens_per_second"));
    let latency = if p95 > 45_000.0 {
        1.0 + (p95 - 45_000.0) / 45_000.0
    } else {
        1.0
    };
    let slow_tail = if ok_rate < 0.5 {
        1.0 + 4.0 * (1.0 - ok_rate)
    } else {
        1.0
    };
    let throughput = if tps > 0.0 && tps < 10.0 {
        1.0 + (10.0 - tps) / 10.0
    } else {
        1.0
    };
    let penalty =
        (1.0 + 6.0 * err_rate) * (1.0 + 3.0 * rescue_rate) * latency * slow_tail * throughput;
    let mut notes = vec![format!("{:.0}% ok", ok_rate * 100.0)];
    if err_rate > 0.0 {
        notes.push(format!("{:.1}% 5xx", err_rate * 100.0));
    }
    if let Some(raw) = row.get("fallback_rescues") {
        if num(Some(raw)) > 0.0 {
            notes.push(format!("{} rescues", js_template_string(raw)));
        }
    }
    if p95 > 0.0 {
        notes.push(format!("p95 {}s", (p95 / 1000.0).round()));
    }
    if tps > 0.0 {
        notes.push(format!("{:.0} tok/s", tps));
    }
    Penalty {
        penalty,
        note: notes.join(", "),
    }
}

// ---------------------------------------------------------------------------
// Input text / images (triage-router flavours)
// ---------------------------------------------------------------------------

/// `textOf` — arrays join with "\n" (no filtering); objects prefer `text`,
/// then `content`, then `parts`.
fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| text_of(Some(item)))
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Object(object)) => {
            if let Some(text) = object.get("text").and_then(Value::as_str) {
                return text.to_string();
            }
            if object.contains_key("content") {
                return text_of(object.get("content"));
            }
            if object.contains_key("parts") {
                return text_of(object.get("parts"));
            }
            String::new()
        }
        _ => String::new(),
    }
}

/// `hasImage` — arrays recurse; objects match `type` containing "image" or
/// the presence of `image_url` / `input_image`, else recurse into values.
fn has_image(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Array(items)) => items.iter().any(|item| has_image(Some(item))),
        Some(Value::Object(object)) => {
            let kind = object.get("type").and_then(Value::as_str).unwrap_or("");
            if kind.contains("image") {
                return true;
            }
            if object.contains_key("image_url") {
                return true;
            }
            if object.contains_key("input_image") {
                return true;
            }
            object.values().any(|value| has_image(Some(value)))
        }
        _ => false,
    }
}

/// `promptText` — `[textOf(input), textOf(messages), instructions ?? ""]`
/// filtered by truthiness and joined with "\n".
fn prompt_text(body: &Value) -> String {
    let instructions = match body.get("instructions") {
        None | Some(Value::Null) => String::new(),
        Some(other) => js_template_string(other),
    };
    [
        text_of(body.get("input")),
        text_of(body.get("messages")),
        instructions,
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("\n")
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

struct Classification {
    tier: Tier,
    #[allow(dead_code)]
    why: String,
}

/// `classify` — picks the starting tier from prompt shape.
fn classify(body: &Value) -> Classification {
    let text = prompt_text(body);
    let chars = text::len(&text) as u64;
    let tools = body
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| tools.len())
        .unwrap_or(0) as u64;
    let image = has_image(body.get("input")) || has_image(body.get("messages"));
    let code = code_re().is_match(&text);
    let hard = hard_words_re().is_match(&text);
    if chars > 2400 || (hard && chars > 800 && (code || tools > 0)) {
        return Classification {
            tier: Tier::Deep,
            why: format!(
                "long or complex input ({} chars{}{}{})",
                chars,
                if code { ", code" } else { "" },
                if tools > 0 {
                    format!(", {} tools", tools)
                } else {
                    String::new()
                },
                if hard { ", reasoning ask" } else { "" }
            ),
        };
    }
    if image {
        return Classification {
            tier: Tier::Balanced,
            why: "image input needs a vision model".to_string(),
        };
    }
    if tools > 0 {
        return Classification {
            tier: Tier::Balanced,
            why: format!("{} tool(s) to drive", tools),
        };
    }
    if chars < 320 && !code {
        return Classification {
            tier: Tier::Fast,
            why: format!("short plain request ({} chars)", chars),
        };
    }
    Classification {
        tier: Tier::Balanced,
        why: format!("ordinary request ({} chars)", chars),
    }
}

// ---------------------------------------------------------------------------
// Ranking and picking
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Candidate {
    id: String,
    price: f64,
    penalty: f64,
    score: f64,
    note: String,
}

struct Ranked {
    candidates: Vec<Candidate>,
    rejected: Vec<Candidate>,
    need_vision: bool,
    tokens: u64,
}

/// `rank` — evaluates one pool against catalog + health signals.
fn rank(
    tier: Tier,
    body: &Value,
    models: &HashMap<String, Value>,
    status: &HashMap<String, Value>,
) -> Ranked {
    let path = "/v1/responses";
    let need_vision = has_image(body.get("input")) || has_image(body.get("messages"));
    let tokens = ((text::len(&prompt_text(body)) + 3) / 4) as u64;
    let mut candidates = Vec::new();
    let mut rejected = Vec::new();
    for &id in pool(tier) {
        let info = models.get(id);
        let penalty = penalty_of(status.get(id));
        let price = price_of(info);
        let candidate = Candidate {
            id: id.to_string(),
            price,
            penalty: penalty.penalty,
            score: price * penalty.penalty,
            note: penalty.note,
        };
        if !models.is_empty() && info.is_none() {
            rejected.push(Candidate {
                note: "not in catalog".to_string(),
                ..candidate
            });
            continue;
        }
        let endpoints = info
            .and_then(|info| info.get("supported_endpoints"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !endpoints.is_empty()
            && !endpoints
                .iter()
                .any(|endpoint| endpoint.as_str() == Some(path))
        {
            rejected.push(Candidate {
                note: format!("no {}", path),
                ..candidate
            });
            continue;
        }
        let has_vision = info
            .and_then(|info| info.get("input_modalities"))
            .and_then(Value::as_array)
            .map(|modalities| {
                modalities
                    .iter()
                    .any(|modality| modality.as_str() == Some("image"))
            })
            .unwrap_or(false);
        if need_vision && !has_vision {
            rejected.push(Candidate {
                note: "no image input".to_string(),
                ..candidate
            });
            continue;
        }
        if let Some(context_length) = info
            .and_then(|info| info.get("context_length"))
            .and_then(Value::as_f64)
        {
            if context_length != 0.0 && context_length < tokens as f64 * 1.5 {
                rejected.push(Candidate {
                    note: "context too small".to_string(),
                    ..candidate
                });
                continue;
            }
        }
        candidates.push(candidate);
    }
    Ranked {
        candidates,
        rejected,
        need_vision,
        tokens,
    }
}

struct Decision {
    tier: Tier,
    model: String,
    why: String,
    pool: String,
    degraded: Vec<String>,
}

/// `pick` — chooses a candidate, escalating to the next tier when a pool has
/// no usable candidate.
fn pick(
    tier: Tier,
    body: &Value,
    models: &HashMap<String, Value>,
    status: &HashMap<String, Value>,
) -> Result<Decision, String> {
    let ranked = rank(tier, body, models, status);
    if ranked.candidates.is_empty() {
        if let Some(next) = escalation(tier).first() {
            let upgraded = pick(*next, body, models, status)?;
            return Ok(Decision {
                tier: upgraded.tier,
                model: upgraded.model,
                why: format!(
                    "{}; no usable {} candidate{}",
                    upgraded.why,
                    tier.as_str(),
                    if ranked.need_vision {
                        " with image input"
                    } else {
                        ""
                    }
                ),
                pool: upgraded.pool,
                degraded: upgraded.degraded,
            });
        }
        return Err("No compatible model in the router pools can serve this request".to_string());
    }
    let healthy: Vec<&Candidate> = ranked
        .candidates
        .iter()
        .filter(|candidate| candidate.penalty < 6.0)
        .collect();
    let usable: Vec<&Candidate> = if healthy.is_empty() {
        ranked.candidates.iter().collect()
    } else {
        healthy
    };
    let degraded: Vec<String> = ranked
        .candidates
        .iter()
        .filter(|candidate| candidate.penalty >= 6.0)
        .map(|candidate| candidate.id.clone())
        .collect();
    let chosen = if tier == Tier::Deep {
        let mut sorted = usable.clone();
        sorted.sort_by(|a, b| {
            b.price
                .partial_cmp(&a.price)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        sorted[0]
    } else {
        let mut sorted = usable.clone();
        sorted.sort_by(|a, b| {
            a.score
                .partial_cmp(&b.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        sorted[0]
    };
    let pool = ranked
        .candidates
        .iter()
        .map(|candidate| {
            format!(
                "{}{}=\"{:.3}\" ({})",
                candidate.id,
                if candidate.id == chosen.id { "*" } else { "" },
                candidate.score * 1e9,
                candidate.note
            )
        })
        .collect::<Vec<_>>()
        .join(" | ");
    let tier_reason = match tier {
        Tier::Deep => "strongest healthy model",
        Tier::Fast => "cheapest healthy model",
        Tier::Balanced => "cheapest healthy model that fits",
    };
    let skipped = if ranked.rejected.is_empty() {
        String::new()
    } else {
        format!(
            "; skipped {}",
            ranked
                .rejected
                .iter()
                .map(|rejected| format!("{} ({})", rejected.id, rejected.note))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let why = format!(
        "{} at {} tier; {}; ~{} input tokens{}",
        tier_reason,
        tier.as_str(),
        chosen.note,
        ranked.tokens,
        skipped
    );
    Ok(Decision {
        tier,
        model: chosen.id.clone(),
        why,
        pool,
        degraded,
    })
}

// ---------------------------------------------------------------------------
// Forwarding + tracing
// ---------------------------------------------------------------------------

/// `asResponses` — converts chat-style `messages` into responses-style
/// `input`; bodies that already carry `input` pass through untouched.
fn as_responses(body: &Value) -> Value {
    if body.get("input").is_some() {
        return body.clone();
    }
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let input: Vec<Value> = messages
        .iter()
        .filter(|message| !message.is_null() && (message.is_object() || message.is_array()))
        .map(|message| match message.get("content") {
            Some(Value::String(content)) => {
                let mut record = message.as_object().cloned().unwrap_or_default();
                record.insert(
                    "content".to_string(),
                    json!([{ "type": "input_text", "text": content }]),
                );
                Value::Object(record)
            }
            _ => message.clone(),
        })
        .collect();
    let mut rest = Map::new();
    if let Some(object) = body.as_object() {
        for (key, value) in object {
            if key != "messages" && key != "max_tokens" {
                rest.insert(key.clone(), value.clone());
            }
        }
    }
    rest.insert(
        "input".to_string(),
        if input.is_empty() {
            json!([{ "role": "user", "content": [{ "type": "input_text", "text": "" }] }])
        } else {
            Value::Array(input)
        },
    );
    if let Some(max_tokens) = body.get("max_tokens") {
        rest.insert("max_output_tokens".to_string(), max_tokens.clone());
    }
    Value::Object(rest)
}

/// `forward` — POSTs the body with `model` to `/v1/responses`.
fn forward(body: &Value, model: &str, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let mut forwarded = body.as_object().cloned().unwrap_or_default();
    forwarded.insert("model".to_string(), Value::from(model));
    pollinations.call(
        "/v1/responses",
        Some(post_json(
            &[("content-type", "application/json")],
            &Value::Object(forwarded),
        )),
    )
}

/// `withTrace` — attaches the routing decision to response headers and, for
/// JSON answers, to the body as a `router` field.
fn with_trace(response: Response, decision: &Decision, escalated: &str) -> Response {
    let mut router = Map::new();
    router.insert("model".to_string(), Value::from(decision.model.as_str()));
    router.insert("tier".to_string(), Value::from(decision.tier.as_str()));
    router.insert("why".to_string(), Value::from(decision.why.as_str()));
    if !decision.pool.is_empty() {
        router.insert(
            "pool".to_string(),
            Value::from(text::slice(&decision.pool, 900)),
        );
    }
    if !decision.degraded.is_empty() {
        router.insert(
            "degraded".to_string(),
            Value::Array(
                decision
                    .degraded
                    .iter()
                    .map(|id| Value::from(id.as_str()))
                    .collect(),
            ),
        );
    }
    if !escalated.is_empty() {
        router.insert("escalated_to".to_string(), Value::from(escalated));
    }
    let mut headers = response.headers.clone();
    set_header(&mut headers, "x-router-model", &decision.model);
    set_header(&mut headers, "x-router-tier", decision.tier.as_str());
    set_header(
        &mut headers,
        "x-router-why",
        &text::slice(&decision.why, 900),
    );
    if !decision.pool.is_empty() {
        set_header(
            &mut headers,
            "x-router-pool",
            &text::slice(&decision.pool, 900),
        );
    }
    if !decision.degraded.is_empty() {
        set_header(
            &mut headers,
            "x-router-degraded",
            &decision.degraded.join(", "),
        );
    }
    if !escalated.is_empty() {
        set_header(&mut headers, "x-router-escalated-to", escalated);
    }
    let content_type = response.header("content-type").unwrap_or("");
    if !content_type.contains("application/json") {
        // Non-JSON (e.g. SSE) answers pass through with their bytes and
        // content-length untouched.
        return Response {
            status: response.status,
            body: response.body,
            headers,
        };
    }
    remove_header(&mut headers, "content-length");
    match response.json_body() {
        Ok(payload) => {
            let mut merged = payload.as_object().cloned().unwrap_or_default();
            merged.insert("router".to_string(), Value::Object(router));
            Response::json_with_headers(response.status, &Value::Object(merged), headers)
        }
        Err(_) => {
            let body = json!({
                "error": { "message": "Router could not read the model answer" },
                "router": Value::Object(router),
            });
            Response::json_with_headers(response.status, &body, headers)
        }
    }
}

// ---------------------------------------------------------------------------
// Agent entry point
// ---------------------------------------------------------------------------

/// `agent` — classify, pick, and forward with tier escalation on 429/5xx/422
/// or transport failure.
pub fn agent(request: &Request, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let body = as_responses(&request.json()?);
    let models = load_catalog(pollinations);
    let status = load_health(pollinations);
    let start = classify(&body);
    let mut decision = pick(start.tier, &body, &models, &status)?;
    let mut escalated = String::new();
    let mut last: Option<Response> = None;
    let mut tiers = vec![start.tier];
    tiers.extend_from_slice(escalation(start.tier));
    for tier in tiers {
        if tier != start.tier {
            decision = pick(tier, &body, &models, &status)?;
            escalated = decision.model.clone();
        }
        let response = forward(&body, &decision.model, pollinations).ok();
        let succeeded = response.as_ref().is_some_and(|response| {
            response.status != 429 && response.status < 500 && response.status != 422
        });
        if succeeded {
            return Ok(with_trace(response.unwrap(), &decision, &escalated));
        }
        last = response;
    }
    let Some(last) = last else {
        let mut response = Response::json(
            502,
            &json!({
                "error": {
                    "message": "Router could not reach any model",
                    "type": "router_error",
                }
            }),
        );
        set_header(&mut response.headers, "x-router-model", &decision.model);
        return Ok(response);
    };
    Ok(with_trace(last, &decision, &escalated))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::MockPollinations;
    use std::cell::Cell;
    use std::rc::Rc;
    use std::sync::Mutex;

    /// The health cache is module-global state; serialize tests that touch it
    /// so parallel test threads cannot pollute each other's call counts.
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn test_lock() -> std::sync::MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn models_fixture() -> Vec<Value> {
        let responses = json!(["/v1/chat/completions", "/v1/responses"]);
        vec![
            json!({
                "id": "amazon/nova-micro-v1",
                "supported_endpoints": ["/v1/chat/completions"],
                "input_modalities": ["text"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0", "completionTextTokens": "0" }
            }),
            json!({
                "id": "openai/gpt-oss-20b",
                "supported_endpoints": responses,
                "input_modalities": ["text"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0.00000005", "completionTextTokens": "0.00000018" }
            }),
            json!({
                "id": "openai/gpt-5-nano",
                "supported_endpoints": responses,
                "input_modalities": ["text"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0.0000000375", "completionTextTokens": "0.0000003" }
            }),
            json!({
                "id": "deepseek/deepseek-v4.1-flash-1017",
                "supported_endpoints": responses,
                "input_modalities": ["text", "image"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0.00000022", "completionTextTokens": "0.00000066" }
            }),
            json!({
                "id": "openai/gpt-5.6-luna",
                "supported_endpoints": responses,
                "input_modalities": ["text", "image"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0.00000015", "completionTextTokens": "0.0000009" }
            }),
            json!({
                "id": "deepseek/deepseek-v4-pro",
                "supported_endpoints": responses,
                "input_modalities": ["text"],
                "context_length": 1_048_576,
                "pricing": { "promptTextTokens": "0.00000132", "completionTextTokens": "0.00000396" }
            }),
            json!({
                "id": "openai/gpt-5.6-sol",
                "supported_endpoints": responses,
                "input_modalities": ["text", "image"],
                "context_length": 1_050_000,
                "pricing": { "promptTextTokens": "0.000001666667", "completionTextTokens": "0.00001" }
            }),
        ]
    }

    fn status_row(model: &str, overrides: Value) -> Value {
        let mut row = json!({
            "is_rollup": 1,
            "model": model,
            "total_requests": 100,
            "status_2xx": 100,
            "errors_5xx": 0,
            "served": 100,
            "fallback_rescues": 0,
            "latency_p95_ms": 8000,
            "tokens_per_second": 60
        });
        if let (Some(row), Some(overrides)) = (row.as_object_mut(), overrides.as_object()) {
            for (key, value) in overrides {
                row.insert(key.clone(), value.clone());
            }
        }
        row
    }

    fn healthy_fixture() -> Vec<Value> {
        models_fixture()
            .iter()
            .map(|model| status_row(model["id"].as_str().unwrap(), json!({})))
            .collect()
    }

    fn harness(
        models: Vec<Value>,
        status: Vec<Value>,
        respond: impl Fn(&Value) -> Response + 'static,
    ) -> MockPollinations {
        MockPollinations::new(move |path: &str, init: Option<&crate::http::RequestInit>| {
            if path == "/v1/models" {
                return Ok(Response::json(200, &json!({ "data": models.clone() })));
            }
            if path.starts_with("/models/status") {
                return Ok(Response::json(200, &json!({ "data": status.clone() })));
            }
            let body = match init {
                Some(init) => init.body_json().unwrap_or(Value::Null),
                None => Value::Null,
            };
            Ok(respond(&body))
        })
    }

    fn ok_respond(_body: &Value) -> Response {
        Response::json(200, &json!({ "ok": true }))
    }

    fn forwarded_bodies(pollinations: &MockPollinations) -> Vec<Value> {
        pollinations
            .recorded()
            .into_iter()
            .filter(|call| call.path == "/v1/responses")
            .map(|call| call.init.unwrap().body_json().unwrap())
            .collect()
    }

    #[test]
    fn consecutive_callers_share_health_but_use_own_permissions() {
        let _guard = test_lock();
        reset_signal_cache();
        let health_calls = Rc::new(Cell::new(0));
        for id in ["openai/gpt-oss-20b", "openai/gpt-5-nano"] {
            let models: Vec<Value> = models_fixture()
                .into_iter()
                .filter(|model| model["id"].as_str() == Some(id))
                .collect();
            let health_calls = Rc::clone(&health_calls);
            let pollinations = MockPollinations::new(
                move |path: &str, init: Option<&crate::http::RequestInit>| {
                    if path.starts_with("/models/status") {
                        health_calls.set(health_calls.get() + 1);
                    }
                    if path == "/v1/models" {
                        return Ok(Response::json(200, &json!({ "data": models.clone() })));
                    }
                    if path.starts_with("/models/status") {
                        return Ok(Response::json(200, &json!({ "data": healthy_fixture() })));
                    }
                    let _ = init;
                    Ok(ok_respond(&Value::Null))
                },
            );
            agent(&Request::new(r#"{"input": "Hello"}"#), &pollinations).unwrap();
            let forwarded = forwarded_bodies(&pollinations);
            assert_eq!(forwarded.len(), 1);
            assert_eq!(forwarded[0]["model"].as_str(), Some(id));
        }
        assert_eq!(health_calls.get(), 1);
    }

    #[test]
    fn health_failures_are_retried_and_success_expires() {
        let _guard = test_lock();
        reset_signal_cache();
        let calls = Rc::new(Cell::new(0));
        let calls_mock = Rc::clone(&calls);
        let pollinations =
            MockPollinations::new(move |path: &str, init: Option<&crate::http::RequestInit>| {
                if path.starts_with("/models/status") {
                    calls_mock.set(calls_mock.get() + 1);
                    if calls_mock.get() == 1 {
                        return Err("health unavailable".to_string());
                    }
                    return Ok(Response::json(200, &json!({ "data": healthy_fixture() })));
                }
                if path == "/v1/models" {
                    return Ok(Response::json(200, &json!({ "data": models_fixture() })));
                }
                let _ = init;
                Ok(ok_respond(&Value::Null))
            });
        let route = || agent(&Request::new(r#"{"input": "Hello"}"#), &pollinations);
        // First health fetch fails and is not cached.
        assert_eq!(route().unwrap().status, 200);
        assert_eq!(calls.get(), 1);
        // Second fetch succeeds and is cached for 60s.
        route().unwrap();
        assert_eq!(calls.get(), 2);
        // Third call reuses the cache.
        route().unwrap();
        assert_eq!(calls.get(), 2);
        // Expire the cache entry directly (the TS test mocks timers).
        {
            let mut cache = cached_health().lock().unwrap();
            if let Some(cached) = cache.as_mut() {
                cached.until_ms = 0;
            }
        }
        route().unwrap();
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn short_plain_request_goes_to_cheapest_healthy_fast_model() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), ok_respond);
        let response = agent(
            &Request::new(r#"{"input": "Say hello in one word."}"#),
            &pollinations,
        )
        .unwrap();
        assert_eq!(response.header("x-router-tier"), Some("fast"));
        assert_eq!(
            response.header("x-router-model"),
            Some("openai/gpt-oss-20b")
        );
        assert!(response
            .header("x-router-why")
            .unwrap()
            .contains("cheapest healthy"));
    }

    #[test]
    fn chat_style_body_is_answered_through_responses_api() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), ok_respond);
        let response = agent(
            &Request::new(r#"{"messages": [{"role": "user", "content": "Say hello."}]}"#),
            &pollinations,
        )
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.header("x-router-tier"), Some("fast"));
        let forwarded = forwarded_bodies(&pollinations);
        assert_eq!(forwarded.len(), 1);
        assert_eq!(
            forwarded[0]["input"],
            json!([{
                "role": "user",
                "content": [{ "type": "input_text", "text": "Say hello." }]
            }])
        );
    }

    #[test]
    fn unprocessable_escalates_without_losing_images_roles_instructions() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), |body| {
            if body["model"].as_str() == Some("deepseek/deepseek-v4.1-flash-1017") {
                Response::json(422, &json!({ "error": { "message": "no" } }))
            } else {
                ok_respond(body)
            }
        });
        let response = agent(
            &Request::new(
                r#"{
                    "instructions": "Describe only what is visible",
                    "input": [
                        { "role": "assistant", "content": "Please send the picture" },
                        { "role": "user", "content": [{ "type": "input_image", "image_url": "https://example.com/pic.png" }] }
                    ]
                }"#,
            ),
            &pollinations,
        )
        .unwrap();
        assert_eq!(response.status, 200);
        let forwarded = forwarded_bodies(&pollinations);
        assert_eq!(forwarded.len(), 2);
        assert_eq!(forwarded[1]["model"].as_str(), Some("openai/gpt-5.6-sol"));
        assert_eq!(
            forwarded[1]["instructions"],
            "Describe only what is visible"
        );
        assert_eq!(forwarded[1]["input"], forwarded[0]["input"]);
        assert!(response.header("x-router-input-normalized").is_none());
    }

    #[test]
    fn empty_vision_pool_never_falls_back_to_text_only() {
        let _guard = test_lock();
        reset_signal_cache();
        let text_only: Vec<Value> = models_fixture()
            .into_iter()
            .map(|mut model| {
                model["input_modalities"] = json!(["text"]);
                model
            })
            .collect();
        let pollinations = harness(text_only, healthy_fixture(), ok_respond);
        let result = agent(
            &Request::new(
                r#"{"input": [{ "type": "input_text", "text": "Describe this" }, { "type": "input_image", "image_url": "https://example.com/pic.png" }]}"#,
            ),
            &pollinations,
        );
        let error = result.unwrap_err();
        assert!(error.contains("No compatible model"));
        assert_eq!(forwarded_bodies(&pollinations).len(), 0);
    }

    #[test]
    fn adding_json_trace_removes_original_content_length() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), |_body| Response {
            status: 200,
            body: r#"{"output": []}"#.to_string(),
            headers: vec![
                ("content-type".to_string(), "application/json".to_string()),
                ("content-length".to_string(), "13".to_string()),
            ],
        });
        let response = agent(&Request::new(r#"{"input": "Hello"}"#), &pollinations).unwrap();
        assert!(response.header("content-length").is_none());
        let body: Value = serde_json::from_str(&response.body).unwrap();
        assert_eq!(body["router"]["tier"].as_str(), Some("fast"));
    }

    #[test]
    fn streamed_answers_keep_bytes_and_content_length() {
        let _guard = test_lock();
        reset_signal_cache();
        let payload = "data: {\"choices\": []}\n\n";
        let pollinations = harness(models_fixture(), healthy_fixture(), move |_body| Response {
            status: 200,
            body: payload.to_string(),
            headers: vec![
                ("content-type".to_string(), "text/event-stream".to_string()),
                ("content-length".to_string(), payload.len().to_string()),
            ],
        });
        let response = agent(&Request::new(r#"{"input": "Hello"}"#), &pollinations).unwrap();
        assert_eq!(response.body, payload);
        assert_eq!(
            response.header("content-length"),
            Some(payload.len().to_string().as_str())
        );
    }

    #[test]
    fn long_coding_request_goes_to_strongest_healthy_deep_model() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), ok_respond);
        let input = format!(
            "```ts\n{}",
            "Please review this function, compare it against the rest of the module and refactor the duplicate ".repeat(30)
        );
        let request = Request::new(&json!({ "input": input }).to_string());
        let response = agent(&request, &pollinations).unwrap();
        assert_eq!(response.header("x-router-tier"), Some("deep"));
        assert_eq!(
            response.header("x-router-model"),
            Some("openai/gpt-5.6-sol")
        );
        assert!(response
            .header("x-router-why")
            .unwrap()
            .contains("strongest healthy"));
    }

    #[test]
    fn image_request_is_routed_to_a_vision_model() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), ok_respond);
        let response = agent(
            &Request::new(
                r#"{"input": [
                    { "type": "input_text", "text": "What is in this image?" },
                    { "type": "input_image", "image_url": "https://example.com/pic.png" }
                ]}"#,
            ),
            &pollinations,
        )
        .unwrap();
        assert_eq!(
            response.header("x-router-model"),
            Some("deepseek/deepseek-v4.1-flash-1017")
        );
        assert_eq!(response.header("x-router-tier"), Some("balanced"));
    }

    #[test]
    fn degrading_model_loses_to_healthy_sibling() {
        let _guard = test_lock();
        reset_signal_cache();
        let status: Vec<Value> = models_fixture()
            .iter()
            .map(|model| {
                let id = model["id"].as_str().unwrap();
                if id == "openai/gpt-oss-20b" {
                    status_row(id, json!({ "status_2xx": 10, "errors_5xx": 90 }))
                } else {
                    status_row(id, json!({}))
                }
            })
            .collect();
        let pollinations = harness(models_fixture(), status, ok_respond);
        let response = agent(
            &Request::new(r#"{"messages": [{"role": "user", "content": "Say hello."}]}"#),
            &pollinations,
        )
        .unwrap();
        assert_eq!(response.header("x-router-model"), Some("openai/gpt-5-nano"));
        assert!(response
            .header("x-router-degraded")
            .unwrap()
            .contains("openai/gpt-oss-20b"));
    }

    #[test]
    fn server_error_escalates_one_tier_and_reports_it() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), |body| {
            if body["model"].as_str() == Some("openai/gpt-oss-20b") {
                Response::json(503, &json!({ "error": { "message": "down" } }))
            } else {
                ok_respond(body)
            }
        });
        let response = agent(
            &Request::new(r#"{"input": "Say hello in one word."}"#),
            &pollinations,
        )
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(forwarded_bodies(&pollinations).len(), 2);
        assert_eq!(
            response.header("x-router-escalated-to"),
            Some("deepseek/deepseek-v4.1-flash-1017")
        );
    }

    #[test]
    fn answer_carries_routing_trace_in_body() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), |_body| {
            Response::json(200, &json!({ "output": [], "model": "openai/gpt-oss-20b" }))
        });
        let response = agent(
            &Request::new(r#"{"input": "Say hello in one word."}"#),
            &pollinations,
        )
        .unwrap();
        let body: Value = serde_json::from_str(&response.body).unwrap();
        assert_eq!(body["router"]["model"].as_str(), Some("openai/gpt-oss-20b"));
        assert_eq!(body["router"]["tier"].as_str(), Some("fast"));
        assert!(body["router"]["why"]
            .as_str()
            .unwrap()
            .contains("cheapest healthy"));
        assert_eq!(
            response.header("x-router-model"),
            Some("openai/gpt-oss-20b")
        );
    }

    #[test]
    fn original_request_is_forwarded_unchanged_apart_from_model() {
        let _guard = test_lock();
        reset_signal_cache();
        let pollinations = harness(models_fixture(), healthy_fixture(), ok_respond);
        let original = json!({
            "input": "Say hello in one word.",
            "instructions": "Always reply with exactly OK.",
            "max_output_tokens": 12,
            "stream": false,
            "user": "user_123"
        });
        let response = agent(&Request::new(&original.to_string()), &pollinations).unwrap();
        assert_eq!(response.status, 200);
        let forwarded = forwarded_bodies(&pollinations);
        assert_eq!(forwarded.len(), 1);
        let mut expected = original.as_object().cloned().unwrap();
        expected.insert("model".to_string(), Value::from("openai/gpt-oss-20b"));
        assert_eq!(forwarded[0], Value::Object(expected));
    }
}
