use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use pollinations_registry::{get_openai_embedding_usage, parse_usage_headers, Usage, UsageType};
use serde_json::{json, Map, Value};

use crate::{proxy, text, AppState};

const DEFAULT_EMBEDDING_MODEL: &str = "openai/text-embedding-3-small";
const DEFAULT_MODERATION_MODEL: &str = "qwen-safety";
const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 100 * 1024 * 1024;
const INVALID_EMBEDDING_RESPONSE: &str =
    "Embeddings provider returned an invalid response or omitted usage";
const INVALID_MODERATION_RESPONSE: &str = "Moderations provider returned an invalid response";
const MAX_BATCH_SIZE: usize = 32;
const AUDIO_FORMATS: &[&str] = &[
    "mp3", "mpeg", "wav", "x-wav", "aiff", "aac", "ogg", "oga", "flac", "mp4", "m4a", "webm",
    "opus",
];
const TASK_TYPES: &[&str] = &[
    "SEMANTIC_SIMILARITY",
    "CLASSIFICATION",
    "CLUSTERING",
    "RETRIEVAL_DOCUMENT",
    "RETRIEVAL_QUERY",
    "CODE_RETRIEVAL_QUERY",
    "QUESTION_ANSWERING",
    "FACT_VERIFICATION",
];
const MODERATION_CATEGORIES: &[&str] = &[
    "harassment",
    "harassment/threatening",
    "hate",
    "hate/threatening",
    "self-harm",
    "self-harm/instructions",
    "self-harm/intent",
    "sexual",
    "sexual/minors",
    "violence",
    "violence/graphic",
    "illicit",
    "illicit/violent",
];

#[derive(Clone, Copy)]
enum Route {
    Embeddings,
    Moderations,
}

pub async fn create_embedding(State(state): State<AppState>, request: Request) -> Response {
    handle(state, request, Route::Embeddings).await
}

pub async fn create_moderation(State(state): State<AppState>, request: Request) -> Response {
    handle(state, request, Route::Moderations).await
}

async fn handle(state: AppState, request: Request, route: Route) -> Response {
    let (parts, body) = request.into_parts();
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
    let requested_model = match route {
        Route::Embeddings => validate_embedding_request(&value),
        Route::Moderations => validate_moderation_request(&value),
    };
    let requested_model = match requested_model {
        Ok(model) => model,
        Err(message) => return text::error_response(StatusCode::BAD_REQUEST, message),
    };
    let endpoint = match route {
        Route::Embeddings => "/v1/embeddings",
        Route::Moderations => "/v1/moderations",
    };
    let models = match text::resolve_models(&state, &requested_model, endpoint) {
        Ok(models) => models,
        Err(message) => return text::error_response(StatusCode::BAD_REQUEST, message),
    };
    let target = state
        .gen_upstream
        .url(&proxy::with_query(endpoint, parts.uri.query()));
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
    json_response(response, model_used, route).await
}

fn requested_model(object: &Map<String, Value>, default: &str) -> Result<String, String> {
    match object.get("model") {
        None => Ok(default.to_owned()),
        Some(Value::String(model)) if !model.is_empty() => Ok(model.clone()),
        Some(Value::String(_)) => Err("model must not be empty".to_owned()),
        Some(_) => Err("model must be a string".to_owned()),
    }
}

fn validate_embedding_request(value: &Value) -> Result<String, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    let model = requested_model(object, DEFAULT_EMBEDDING_MODEL)?;
    validate_embedding_input(
        object
            .get("input")
            .ok_or_else(|| "input is required".to_owned())?,
    )?;
    if let Some(dimensions) = object.get("dimensions") {
        if !dimensions.as_f64().is_some_and(|number| {
            number.is_finite() && number.fract() == 0.0 && (128.0..=4096.0).contains(&number)
        }) {
            return Err("dimensions must be an integer from 128 to 4096".to_owned());
        }
    }
    validate_enum(object, "task_type", TASK_TYPES)?;
    validate_enum(object, "input_type", &["query", "document"])?;
    validate_enum(object, "encoding_format", &["float", "base64"])?;
    Ok(model)
}

fn validate_embedding_input(input: &Value) -> Result<(), String> {
    match input {
        Value::String(text) if !text.is_empty() => Ok(()),
        Value::String(_) => Err("input must not be empty".to_owned()),
        Value::Object(_) => validate_content_part(input),
        Value::Array(items) => {
            if items.is_empty() {
                return Err("input array must not be empty".to_owned());
            }
            if items.iter().all(Value::is_string) {
                if items.len() > MAX_BATCH_SIZE {
                    return Err(format!(
                        "input array must contain at most {MAX_BATCH_SIZE} strings"
                    ));
                }
                if items
                    .iter()
                    .any(|item| item.as_str().is_none_or(|text| text.is_empty()))
                {
                    return Err("input strings must not be empty".to_owned());
                }
                Ok(())
            } else if items.iter().all(Value::is_object) {
                for item in items {
                    validate_content_part(item)?;
                }
                Ok(())
            } else {
                Err("input must contain strings or content parts".to_owned())
            }
        }
        _ => Err("input must be a string or content parts".to_owned()),
    }
}

fn validate_content_part(part: &Value) -> Result<(), String> {
    let object = part
        .as_object()
        .ok_or_else(|| "Content part must be an object".to_owned())?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "Content part type is required".to_owned())?;
    match kind {
        "text" => require_string(object.get("text"), true, "text"),
        "image_url" => {
            let image = object
                .get("image_url")
                .and_then(Value::as_object)
                .ok_or_else(|| "image_url must be an object".to_owned())?;
            require_string(image.get("url"), false, "image_url.url")
        }
        "input_audio" => {
            let audio = object
                .get("input_audio")
                .and_then(Value::as_object)
                .ok_or_else(|| "input_audio must be an object".to_owned())?;
            require_string(audio.get("data"), false, "input_audio.data")?;
            let format = audio
                .get("format")
                .and_then(Value::as_str)
                .ok_or_else(|| "input_audio.format must be a string".to_owned())?;
            if !AUDIO_FORMATS.contains(&format) {
                return Err("Unsupported input_audio.format".to_owned());
            }
            Ok(())
        }
        "video_url" => {
            let video = object
                .get("video_url")
                .and_then(Value::as_object)
                .ok_or_else(|| "video_url must be an object".to_owned())?;
            require_string(video.get("url"), false, "video_url.url")?;
            if let Some(mime_type) = video.get("mime_type") {
                require_string(Some(mime_type), false, "video_url.mime_type")?;
            }
            Ok(())
        }
        _ => Err(format!("Unsupported content part type: {kind}")),
    }
}

fn require_string(value: Option<&Value>, nonempty: bool, name: &str) -> Result<(), String> {
    match value {
        Some(Value::String(text)) if !nonempty || !text.is_empty() => Ok(()),
        Some(Value::String(_)) => Err(format!("{name} must not be empty")),
        _ => Err(format!("{name} must be a string")),
    }
}

fn validate_enum(object: &Map<String, Value>, key: &str, allowed: &[&str]) -> Result<(), String> {
    if let Some(value) = object.get(key) {
        let Some(value) = value.as_str() else {
            return Err(format!("{key} must be a string"));
        };
        if !allowed.contains(&value) {
            return Err(format!("Invalid {key}: {value}"));
        }
    }
    Ok(())
}

fn validate_moderation_request(value: &Value) -> Result<String, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    if let Some(key) = object
        .keys()
        .find(|key| !matches!(key.as_str(), "model" | "input"))
    {
        return Err(format!("Unknown field: {key}"));
    }
    let model = requested_model(object, DEFAULT_MODERATION_MODEL)?;
    match object.get("input") {
        Some(Value::String(text)) if !text.is_empty() => {}
        Some(Value::String(_)) => return Err("input must not be empty".to_owned()),
        Some(Value::Array(items)) if !items.is_empty() && items.len() <= MAX_BATCH_SIZE => {
            if items
                .iter()
                .any(|item| item.as_str().is_none_or(|text| text.is_empty()))
            {
                return Err("input strings must not be nonempty strings".to_owned());
            }
        }
        Some(Value::Array(_)) => {
            return Err("input array must contain 1-32 nonempty strings".to_owned())
        }
        Some(_) => return Err("input must be a string or an array of strings".to_owned()),
        None => return Err("input is required".to_owned()),
    }
    Ok(model)
}

async fn json_response(response: Response, model_used: String, route: Route) -> Response {
    let invalid = match route {
        Route::Embeddings => INVALID_EMBEDDING_RESPONSE,
        Route::Moderations => INVALID_MODERATION_RESPONSE,
    };
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, invalid),
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, invalid),
    };
    let usage = match route {
        Route::Embeddings => {
            let body_usage = match embedding_usage(&value) {
                Ok(usage) => usage,
                Err(_) => return text::error_response(StatusCode::BAD_GATEWAY, invalid),
            };
            let header_usage = usage_from_headers(&parts.headers);
            if header_usage.iter().next().is_some() {
                header_usage
            } else {
                body_usage
            }
        }
        Route::Moderations => {
            if !valid_moderation_response(&value) {
                return text::error_response(StatusCode::BAD_GATEWAY, invalid);
            }
            Usage::default()
        }
    };
    text::add_usage_headers(&mut parts.headers, &model_used, &usage, None);
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    Response::from_parts(parts, Body::from(bytes))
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

fn embedding_usage(value: &Value) -> Result<Usage, String> {
    let object = value
        .as_object()
        .ok_or_else(|| INVALID_EMBEDDING_RESPONSE.to_owned())?;
    if object.get("object").and_then(Value::as_str) != Some("list")
        || !object.get("model").is_some_and(Value::is_string)
    {
        return Err(INVALID_EMBEDDING_RESPONSE.to_owned());
    }
    let data = object
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| INVALID_EMBEDDING_RESPONSE.to_owned())?;
    if !data.iter().all(valid_embedding_item) {
        return Err(INVALID_EMBEDDING_RESPONSE.to_owned());
    }
    let usage =
        get_openai_embedding_usage(value).ok_or_else(|| INVALID_EMBEDDING_RESPONSE.to_owned())?;
    Ok(Usage::from_pairs([(
        UsageType::PromptTextTokens,
        usage.prompt_tokens,
    )]))
}

fn valid_embedding_item(item: &Value) -> bool {
    let Some(item) = item.as_object() else {
        return false;
    };
    if item.get("object").and_then(Value::as_str) != Some("embedding")
        || !item
            .get("index")
            .and_then(Value::as_f64)
            .is_some_and(|number| number.is_finite() && number.fract() == 0.0)
    {
        return false;
    }
    match item.get("embedding") {
        Some(Value::Array(values)) => values
            .iter()
            .all(|value| value.as_f64().is_some_and(f64::is_finite)),
        Some(Value::String(_)) => true,
        _ => false,
    }
}

fn valid_moderation_response(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if !object.get("id").is_some_and(Value::is_string)
        || !object.get("model").is_some_and(Value::is_string)
    {
        return false;
    }
    let Some(results) = object.get("results").and_then(Value::as_array) else {
        return false;
    };
    results.iter().all(|result| {
        let Some(result) = result.as_object() else {
            return false;
        };
        if !result.get("flagged").is_some_and(Value::is_boolean) {
            return false;
        }
        let Some(categories) = result.get("categories").and_then(Value::as_object) else {
            return false;
        };
        let Some(scores) = result.get("category_scores").and_then(Value::as_object) else {
            return false;
        };
        let Some(applied) = result
            .get("category_applied_input_types")
            .and_then(Value::as_object)
        else {
            return false;
        };
        categories
            .iter()
            .all(|(key, value)| is_moderation_category(key) && value.is_boolean())
            && scores.iter().all(|(key, value)| {
                is_moderation_category(key) && value.as_f64().is_some_and(f64::is_finite)
            })
            && applied.iter().all(|(key, value)| {
                is_moderation_category(key)
                    && value
                        .as_array()
                        .is_some_and(|types| types.iter().all(|kind| kind.as_str() == Some("text")))
            })
    })
}

fn is_moderation_category(key: &str) -> bool {
    MODERATION_CATEGORIES.contains(&key)
}
