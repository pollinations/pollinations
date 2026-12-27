use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use pollinations_registry::{openai_usage_to_usage, parse_usage_headers, OpenAIUsage, Usage};
use serde_json::{json, Value};

use crate::{proxy, text, AppState};

const DEFAULT_DECISION_MODEL: &str = "typesafe/jev-1.14";
const MODEL_ENDPOINT: &str = "/alpha/decisions";
const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 100 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const INVALID_DECISION_RESPONSE: &str =
    "Decision provider returned an invalid response or omitted usage";

pub async fn create_decision(State(state): State<AppState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let bytes = match to_bytes(body, MAX_REQUEST_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return text::error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds the 32 MiB limit",
            )
        }
    };
    let mut value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(error) => {
            return text::error_response(StatusCode::BAD_REQUEST, format!("Invalid JSON: {error}"))
        }
    };
    let requested_model = match validate_request(&value) {
        Ok(model) => model,
        Err(message) => return text::error_response(StatusCode::BAD_REQUEST, message),
    };
    let models = match text::resolve_models(&state, &requested_model, MODEL_ENDPOINT) {
        Ok(models) => models,
        Err(message) => return text::error_response(StatusCode::BAD_REQUEST, message),
    };
    let target = state
        .gen_upstream
        .url(&proxy::with_query(&path, parts.uri.query()));
    value["model"] = json!(models.join(","));
    let body = match serde_json::to_vec(&value) {
        Ok(body) => body,
        Err(error) => {
            return text::error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    };
    let mut parts = parts;
    parts.method = Method::POST;
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let request = Request::from_parts(parts, Body::from(body));
    let response = proxy::forward(&state, request, target).await;
    if !response.status().is_success() {
        return response;
    }
    let model_used = response
        .headers()
        .get("x-model-used")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(&models[0])
        .to_owned();
    json_response(response, model_used).await
}

fn validate_request(value: &Value) -> Result<String, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    let model = match object.get("model") {
        None => DEFAULT_DECISION_MODEL.to_owned(),
        Some(Value::String(model)) if !model.is_empty() => model.clone(),
        Some(Value::String(_)) => return Err("model must not be empty".to_owned()),
        Some(_) => return Err("model must be a string".to_owned()),
    };
    validate_decision_content(
        object
            .get("state")
            .ok_or_else(|| "state is required".to_owned())?,
        false,
    )?;
    let questions = object
        .get("questions")
        .and_then(Value::as_object)
        .ok_or_else(|| "questions must be an object".to_owned())?;
    if questions.is_empty() {
        return Err("questions must contain at least one question".to_owned());
    }
    for question in questions.values() {
        validate_question(question)?;
    }
    Ok(model)
}

fn validate_decision_content(value: &Value, nullable: bool) -> Result<(), String> {
    match value {
        Value::String(_) | Value::Object(_) | Value::Array(_) => Ok(()),
        Value::Null if nullable => Ok(()),
        _ => Err("Decision content must be a string, object, or array".to_owned()),
    }
}

fn validate_question(value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Each question must be an object".to_owned())?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "Question type is required".to_owned())?;
    validate_decision_content(
        object
            .get("instructions")
            .ok_or_else(|| "Question instructions are required".to_owned())?,
        false,
    )?;
    match kind {
        "choice" => {
            let criteria = object
                .get("criteria")
                .and_then(Value::as_object)
                .ok_or_else(|| "Choice criteria must be an object".to_owned())?;
            if criteria.is_empty() || criteria.len() > 255 {
                return Err("Choice criteria must contain 1-255 options".to_owned());
            }
            for criterion in criteria.values() {
                validate_decision_content(criterion, true)?;
            }
            Ok(())
        }
        "score" => {
            let criteria = object
                .get("criteria")
                .and_then(Value::as_array)
                .ok_or_else(|| "Score criteria must be an array".to_owned())?;
            if !(2..=10).contains(&criteria.len()) {
                return Err("Score criteria must contain 2-10 rungs".to_owned());
            }
            for criterion in criteria {
                validate_decision_content(criterion, false)?;
            }
            Ok(())
        }
        "noul" => {
            if let Some(criteria) = object.get("criteria") {
                let criteria = criteria
                    .as_object()
                    .ok_or_else(|| "Noul criteria must be an object".to_owned())?;
                for key in ["true", "false"] {
                    if let Some(criterion) = criteria.get(key) {
                        validate_decision_content(criterion, true)?;
                    }
                }
            }
            Ok(())
        }
        _ => Err(format!("Unsupported question type: {kind}")),
    }
}

async fn json_response(response: Response, model_used: String) -> Response {
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, INVALID_DECISION_RESPONSE),
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, INVALID_DECISION_RESPONSE),
    };
    let body_usage = match decision_usage(&value) {
        Ok(usage) => usage,
        Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, INVALID_DECISION_RESPONSE),
    };
    let header_usage = usage_from_headers(&parts.headers);
    let usage = if header_usage.iter().next().is_some() {
        header_usage
    } else {
        body_usage
    };
    text::add_usage_headers(&mut parts.headers, &model_used, &usage, None);
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    Response::from_parts(parts, Body::from(bytes))
}

fn decision_usage(value: &Value) -> Result<Usage, String> {
    let object = value
        .as_object()
        .ok_or_else(|| INVALID_DECISION_RESPONSE.to_owned())?;
    if !object.get("id").is_some_and(Value::is_string)
        || !object.get("model").is_some_and(Value::is_string)
        || !object.get("provider").is_some_and(Value::is_string)
        || !object.get("answers").is_some_and(Value::is_object)
    {
        return Err(INVALID_DECISION_RESPONSE.to_owned());
    }
    let usage = object
        .get("usage")
        .and_then(Value::as_object)
        .ok_or_else(|| INVALID_DECISION_RESPONSE.to_owned())?;
    let input = token_count(usage.get("input_tokens"))
        .ok_or_else(|| INVALID_DECISION_RESPONSE.to_owned())?;
    let output = token_count(usage.get("output_tokens"))
        .ok_or_else(|| INVALID_DECISION_RESPONSE.to_owned())?;
    let total = input
        .checked_add(output)
        .filter(|total| *total <= MAX_SAFE_INTEGER)
        .ok_or_else(|| INVALID_DECISION_RESPONSE.to_owned())?;
    let mut openai_value = json!({
        "prompt_tokens": input,
        "completion_tokens": output,
        "total_tokens": total
    });
    if let Some(details) = usage.get("input_tokens_details") {
        if !details.is_object() && !details.is_null() {
            return Err(INVALID_DECISION_RESPONSE.to_owned());
        }
        if let Some(details) = details.as_object() {
            for key in [
                "cached_tokens",
                "cache_write_tokens",
                "cache_creation_input_tokens",
                "audio_tokens",
                "image_tokens",
                "video_tokens",
            ] {
                if details
                    .get(key)
                    .is_some_and(|value| !value.is_null() && token_count(Some(value)).is_none())
                {
                    return Err(INVALID_DECISION_RESPONSE.to_owned());
                }
            }
        }
        openai_value["prompt_tokens_details"] = details.clone();
    }
    let openai: OpenAIUsage =
        serde_json::from_value(openai_value).map_err(|_| INVALID_DECISION_RESPONSE.to_owned())?;
    Ok(openai_usage_to_usage(&openai))
}

fn token_count(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    if let Some(count) = value.as_u64() {
        return (count <= MAX_SAFE_INTEGER).then_some(count);
    }
    let count = value.as_f64()?;
    (count.is_finite() && count.fract() == 0.0 && count >= 0.0 && count <= MAX_SAFE_INTEGER as f64)
        .then_some(count as u64)
}

fn usage_from_headers(headers: &HeaderMap) -> Usage {
    let values = headers
        .iter()
        .filter_map(|(name, value)| {
            Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))
        })
        .collect();
    parse_usage_headers(&values)
}
