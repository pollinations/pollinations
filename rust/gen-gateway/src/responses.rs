use std::collections::{HashMap, HashSet};

use async_stream::stream;
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use pollinations_registry::{
    build_usage_headers, has_explicit_prompt_cache_hit, responses_usage_to_usage, ResponsesUsage,
    Usage,
};
use serde_json::{json, Map, Value};

use crate::{proxy, text, AppState};

const DEFAULT_TEXT_MODEL: &str = "openai/gpt-5.4-nano";
const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 100 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
const INVALID_JSON: &str = "Responses provider returned invalid JSON";
const INVALID_RESPONSE: &str = "Responses provider returned an invalid response or omitted usage";
const NON_TERMINAL_RESPONSE: &str = "Responses provider returned a non-terminal response";
const INVALID_OUTPUT: &str = "Responses provider returned malformed function items";
const INVALID_STREAM: &str =
    "Responses provider returned a non-SSE response for a streaming request";
const MISSING_TERMINAL_USAGE: &str = "Responses provider omitted valid terminal usage";
const ENDED_WITHOUT_TERMINAL: &str = "Responses provider ended without a terminal usage event";
const MALFORMED_TERMINAL: &str = "Responses provider returned a malformed terminal event";
const INVALID_OUTPUT_ITEM: &str = "Responses provider returned an invalid output item";

const ALLOWED_FIELDS: &[&str] = &[
    "model",
    "input",
    "instructions",
    "reasoning",
    "max_output_tokens",
    "max_tool_calls",
    "stream",
    "stream_options",
    "store",
    "previous_response_id",
    "conversation",
    "background",
    "include",
    "context_management",
    "prompt",
    "text",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "metadata",
    "client_metadata",
    "user",
    "safety_identifier",
    "prompt_cache_key",
    "prompt_cache_options",
    "prompt_cache_retention",
    "service_tier",
    "temperature",
    "top_p",
    "top_logprobs",
    "frequency_penalty",
    "presence_penalty",
    "truncation",
    "safe",
];

pub async fn create_response(State(state): State<AppState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, MAX_REQUEST_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds the 32 MiB limit",
            );
        }
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(error) => {
            return invalid_request(format!("Invalid JSON: {error}"), "body");
        }
    };
    let (streaming, requested_model) = match validate_request(&value) {
        Ok(request) => request,
        Err(message) => return invalid_request(message, "body"),
    };
    let models = match text::resolve_models(&state, &requested_model, "/v1/responses") {
        Ok(models) => models,
        Err(message) => return invalid_request(message, "model"),
    };

    if !models.iter().all(|model| {
        state
            .catalog
            .resolve_endpoint(model, "/v1/messages")
            .is_some()
    }) {
        // Media Responses use a different response contract and retain the
        // existing upstream behavior in this text-focused slice.
        let body = match serde_json::to_vec(&value) {
            Ok(body) => body,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
            }
        };
        let request = Request::from_parts(parts, Body::from(body));
        return proxy::forward(&state, request, state.gen_upstream.url("/v1/responses")).await;
    }

    let mut upstream_value = value;
    upstream_value["model"] = json!(models.join(","));
    adapt_upstream_request(&mut upstream_value);
    let body = match serde_json::to_vec(&upstream_value) {
        Ok(body) => body,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut parts = parts;
    parts.method = Method::POST;
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let request = Request::from_parts(parts, Body::from(body));
    let response = proxy::forward(&state, request, state.gen_upstream.url("/v1/responses")).await;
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
        stream_response(response, model_used)
    } else {
        json_response(response, &model_used).await
    }
}

fn adapt_upstream_request(value: &mut Value) {
    if let Some(object) = value.as_object_mut() {
        // The endpoint is stateless; retain all other upstream safety and
        // provider-selection fields for the Gen upstream to process.
        object.insert("store".to_owned(), json!(false));
    }
}

fn validate_request(value: &Value) -> Result<(bool, String), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    if let Some(key) = object
        .keys()
        .find(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
    {
        return Err(format!("Unknown field: {key}"));
    }
    let model = match object.get("model") {
        None => DEFAULT_TEXT_MODEL.to_owned(),
        Some(Value::String(model)) if !model.is_empty() => model.clone(),
        Some(Value::String(_)) => return Err("model must not be empty".to_owned()),
        Some(_) => return Err("model must be a string".to_owned()),
    };
    match object.get("input") {
        Some(Value::String(_)) => {}
        Some(Value::Array(input)) if !input.is_empty() => {
            validate_input_value(&Value::Array(input.clone()))?
        }
        Some(Value::Array(_)) => return Err("input array must not be empty".to_owned()),
        Some(_) => return Err("input must be a string or nonempty array".to_owned()),
        None => return Err("input is required".to_owned()),
    }

    string_field(object, "instructions", true)?;
    string_field(object, "user", false)?;
    string_field(object, "safety_identifier", false)?;
    string_field(object, "prompt_cache_key", false)?;
    string_field(object, "service_tier", false)?;
    if object
        .get("safety_identifier")
        .and_then(Value::as_str)
        .is_some_and(|value| value.len() > 64)
    {
        return Err("safety_identifier must be at most 64 characters".to_owned());
    }
    if let Some(reasoning) = object.get("reasoning") {
        if !(reasoning.is_null() || reasoning.is_object()) {
            return Err("reasoning must be an object or null".to_owned());
        }
    }
    positive_integer_field(object, "max_output_tokens")?;
    positive_integer_field(object, "max_tool_calls")?;
    boolean_field(object, "stream", false)?;
    boolean_field(object, "parallel_tool_calls", false)?;
    if let Some(store) = object.get("store") {
        if store.as_bool() != Some(false) {
            return Err("store must be false".to_owned());
        }
    }
    for key in ["previous_response_id", "conversation", "prompt"] {
        if object.get(key).is_some_and(|value| !value.is_null()) {
            return Err(format!("{key} must be null"));
        }
    }
    if object
        .get("background")
        .is_some_and(|value| !(value.is_null() || value.as_bool() == Some(false)))
    {
        return Err("background must be false or null".to_owned());
    }
    validate_include(object.get("include"))?;
    if let Some(context) = object.get("context_management") {
        if !(context.is_null() || context.as_array().is_some_and(|context| context.is_empty())) {
            return Err("context_management must be an empty array or null".to_owned());
        }
    }
    if let Some(stream_options) = object.get("stream_options") {
        if !stream_options.is_null() {
            let options = stream_options
                .as_object()
                .ok_or_else(|| "stream_options must be an object or null".to_owned())?;
            if options.keys().any(|key| key != "include_obfuscation") {
                return Err("stream_options contains an unknown field".to_owned());
            }
            boolean_field(options, "include_obfuscation", false)?;
        }
    }
    if let Some(text) = object.get("text") {
        if !text.is_object() {
            return Err("text must be an object".to_owned());
        }
    }
    validate_tools(object.get("tools"))?;
    string_map_field(object, "metadata")?;
    string_map_field(object, "client_metadata")?;
    if let Some(retention) = object.get("prompt_cache_retention") {
        if !retention
            .as_str()
            .is_some_and(|value| matches!(value, "in_memory" | "24h"))
        {
            return Err("Invalid prompt_cache_retention".to_owned());
        }
    }
    validate_prompt_cache_options(object.get("prompt_cache_options"))?;
    for (key, minimum, maximum) in [
        ("temperature", 0.0, 2.0),
        ("top_p", 0.0, 1.0),
        ("frequency_penalty", -2.0, 2.0),
        ("presence_penalty", -2.0, 2.0),
    ] {
        number_field(object, key, minimum, maximum)?;
    }
    integer_field(object, "top_logprobs", 0, 20)?;
    if let Some(truncation) = object.get("truncation") {
        if !(truncation.is_null()
            || truncation
                .as_str()
                .is_some_and(|value| matches!(value, "auto" | "disabled")))
        {
            return Err("Invalid truncation".to_owned());
        }
    }
    if let Some(safe) = object.get("safe") {
        match safe {
            Value::String(value) => text::validate_safe_tokens(value)?,
            Value::Bool(_) => {}
            _ => return Err("safe must be a string or boolean".to_owned()),
        }
    }
    let streaming = object
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((streaming, model))
}

fn string_field(object: &Map<String, Value>, key: &str, nullable: bool) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if !(value.is_string() || (nullable && value.is_null())) {
            return Err(format!("{key} must be a string"));
        }
    }
    Ok(())
}

fn boolean_field(object: &Map<String, Value>, key: &str, nullable: bool) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if !(value.is_boolean() || (nullable && value.is_null())) {
            return Err(format!("{key} must be a boolean"));
        }
    }
    Ok(())
}

fn string_map_field(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if value.is_null() {
            return Ok(());
        }
        let values = value
            .as_object()
            .ok_or_else(|| format!("{key} must be an object or null"))?;
        if !values.values().all(Value::is_string) {
            return Err(format!("{key} values must be strings"));
        }
    }
    Ok(())
}

fn number_field(
    object: &Map<String, Value>,
    key: &str,
    minimum: f64,
    maximum: f64,
) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if value.is_null() {
            return Ok(());
        }
        let number = value
            .as_f64()
            .ok_or_else(|| format!("{key} must be a number"))?;
        if !number.is_finite() || !(minimum..=maximum).contains(&number) {
            return Err(format!("{key} must be {minimum}-{maximum}"));
        }
    }
    Ok(())
}

fn integer_field(
    object: &Map<String, Value>,
    key: &str,
    minimum: u64,
    maximum: u64,
) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if value.is_null() {
            return Ok(());
        }
        let number = value
            .as_u64()
            .ok_or_else(|| format!("{key} must be a nonnegative integer"))?;
        if !(minimum..=maximum).contains(&number) {
            return Err(format!("{key} is out of range"));
        }
    }
    Ok(())
}

fn positive_integer_field(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        if value.is_null() {
            return Ok(());
        }
        if value.as_u64().is_none_or(|value| value == 0) {
            return Err(format!("{key} must be a positive integer"));
        }
    }
    Ok(())
}

fn validate_include(value: Option<&Value>) -> Result<(), String> {
    if let Some(value) = value {
        if value.is_null() {
            return Ok(());
        }
        let include = value
            .as_array()
            .ok_or_else(|| "include must be an array or null".to_owned())?;
        const ALLOWED: &[&str] = &[
            "reasoning.encrypted_content",
            "web_search_call.action.sources",
            "code_interpreter_call.outputs",
            "computer_call_output.output.image_url",
            "file_search_call.results",
            "message.input_image.image_url",
            "message.output_text.logprobs",
        ];
        if !include
            .iter()
            .all(|item| item.as_str().is_some_and(|item| ALLOWED.contains(&item)))
        {
            return Err("include contains an unsupported value".to_owned());
        }
    }
    Ok(())
}

fn validate_tools(value: Option<&Value>) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    let tools = value
        .as_array()
        .ok_or_else(|| "tools must be an array".to_owned())?;
    for tool in tools {
        let tool = tool
            .as_object()
            .ok_or_else(|| "Each tool must be an object".to_owned())?;
        if tool.get("type").and_then(Value::as_str) != Some("function")
            || tool
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|name| name.is_empty())
        {
            return Err("Each tool must have type function and a nonempty name".to_owned());
        }
        string_field(tool, "description", true)?;
        if let Some(parameters) = tool.get("parameters") {
            if !(parameters.is_null() || parameters.is_object()) {
                return Err("Tool parameters must be an object or null".to_owned());
            }
        }
        boolean_field(tool, "strict", true)?;
    }
    Ok(())
}

fn validate_prompt_cache_options(value: Option<&Value>) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    let options = value
        .as_object()
        .ok_or_else(|| "prompt_cache_options must be an object".to_owned())?;
    if options
        .keys()
        .any(|key| !matches!(key.as_str(), "mode" | "ttl"))
    {
        return Err("prompt_cache_options contains an unknown field".to_owned());
    }
    if let Some(mode) = options.get("mode") {
        if !mode
            .as_str()
            .is_some_and(|mode| matches!(mode, "implicit" | "explicit"))
        {
            return Err("Invalid prompt cache mode".to_owned());
        }
    }
    if let Some(ttl) = options.get("ttl") {
        if ttl.as_str() != Some("30m") {
            return Err("Only a 30m prompt cache TTL is supported".to_owned());
        }
    }
    Ok(())
}

fn validate_input_value(value: &Value) -> Result<(), String> {
    match value {
        Value::Array(values) => {
            for value in values {
                validate_input_value(value)?;
            }
        }
        Value::Object(object) => {
            if object.get("type").and_then(Value::as_str) == Some("item_reference") {
                return Err(
                    "Stored response items are not supported by the stateless Responses endpoint"
                        .to_owned(),
                );
            }
            if let Some(breakpoint) = object.get("prompt_cache_breakpoint") {
                if breakpoint
                    .get("ttl")
                    .is_some_and(|ttl| ttl.as_str() != Some("30m"))
                {
                    return Err("Only a 30m prompt cache breakpoint TTL is supported".to_owned());
                }
            }
            for value in object.values() {
                validate_input_value(value)?;
            }
        }
        _ => {}
    }
    Ok(())
}

async fn json_response(response: Response, model_used: &str) -> Response {
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return error_response(StatusCode::BAD_GATEWAY, INVALID_JSON),
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => return error_response(StatusCode::BAD_GATEWAY, INVALID_JSON),
    };
    let usage = match validate_response(&value) {
        Ok(usage) => usage,
        Err(message) => return error_response(StatusCode::BAD_GATEWAY, message),
    };
    add_response_headers(
        &mut parts.headers,
        model_used,
        usage.as_ref(),
        value.get("usage"),
    );
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    parts
        .headers
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let body = match serde_json::to_vec(&public_response(&value)) {
        Ok(body) => body,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    Response::from_parts(parts, Body::from(body))
}

fn validate_response(value: &Value) -> Result<Option<Usage>, String> {
    let object = value
        .as_object()
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    if object.get("id").and_then(Value::as_str).is_none()
        || object.get("object").and_then(Value::as_str) != Some("response")
        || object.get("model").and_then(Value::as_str).is_none()
    {
        return Err(INVALID_RESPONSE.to_owned());
    }
    if object
        .get("created_at")
        .is_some_and(|created| created.as_i64().is_none())
    {
        return Err(INVALID_RESPONSE.to_owned());
    }
    let status = object
        .get("status")
        .and_then(Value::as_str)
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    if !matches!(status, "completed" | "incomplete" | "failed") {
        return Err(NON_TERMINAL_RESPONSE.to_owned());
    }
    let output = object
        .get("output")
        .and_then(Value::as_array)
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    if !output.iter().all(|item| {
        item.as_object()
            .is_some_and(|item| item.get("type").is_some_and(Value::is_string))
    }) {
        return Err(INVALID_RESPONSE.to_owned());
    }
    let usage_value = object
        .get("usage")
        .ok_or_else(|| INVALID_RESPONSE.to_owned())?;
    let usage = if usage_value.is_null() {
        if status != "failed" {
            return Err(INVALID_RESPONSE.to_owned());
        }
        None
    } else {
        Some(parse_usage(usage_value).ok_or_else(|| INVALID_RESPONSE.to_owned())?)
    };
    if status != "failed" && !valid_function_output(output) {
        return Err(INVALID_OUTPUT.to_owned());
    }
    Ok(usage)
}

fn valid_usage_value(value: &Value) -> bool {
    let Some(usage) = value.as_object() else {
        return false;
    };
    ["input_tokens", "output_tokens", "total_tokens"]
        .iter()
        .all(|key| usage.get(*key).and_then(Value::as_u64).is_some())
}

fn parse_usage(value: &Value) -> Option<Usage> {
    if !valid_usage_value(value) {
        return None;
    }
    let usage: ResponsesUsage = serde_json::from_value(value.clone()).ok()?;
    Some(responses_usage_to_usage(&usage))
}

fn valid_function_output(items: &[Value]) -> bool {
    let mut calls: HashMap<String, Option<String>> = HashMap::new();
    let mut results = HashSet::new();
    for item in items {
        let Some(object) = item.as_object() else {
            return false;
        };
        match object.get("type").and_then(Value::as_str) {
            Some("function_call") => {
                if !valid_function_call(object) {
                    return false;
                }
                let call_id = object["call_id"].as_str().expect("validated").to_owned();
                let status = object
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if calls.insert(call_id, status).is_some() {
                    return false;
                }
            }
            Some("function_call_output") => {
                if !valid_function_call_output(object) {
                    return false;
                }
                if !results.insert(object["call_id"].as_str().expect("validated").to_owned()) {
                    return false;
                }
            }
            _ => {}
        }
    }
    results.iter().all(|call_id| {
        calls
            .get(call_id)
            .is_some_and(|status| status.as_deref().is_none_or(|status| status == "completed"))
    })
}

fn valid_function_call(object: &Map<String, Value>) -> bool {
    valid_optional_id(object)
        && object
            .get("call_id")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        && object
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        && object.get("arguments").is_some_and(Value::is_string)
        && valid_item_status(object.get("status"), false)
}

fn valid_function_call_output(object: &Map<String, Value>) -> bool {
    if !valid_optional_id(object)
        || object
            .get("call_id")
            .and_then(Value::as_str)
            .is_none_or(|value| value.is_empty())
        || !valid_item_status(object.get("status"), true)
    {
        return false;
    }
    match object.get("output") {
        Some(Value::String(_)) => true,
        Some(Value::Array(parts)) => parts.iter().all(|part| {
            part.as_object().is_some_and(|part| {
                let Some(kind) = part.get("type").and_then(Value::as_str) else {
                    return false;
                };
                kind != "input_text" || part.get("text").is_some_and(Value::is_string)
            })
        }),
        _ => false,
    }
}

fn valid_optional_id(object: &Map<String, Value>) -> bool {
    object
        .get("id")
        .is_none_or(|id| id.as_str().is_some_and(|id| !id.is_empty()))
}

fn valid_item_status(status: Option<&Value>, output: bool) -> bool {
    let Some(status) = status else {
        return true;
    };
    let Some(status) = status.as_str() else {
        return false;
    };
    if output {
        status == "completed"
    } else {
        matches!(status, "in_progress" | "completed" | "incomplete")
    }
}

fn add_response_headers(
    headers: &mut HeaderMap,
    model_used: &str,
    usage: Option<&Usage>,
    usage_value: Option<&Value>,
) {
    set_header(headers, "x-model-used", model_used);
    if let Some(usage) = usage {
        for (name, value) in build_usage_headers(model_used, Some(usage)) {
            set_header(headers, &name, &value);
        }
        if usage_value.is_some_and(has_explicit_prompt_cache_hit) {
            set_header(headers, "x-usage-prompt-cache-type", "ephemeral");
        }
    }
}

fn set_header(headers: &mut HeaderMap, name: &str, value: &str) {
    if let (Ok(name), Ok(value)) = (
        axum::http::HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(name, value);
    }
}

fn public_response(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return value.clone();
    };
    let mut result = Map::new();
    for (key, child) in object {
        if key == "provider_metadata" || key.starts_with("payg_") {
            continue;
        }
        result.insert(
            key.clone(),
            if key == "usage" {
                public_usage(child)
            } else {
                child.clone()
            },
        );
    }
    Value::Object(result)
}

fn public_usage(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut result = Map::new();
            for (key, child) in object {
                if key.split('_').any(|part| part == "cost")
                    || key == "search_context_size"
                    || key.starts_with("payg_")
                {
                    continue;
                }
                result.insert(key.clone(), public_usage(child));
            }
            Value::Object(result)
        }
        Value::Array(values) => Value::Array(values.iter().map(public_usage).collect()),
        _ => value.clone(),
    }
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
    set_header(&mut parts.headers, "x-model-used", &model_used);
    let output = stream! {
        let mut validator = ResponsesValidator::new();
        let mut pending = Vec::new();
        let mut upstream = body.into_data_stream();
        let mut ended = false;
        while !ended {
            match upstream.next().await {
                Some(Ok(chunk)) => pending.extend_from_slice(&chunk),
                Some(Err(error)) => {
                    yield Err(std::io::Error::other(error.to_string()));
                    return;
                }
                None => ended = true,
            }
            while let Some(event) = text::take_event(&mut pending) {
                if event.len() > MAX_EVENT_BYTES {
                    let failure = StreamFailure {
                        message: MALFORMED_TERMINAL,
                        code: "invalid_upstream_response",
                    };
                    yield Ok(Bytes::from(validator.error_event(&failure)));
                    return;
                }
                match validator.feed(&event) {
                    EventAction::Forward => yield Ok(Bytes::from(public_event(&event))),
                    EventAction::Suppress => {}
                    EventAction::Fail(failure) => {
                        yield Ok(Bytes::from(validator.error_event(&failure)));
                        return;
                    }
                }
            }
            if !ended && pending.len() > MAX_EVENT_BYTES {
                let failure = StreamFailure {
                    message: MALFORMED_TERMINAL,
                    code: "invalid_upstream_response",
                };
                yield Ok(Bytes::from(validator.error_event(&failure)));
                return;
            }
        }
        if !pending.is_empty() {
            let event = std::mem::take(&mut pending);
            if event.len() > MAX_EVENT_BYTES {
                let failure = StreamFailure {
                    message: MALFORMED_TERMINAL,
                    code: "invalid_upstream_response",
                };
                yield Ok(Bytes::from(validator.error_event(&failure)));
                return;
            }
            match validator.feed(&event) {
                EventAction::Forward => yield Ok(Bytes::from(public_event(&event))),
                EventAction::Suppress => {}
                EventAction::Fail(failure) => {
                    yield Ok(Bytes::from(validator.error_event(&failure)));
                    return;
                }
            }
        }
        if let Some(failure) = validator.finish() {
            yield Ok(Bytes::from(validator.error_event(&failure)));
        }
    };
    Response::from_parts(parts, Body::from_stream(output))
}

#[derive(Clone)]
struct StreamFailure {
    message: &'static str,
    code: &'static str,
}

enum EventAction {
    Forward,
    Suppress,
    Fail(StreamFailure),
}

struct ResponsesValidator {
    terminal_seen: bool,
    sequence_number: i64,
    rejected_item: Option<StreamFailure>,
    unbilled_usage: Option<Value>,
    output_items: Vec<Value>,
}

impl ResponsesValidator {
    fn new() -> Self {
        Self {
            terminal_seen: false,
            sequence_number: -1,
            rejected_item: None,
            unbilled_usage: None,
            output_items: Vec::new(),
        }
    }

    fn feed(&mut self, event: &[u8]) -> EventAction {
        let sse_type = sse_field(event, "event");
        let Ok(event_value) = serde_json::from_str::<Value>(&text::sse_data(event)) else {
            if sse_type.as_deref().is_some_and(is_terminal_type) {
                return EventAction::Fail(StreamFailure {
                    message: MALFORMED_TERMINAL,
                    code: "invalid_terminal_event",
                });
            }
            return EventAction::Forward;
        };
        let Some(object) = event_value.as_object() else {
            if sse_type.as_deref().is_some_and(is_terminal_type) {
                return EventAction::Fail(StreamFailure {
                    message: MISSING_TERMINAL_USAGE,
                    code: "usage_missing",
                });
            }
            return EventAction::Forward;
        };
        self.observe_sequence(object);
        let event_type = object
            .get("type")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or(sse_type);

        if let Some(failure) = self.rejected_item.clone() {
            if event_type
                .as_deref()
                .is_some_and(|kind| kind == "error" || is_terminal_type(kind))
            {
                self.terminal_seen = true;
                self.unbilled_usage = error_usage(&event_value);
                return EventAction::Fail(failure);
            }
            return EventAction::Suppress;
        }

        let mut rejected = false;
        if event_type.as_deref() == Some("response.output_item.done") {
            let item = object.get("item");
            if !item.is_some_and(Value::is_object) {
                rejected = true;
            } else {
                let item = item.expect("checked");
                if item
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| matches!(kind, "function_call" | "function_call_output"))
                {
                    self.output_items.push(item.clone());
                    if !valid_function_output(&self.output_items) {
                        rejected = true;
                    }
                }
            }
        }
        if matches!(
            event_type.as_deref(),
            Some("response.completed" | "response.incomplete")
        ) {
            if let Some(output) = object
                .get("response")
                .and_then(|response| response.get("output"))
                .and_then(Value::as_array)
            {
                if !valid_function_output(output) {
                    rejected = true;
                }
            }
        }
        if rejected {
            let failure = StreamFailure {
                message: INVALID_OUTPUT_ITEM,
                code: "invalid_output_item",
            };
            self.rejected_item = Some(failure.clone());
            if event_type
                .as_deref()
                .is_some_and(|kind| kind == "error" || is_terminal_type(kind))
            {
                self.terminal_seen = true;
                self.unbilled_usage = error_usage(&event_value);
                return EventAction::Fail(failure);
            }
            return EventAction::Suppress;
        }

        match event_type.as_deref() {
            Some("error" | "response.failed") => {
                self.terminal_seen = true;
                EventAction::Forward
            }
            Some(kind) if is_terminal_type(kind) => {
                self.terminal_seen = true;
                if kind != "response.failed" && !valid_terminal_usage(&event_value) {
                    return EventAction::Fail(StreamFailure {
                        message: MISSING_TERMINAL_USAGE,
                        code: "usage_missing",
                    });
                }
                EventAction::Forward
            }
            _ => EventAction::Forward,
        }
    }

    fn observe_sequence(&mut self, object: &Map<String, Value>) {
        if let Some(sequence) = object.get("sequence_number").and_then(safe_integer) {
            self.sequence_number = self.sequence_number.max(sequence);
        }
    }

    fn finish(&self) -> Option<StreamFailure> {
        if let Some(failure) = self.rejected_item.clone() {
            return Some(failure);
        }
        if self.terminal_seen {
            None
        } else {
            Some(StreamFailure {
                message: ENDED_WITHOUT_TERMINAL,
                code: "usage_missing",
            })
        }
    }

    fn error_event(&self, failure: &StreamFailure) -> Vec<u8> {
        let mut event = json!({
            "type": "error",
            "code": failure.code,
            "message": failure.message,
            "param": null,
            "sequence_number": self.sequence_number + 1,
        });
        if let Some(usage) = &self.unbilled_usage {
            event["unbilledUsage"] = usage.clone();
        }
        format!("event: error\ndata: {event}\n\n").into_bytes()
    }
}

fn is_terminal_type(kind: &str) -> bool {
    matches!(
        kind,
        "response.completed" | "response.incomplete" | "response.failed"
    )
}

fn valid_terminal_usage(event: &Value) -> bool {
    event
        .get("response")
        .and_then(|response| response.get("usage"))
        .is_some_and(|usage| !usage.is_null() && parse_usage(usage).is_some())
}

fn error_usage(event: &Value) -> Option<Value> {
    let usage = event
        .get("unbilledUsage")
        .filter(|usage| !usage.is_null())
        .or_else(|| {
            event
                .get("response")
                .and_then(|response| response.get("usage"))
        })
        .or_else(|| event.get("usage"));
    usage.filter(|usage| parse_usage(usage).is_some()).cloned()
}

fn safe_integer(value: &Value) -> Option<i64> {
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    if let Some(value) = value.as_i64() {
        return (value <= MAX_SAFE).then_some(value);
    }
    if let Some(value) = value.as_u64() {
        return (value <= MAX_SAFE as u64).then_some(value as i64);
    }
    value.as_f64().and_then(|value| {
        (value.fract() == 0.0 && value >= i64::MIN as f64 && value <= MAX_SAFE as f64)
            .then_some(value as i64)
    })
}

fn sse_field(event: &[u8], field: &str) -> Option<String> {
    let prefix = format!("{field}:");
    String::from_utf8_lossy(event)
        .split(['\r', '\n'])
        .find_map(|line| {
            line.strip_prefix(&prefix)
                .map(|value| value.strip_prefix(' ').unwrap_or(value).to_owned())
        })
}

fn public_event(event: &[u8]) -> Vec<u8> {
    let Ok(mut value) = serde_json::from_str::<Value>(&text::sse_data(event)) else {
        return event.to_vec();
    };
    let Some(object) = value.as_object_mut() else {
        return event.to_vec();
    };
    object.remove("unbilledUsage");
    if let Some(response) = object.get_mut("response") {
        *response = public_response(response);
    }
    let Ok(data) = serde_json::to_string(&value) else {
        return event.to_vec();
    };
    let mut output = String::new();
    for field in ["id", "event"] {
        if let Some(value) = sse_field(event, field) {
            output.push_str(field);
            output.push_str(": ");
            output.push_str(&value);
            output.push('\n');
        }
    }
    output.push_str("data: ");
    output.push_str(&data);
    output.push_str("\n\n");
    output.into_bytes()
}

fn invalid_request(message: impl Into<String>, param: &str) -> Response {
    let message = message.into();
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "error": {
                "message": message,
                "type": "invalid_request_error",
                "code": "unsupported_parameter",
                "param": param,
            }
        })),
    )
        .into_response()
}

fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": {"message": message.into()}}))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_function_output_pairs() {
        let call = json!({"type":"function_call","call_id":"c1","name":"f","arguments":"{}"});
        let output = json!({"type":"function_call_output","call_id":"c1","output":"ok"});
        assert!(valid_function_output(&[call.clone(), output.clone()]));
        assert!(!valid_function_output(&[output]));
        assert!(!valid_function_output(&[call.clone(), call]));
    }

    #[test]
    fn primitive_terminal_event_is_a_usage_failure() {
        let mut validator = ResponsesValidator::new();
        assert!(matches!(
            validator.feed(b"event: response.completed\ndata: null\n\n"),
            EventAction::Fail(_)
        ));
    }

    #[test]
    fn accepts_terminal_usage_and_rejects_missing_usage() {
        let event = json!({"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}});
        assert!(valid_terminal_usage(&event));
        let mut missing = event;
        missing["response"]["usage"] = Value::Null;
        assert!(!valid_terminal_usage(&missing));
    }
}
