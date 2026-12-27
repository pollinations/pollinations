use std::collections::HashMap;

use async_stream::stream;
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Path, Request, State},
    http::{header, request::Parts, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use pollinations_registry::{
    build_usage_headers, has_explicit_prompt_cache_hit, openai_usage_to_usage, OpenAIUsage, Usage,
};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::{proxy, AppState};

const DEFAULT_TEXT_MODEL: &str = "openai/gpt-5.4-nano";
const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 100 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
const INVALID_RESPONSE: &str =
    "Chat Completions provider returned an invalid response or omitted usage";
const INVALID_TERMINAL_USAGE: &str =
    "Chat Completions provider returned invalid or omitted terminal usage";
const STREAM_ENDED_WITHOUT_USAGE: &str = "Chat Completions provider ended without terminal usage";
const CONTENT_POLICY: &str = "Upstream rejected generation for content policy";
const INVALID_STREAM: &str =
    "Chat Completions provider returned a non-SSE response for a streaming request";
const INVALID_TEXT: &str = "Unrecognized response format from text model";

#[derive(Clone, Copy, PartialEq, Eq)]
enum ResponseKind {
    Chat,
    Text,
}

pub async fn chat_completions(State(state): State<AppState>, request: Request) -> Response {
    handle_chat(state, request, ResponseKind::Chat).await
}

pub async fn text_content(State(state): State<AppState>, request: Request) -> Response {
    handle_chat(state, request, ResponseKind::Text).await
}

pub async fn simple_text(
    State(state): State<AppState>,
    Path(prompt): Path<String>,
    request: Request,
) -> Response {
    let (parts, _body) = request.into_parts();
    let query = query_values(parts.uri.query());
    let value = match simple_request_value(&prompt, &query) {
        Ok(value) => value,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    prepare_and_forward(&state, parts, value, ResponseKind::Text).await
}

async fn handle_chat(state: AppState, request: Request, kind: ResponseKind) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, MAX_REQUEST_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds the 32 MiB limit",
            )
        }
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(error) => {
            return error_response(StatusCode::BAD_REQUEST, format!("Invalid JSON: {error}"));
        }
    };
    prepare_and_forward(&state, parts, value, kind).await
}

async fn prepare_and_forward(
    state: &AppState,
    mut parts: Parts,
    mut value: Value,
    kind: ResponseKind,
) -> Response {
    let (streaming, requested_model) = match validate_chat_request(&value) {
        Ok(request) => request,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    let endpoint = match kind {
        ResponseKind::Chat => "/v1/chat/completions",
        ResponseKind::Text => "/text",
    };
    let models = match resolve_models(state, &requested_model, endpoint) {
        Ok(models) => models,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    value["model"] = json!(models.join(","));

    parts.method = Method::POST;
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let body = match serde_json::to_vec(&value) {
        Ok(body) => body,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let request = Request::from_parts(parts, Body::from(body));
    let response = proxy::forward(
        state,
        request,
        state.gen_upstream.url("/v1/chat/completions"),
    )
    .await;
    if !response.status().is_success() {
        return response;
    }

    let model_used = response
        .headers()
        .get("x-model-used")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(&models[0])
        .to_owned();
    if streaming {
        return stream_response(response, model_used);
    }
    json_response(response, kind, &model_used).await
}

fn validate_message(value: &Value) -> Result<(), String> {
    let message = value
        .as_object()
        .ok_or_else(|| "Each message must be an object".to_owned())?;
    let role = message
        .get("role")
        .and_then(Value::as_str)
        .ok_or_else(|| "Each message must have a string role".to_owned())?;
    let content = message.get("content");
    match role {
        "system" | "developer" | "user" => {
            validate_message_content(
                content.ok_or_else(|| format!("{role} message requires content"))?,
                false,
            )?;
        }
        "assistant" => {
            if let Some(content) = content {
                validate_message_content(content, true)?;
            }
        }
        "tool" => {
            validate_message_content(
                content.ok_or_else(|| "tool message requires content".to_owned())?,
                true,
            )?;
            if !message.get("tool_call_id").is_some_and(Value::is_string) {
                return Err("tool message requires a string tool_call_id".to_owned());
            }
        }
        "function" => {
            let content = content.ok_or_else(|| "function message requires content".to_owned())?;
            if !(content.is_string() || content.is_null()) {
                return Err("function message content must be a string or null".to_owned());
            }
            if !message.get("name").is_some_and(Value::is_string) {
                return Err("function message requires a string name".to_owned());
            }
        }
        _ => return Err(format!("Unsupported message role: {role}")),
    }
    Ok(())
}

fn validate_message_content(content: &Value, nullable: bool) -> Result<(), String> {
    if content.is_null() {
        return if nullable {
            Ok(())
        } else {
            Err("Message content cannot be null".to_owned())
        };
    }
    if content.is_string() {
        return Ok(());
    }
    let parts = content
        .as_array()
        .ok_or_else(|| "Message content must be a string or array".to_owned())?;
    if parts.is_empty() {
        return Err("Message content array must not be empty".to_owned());
    }
    for part in parts {
        if !part
            .as_object()
            .is_some_and(|part| part.get("type").is_some_and(Value::is_string))
        {
            return Err("Each content part must be an object with a string type".to_owned());
        }
    }
    Ok(())
}

fn validate_chat_request(value: &Value) -> Result<(bool, String), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    let messages = object
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| "messages must be an array".to_owned())?;
    for message in messages {
        validate_message(message)?;
    }

    if let Some(system) = object.get("system") {
        if !(system.is_string() || system.is_null()) {
            return Err("system must be a string or null".to_owned());
        }
    }
    if let Some(safe) = object.get("safe") {
        match safe {
            Value::String(value) => validate_safe_tokens(value)?,
            Value::Bool(_) | Value::Null => {}
            _ => return Err("safe must be a string, boolean, or null".to_owned()),
        }
    }

    let model = match object.get("model") {
        None => DEFAULT_TEXT_MODEL.to_owned(),
        Some(Value::String(model)) if !model.is_empty() => model.clone(),
        Some(Value::String(_)) => return Err("model must not be empty".to_owned()),
        Some(_) => return Err("model must be a string".to_owned()),
    };
    let streaming = match object.get("stream") {
        None => false,
        Some(Value::Bool(stream)) => *stream,
        Some(Value::Null) => false,
        Some(_) => return Err("stream must be a boolean".to_owned()),
    };

    for (key, minimum, maximum) in [
        ("frequency_penalty", -2.0, 2.0),
        ("presence_penalty", -2.0, 2.0),
        ("repetition_penalty", 0.0, 2.0),
        ("temperature", 0.0, 2.0),
        ("top_p", 0.0, 1.0),
    ] {
        if let Some(value) = object.get(key) {
            if value.is_null() {
                continue;
            }
            let number = value
                .as_f64()
                .ok_or_else(|| format!("{key} must be a number"))?;
            if !number.is_finite() || !(minimum..=maximum).contains(&number) {
                return Err(format!("{key} must be {minimum}-{maximum}"));
            }
        }
    }
    for key in ["max_tokens", "max_completion_tokens", "top_logprobs"] {
        if let Some(value) = object.get(key) {
            if value.is_null() {
                continue;
            }
            let number = value
                .as_u64()
                .ok_or_else(|| format!("{key} must be a nonnegative integer"))?;
            if key == "top_logprobs" && number > 20 {
                return Err("top_logprobs must be 0-20".to_owned());
            }
        }
    }
    if let Some(seed) = object.get("seed") {
        if !seed.is_null() {
            let seed = seed
                .as_i64()
                .ok_or_else(|| "seed must be an integer".to_owned())?;
            if !(-1..=2_147_483_647).contains(&seed) {
                return Err("seed is out of range".to_owned());
            }
        }
    }
    if let Some(stop) = object.get("stop") {
        let valid = stop.is_null()
            || stop.is_string()
            || stop.as_array().is_some_and(|stops| {
                !stops.is_empty() && stops.len() <= 4 && stops.iter().all(Value::is_string)
            });
        if !valid {
            return Err("stop must be a string or 1-4 strings".to_owned());
        }
    }
    if object.get("tool_choice").and_then(Value::as_str) == Some("required")
        && object
            .get("tools")
            .and_then(Value::as_array)
            .is_none_or(|tools| tools.is_empty())
    {
        return Err("tool_choice required requires at least one tool".to_owned());
    }
    if let Some(reasoning) = object.get("reasoning_effort") {
        if !reasoning.as_str().is_some_and(|reasoning| {
            matches!(
                reasoning,
                "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            )
        }) {
            return Err("Invalid reasoning_effort".to_owned());
        }
    }
    if let Some(functions) = object.get("functions") {
        if !functions
            .as_array()
            .is_some_and(|functions| !functions.is_empty() && functions.len() <= 128)
        {
            return Err("functions must contain 1-128 entries".to_owned());
        }
    }
    Ok((streaming, model))
}

pub(crate) fn valid_usage_value(value: &Value) -> bool {
    let Some(usage) = value.as_object() else {
        return false;
    };
    ["prompt_tokens", "completion_tokens", "total_tokens"]
        .iter()
        .all(|key| usage.get(*key).and_then(Value::as_u64).is_some())
}

pub(crate) fn resolve_models(
    state: &AppState,
    requested: &str,
    endpoint: &str,
) -> Result<Vec<String>, String> {
    let requested_ids = requested
        .split(',')
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .collect::<Vec<_>>();
    if requested_ids.is_empty() {
        return Err(format!(
            "Invalid model or alias: \"{requested}\". Choose a model from /models"
        ));
    }
    if requested_ids.len() > 4 {
        return Err("At most four models may be requested".to_owned());
    }
    requested_ids
        .into_iter()
        .map(|model| {
            state
                .catalog
                .resolve_endpoint(model, endpoint)
                .ok_or_else(|| {
                    format!("Invalid model or alias: \"{model}\". Choose a model from /models")
                })
        })
        .collect()
}

fn query_values(query: Option<&str>) -> HashMap<String, String> {
    url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .into_owned()
        .collect()
}

fn simple_request_value(prompt: &str, query: &HashMap<String, String>) -> Result<Value, String> {
    let mut object = Map::new();
    object.insert(
        "model".to_owned(),
        json!(query
            .get("model")
            .map_or(DEFAULT_TEXT_MODEL, String::as_str)),
    );
    let mut messages = Vec::new();
    if let Some(system) = query.get("system").filter(|system| !system.is_empty()) {
        messages.push(json!({"role": "system", "content": system}));
    }
    messages.push(json!({"role": "user", "content": prompt}));
    object.insert("messages".to_owned(), json!(messages));

    for key in [
        "temperature",
        "top_p",
        "presence_penalty",
        "frequency_penalty",
        "repetition_penalty",
    ] {
        if let Some(value) = query.get(key) {
            let value = value.parse::<f64>().map_err(|_| format!("Invalid {key}"))?;
            if !value.is_finite() {
                return Err(format!("Invalid {key}"));
            }
            object.insert(key.to_owned(), json!(value));
        }
    }
    for key in ["max_tokens", "max_completion_tokens"] {
        if let Some(value) = query.get(key) {
            let value = value.parse::<u64>().map_err(|_| format!("Invalid {key}"))?;
            object.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(seed) = query.get("seed") {
        let seed = seed.parse::<i64>().map_err(|_| "Invalid seed".to_owned())?;
        object.insert(
            "seed".to_owned(),
            json!(if seed == -1 { random_seed() } else { seed }),
        );
    }
    for key in ["reasoning_effort", "voice"] {
        if let Some(value) = query.get(key) {
            object.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(stream) = query.get("stream") {
        object.insert("stream".to_owned(), json!(parse_bool(stream, "stream")?));
    }
    if let Some(json_value) = query.get("json") {
        if parse_bool(json_value, "json")? {
            object.insert("response_format".to_owned(), json!({"type": "json_object"}));
        }
    }
    if let Some(safe) = query.get("safe") {
        validate_safe_tokens(safe)?;
        object.insert("safe".to_owned(), json!(safe));
    }
    Ok(Value::Object(object))
}

pub(crate) fn validate_safe_tokens(value: &str) -> Result<(), String> {
    for token in value
        .split(',')
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        if !matches!(
            token.to_ascii_lowercase().as_str(),
            "privacy"
                | "secrets"
                | "sexual"
                | "violence"
                | "shield"
                | "true"
                | "nsfw"
                | "false"
                | "0"
        ) {
            return Err(format!("Unknown safe feature: {token}"));
        }
    }
    Ok(())
}

fn parse_bool(value: &str, name: &str) -> Result<bool, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Ok(true),
        "false" | "0" | "no" | "off" | "" => Ok(false),
        _ => Err(format!("Invalid {name}")),
    }
}

fn random_seed() -> i64 {
    (Uuid::new_v4().as_u128() & 0x7fff_ffff) as i64
}

async fn json_response(response: Response, kind: ResponseKind, model_used: &str) -> Response {
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return error_response(StatusCode::BAD_GATEWAY, INVALID_RESPONSE),
    };
    let mut value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => return error_response(StatusCode::BAD_GATEWAY, INVALID_RESPONSE),
    };
    normalize_chat_response(&mut value);
    let usage = match validate_chat_response(&value) {
        Ok(usage) => usage,
        Err(message) => {
            let status = if message == CONTENT_POLICY {
                StatusCode::UNPROCESSABLE_ENTITY
            } else {
                StatusCode::BAD_GATEWAY
            };
            return error_response(status, message);
        }
    };
    add_usage_headers(&mut parts.headers, model_used, &usage, value.get("usage"));
    parts.headers.remove(header::CONTENT_LENGTH);
    if kind == ResponseKind::Text {
        return match text_body(&value) {
            Ok((body, content_type)) => {
                parts
                    .headers
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
                parts.headers.insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=31536000, immutable"),
                );
                Response::from_parts(parts, Body::from(body))
            }
            Err(_) => error_response(StatusCode::BAD_GATEWAY, INVALID_TEXT),
        };
    }
    let body = match serde_json::to_vec(&value) {
        Ok(body) => body,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    Response::from_parts(parts, Body::from(body))
}

fn normalize_chat_response(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object
        .entry("id")
        .or_insert_with(|| json!(format!("pllns_{}", Uuid::new_v4().simple())));
    object
        .entry("object")
        .or_insert_with(|| json!("chat.completion"));
    object.entry("created").or_insert_with(|| {
        json!(std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs())
    });
}

pub(crate) fn validate_chat_response(value: &Value) -> Result<Usage, String> {
    let object = value
        .as_object()
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    let choices = object
        .get("choices")
        .and_then(Value::as_array)
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    if !object.contains_key("id")
        || !object.contains_key("object")
        || !object.contains_key("created")
    {
        return Err(INVALID_RESPONSE.to_owned());
    }
    for choice in choices {
        if choice.get("error").is_some_and(|error| error.is_object())
            || choice.get("finish_reason").and_then(Value::as_str) == Some("error")
        {
            return Err("Chat Completions provider failed to complete the response".to_owned());
        }
    }
    let content_filtered = choices.iter().any(|choice| {
        choice.get("finish_reason").and_then(Value::as_str) == Some("content_filter")
    });
    let usage = object.get("usage").and_then(|usage| {
        if !valid_usage_value(usage) {
            return None;
        }
        serde_json::from_value::<OpenAIUsage>(usage.clone()).ok()
    });
    let Some(usage) = usage else {
        return Err(if content_filtered {
            CONTENT_POLICY.to_owned()
        } else {
            INVALID_RESPONSE.to_owned()
        });
    };
    Ok(openai_usage_to_usage(&usage))
}

pub(crate) fn add_usage_headers(
    headers: &mut HeaderMap,
    model_used: &str,
    usage: &Usage,
    usage_value: Option<&Value>,
) {
    for (name, value) in build_usage_headers(model_used, Some(usage)) {
        if let (Ok(name), Ok(value)) = (
            axum::http::HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.insert(name, value);
        }
    }
    if usage_value.is_some_and(has_explicit_prompt_cache_hit) {
        headers.insert(
            "x-usage-prompt-cache-type",
            HeaderValue::from_static("ephemeral"),
        );
    }
}

fn text_body(value: &Value) -> Result<(Vec<u8>, &'static str), String> {
    let message = value
        .pointer("/choices/0/message")
        .and_then(Value::as_object)
        .ok_or_else(|| INVALID_TEXT.to_owned())?
        .clone();
    if let Some(content) = message.get("content").and_then(Value::as_str) {
        let mut text = content.to_owned();
        if let Some(citations) = value
            .get("citations")
            .and_then(Value::as_array)
            .filter(|citations| !citations.is_empty())
        {
            text.push_str("\n\n---\nSources:\n");
            for (index, citation) in citations.iter().enumerate() {
                if let Some(url) = citation.as_str() {
                    text.push_str(&format!("[{}] {url}\n", index + 1));
                }
            }
        }
        return Ok((text.into_bytes(), "text/plain; charset=utf-8"));
    }
    if message.is_empty() {
        return Ok((Vec::new(), "text/plain; charset=utf-8"));
    }
    let body = serde_json::to_vec(&Value::Object(message)).map_err(|error| error.to_string())?;
    Ok((body, "application/json; charset=utf-8"))
}

fn stream_response(response: Response, model_used: String) -> Response {
    let (mut parts, body) = response.into_parts();
    let is_stream = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/event-stream"));
    if !is_stream {
        return error_response(StatusCode::BAD_GATEWAY, INVALID_STREAM);
    }
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    parts
        .headers
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    parts.headers.insert(
        "x-model-used",
        HeaderValue::from_str(&model_used).unwrap_or_else(|_| HeaderValue::from_static("unknown")),
    );
    let output = stream! {
        let mut validator = ChatUsageValidator::default();
        let mut pending = Vec::new();
        let mut upstream = body.into_data_stream();
        while let Some(chunk) = upstream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(error) => {
                    yield Err(std::io::Error::other(error.to_string()));
                    return;
                }
            };
            pending.extend_from_slice(&chunk);
            while let Some(event) = take_event(&mut pending) {
                if event.len() > MAX_EVENT_BYTES {
                    yield Ok(Bytes::from(chat_error_event(&StreamFailure {
                        message: INVALID_TERMINAL_USAGE,
                        code: "invalid_upstream_response",
                    })));
                    return;
                }
                if let Some(failure) = validator.feed(&event) {
                    yield Ok(Bytes::from(chat_error_event(&failure)));
                    return;
                }
                yield Ok(Bytes::from(event));
            }
            if pending.len() > MAX_EVENT_BYTES {
                yield Ok(Bytes::from(chat_error_event(&StreamFailure {
                    message: INVALID_TERMINAL_USAGE,
                    code: "invalid_upstream_response",
                })));
                return;
            }
        }
        while let Some(event) = take_event(&mut pending) {
                if event.len() > MAX_EVENT_BYTES {
                    yield Ok(Bytes::from(chat_error_event(&StreamFailure {
                        message: INVALID_TERMINAL_USAGE,
                        code: "invalid_upstream_response",
                    })));
                    return;
                }
            if let Some(failure) = validator.feed(&event) {
                yield Ok(Bytes::from(chat_error_event(&failure)));
                return;
            }
            yield Ok(Bytes::from(event));
        }
        if !pending.is_empty() {
            let event = std::mem::take(&mut pending);
            if event.len() > MAX_EVENT_BYTES {
                yield Ok(Bytes::from(chat_error_event(&StreamFailure {
                    message: INVALID_TERMINAL_USAGE,
                    code: "invalid_upstream_response",
                })));
                return;
            }
            if let Some(failure) = validator.feed(&event) {
                yield Ok(Bytes::from(chat_error_event(&failure)));
                return;
            }
            yield Ok(Bytes::from(event));
        }
        if let Some(failure) = validator.finish() {
            yield Ok(Bytes::from(chat_error_event(&failure)));
        }
    };
    Response::from_parts(parts, Body::from_stream(output))
}

#[derive(Default)]
struct ChatUsageValidator {
    last_usage: Option<Value>,
    done_seen: bool,
    error_seen: bool,
    content_filtered: bool,
}

impl ChatUsageValidator {
    fn feed(&mut self, event: &[u8]) -> Option<StreamFailure> {
        if self.done_seen {
            return None;
        }
        let data = sse_data(event);
        if data.trim() == "[DONE]" {
            if self.error_seen || self.valid_usage() {
                self.done_seen = true;
                return None;
            }
            return Some(self.usage_failure(INVALID_TERMINAL_USAGE));
        }
        let Ok(event) = serde_json::from_str::<Value>(&data) else {
            return None;
        };
        let object = event.as_object()?;
        if object.get("error").is_some_and(Value::is_object) {
            self.error_seen = true;
        }
        if let Some(choices) = object.get("choices").and_then(Value::as_array) {
            if choices.iter().any(|choice| {
                choice.get("finish_reason").and_then(Value::as_str) == Some("content_filter")
            }) {
                self.content_filtered = true;
            }
        }
        if let Some(usage) = object.get("usage") {
            if usage.is_object()
                && !["prompt_tokens", "completion_tokens", "total_tokens"]
                    .iter()
                    .any(|key| usage.get(*key).is_some())
            {
                return None;
            }
            if !usage.is_null() {
                self.last_usage = Some(usage.clone());
            }
        }
        None
    }

    fn valid_usage(&self) -> bool {
        self.last_usage.as_ref().is_some_and(valid_usage_value)
    }

    fn usage_failure(&self, message: &'static str) -> StreamFailure {
        if self.content_filtered && !self.valid_usage() {
            StreamFailure {
                message: CONTENT_POLICY,
                code: "content_policy_violation",
            }
        } else {
            StreamFailure {
                message,
                code: "usage_missing",
            }
        }
    }

    fn finish(&self) -> Option<StreamFailure> {
        if self.done_seen || self.error_seen {
            None
        } else {
            Some(self.usage_failure(STREAM_ENDED_WITHOUT_USAGE))
        }
    }
}

struct StreamFailure {
    message: &'static str,
    code: &'static str,
}

fn chat_error_event(failure: &StreamFailure) -> Vec<u8> {
    let event = json!({
        "error": {
            "code": failure.code,
            "message": failure.message,
            "type": "upstream_error",
        },
    });
    format!("data: {event}\n\n").into_bytes()
}

pub(crate) fn sse_data(event: &[u8]) -> String {
    String::from_utf8_lossy(event)
        .split(['\r', '\n'])
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|line| line.strip_prefix(' ').unwrap_or(line))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn take_event(pending: &mut Vec<u8>) -> Option<Vec<u8>> {
    let end = sse_event_end(pending)?;
    Some(pending.drain(..end).collect())
}

fn sse_event_end(buffer: &[u8]) -> Option<usize> {
    let mut index = 0;
    let mut previous_newline_end = None;
    while index < buffer.len() {
        let newline_end = match buffer[index] {
            b'\n' => index + 1,
            b'\r' if index + 1 < buffer.len() && buffer[index + 1] == b'\n' => index + 2,
            b'\r' if index + 1 == buffer.len() => return None,
            b'\r' => index + 1,
            _ => {
                previous_newline_end = None;
                index += 1;
                continue;
            }
        };
        if previous_newline_end == Some(index) {
            return Some(newline_end);
        }
        previous_newline_end = Some(newline_end);
        index = newline_end;
    }
    None
}

pub(crate) fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": {"message": message.into()}}))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_split_sse_events_without_losing_bytes() {
        let mut pending = b"data: one\n".to_vec();
        assert!(take_event(&mut pending).is_none());
        pending.extend_from_slice(b"\ndata: two\r\n\r\n");
        assert_eq!(take_event(&mut pending), Some(b"data: one\n\n".to_vec()));
        assert_eq!(
            take_event(&mut pending),
            Some(b"data: two\r\n\r\n".to_vec())
        );
        assert!(pending.is_empty());

        let mut mixed = b"data: mixed\r\r\n".to_vec();
        assert_eq!(take_event(&mut mixed), Some(b"data: mixed\r\r\n".to_vec()));
    }

    #[test]
    fn requires_usage_before_done() {
        let mut validator = ChatUsageValidator::default();
        assert!(validator.feed(b"data: {\"choices\":[]}\n\n").is_none());
        assert!(validator.feed(b"data: [DONE]\n\n").is_some());
    }

    #[test]
    fn nullable_chat_fields_are_accepted() {
        let value = json!({
            "messages": [{"role": "user", "content": "hello"}],
            "stream": null,
            "temperature": null,
            "max_tokens": null,
            "seed": null,
            "stop": null
        });
        let (streaming, _) = validate_chat_request(&value).expect("valid nullable request");
        assert!(!streaming);
    }

    #[test]
    fn boolean_query_tokens_match_gen() {
        assert_eq!(parse_bool(" YES ", "stream"), Ok(true));
        assert_eq!(parse_bool("off", "stream"), Ok(false));
        assert!(parse_bool("maybe", "stream").is_err());
    }

    #[test]
    fn accepts_terminal_usage_and_done() {
        let mut validator = ChatUsageValidator::default();
        let usage = b"data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n";
        assert!(validator.feed(usage).is_none());
        assert!(validator.feed(b"data: [DONE]\n\n").is_none());
    }
}
