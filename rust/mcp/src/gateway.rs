use std::collections::BTreeMap;

use serde_json::Value;
use url::Url;

use crate::dispatch::{RequestContext, ToolError};
use crate::streaming::{CancellationToken, SseResponse};

pub const DEFAULT_API_BASE_URL: &str = "https://gen.pollinations.ai";

pub fn validate_api_base_url(configured: Option<&str>) -> Result<String, ToolError> {
    let configured = configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_API_BASE_URL);
    let normalized = configured.trim_end_matches('/').to_owned();
    let parsed = Url::parse(&normalized).map_err(|_| invalid_base_url())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(invalid_base_url());
    }
    if !parsed.username().is_empty()
        || parsed
            .password()
            .map(|password| !password.is_empty())
            .unwrap_or(false)
    {
        return Err(ToolError::new(
            "Invalid POLLINATIONS_BASE_URL: credentials in the URL are not supported.",
        ));
    }
    if parsed
        .query()
        .map(|query| !query.is_empty())
        .unwrap_or(false)
        || parsed
            .fragment()
            .map(|fragment| !fragment.is_empty())
            .unwrap_or(false)
    {
        return Err(ToolError::new(
            "Invalid POLLINATIONS_BASE_URL: query strings and fragments are not supported.",
        ));
    }
    Ok(normalized)
}

fn invalid_base_url() -> ToolError {
    ToolError::new("Invalid POLLINATIONS_BASE_URL: expected an absolute HTTP(S) URL.")
}

pub fn build_url(base: &str, path: &str, params: &[(&str, Value)]) -> Result<String, ToolError> {
    let base = validate_api_base_url(Some(base))?;
    let normalized_path = if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("/{path}")
    };
    let mut url = Url::parse(&format!("{base}{normalized_path}"))
        .map_err(|_| ToolError::new("Invalid API URL path"))?;
    let mut pairs = url.query_pairs().into_owned().collect::<Vec<_>>();

    for (key, value) in params {
        if value.is_null() {
            continue;
        }
        let value = query_value(value);
        if let Some(index) = pairs
            .iter()
            .position(|(existing, _)| existing.as_str() == *key)
        {
            pairs[index].1 = value;
            let mut seen = false;
            pairs.retain(|(existing, _)| {
                if existing.as_str() != *key {
                    return true;
                }
                if seen {
                    return false;
                }
                seen = true;
                true
            });
        } else {
            pairs.push(((*key).to_owned(), value));
        }
    }

    url.set_query(None);
    if !pairs.is_empty() {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(&key, &value);
        }
    }
    Ok(url.to_string())
}

fn query_value(value: &Value) -> String {
    match value {
        Value::Array(values) => values
            .iter()
            .map(|value| match value {
                Value::Null => String::new(),
                _ => js_string(value),
            })
            .collect::<Vec<_>>()
            .join("|"),
        _ => js_string(value),
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::String(value) => value.clone(),
        Value::Number(value) => value.to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Array(values) => values
            .iter()
            .map(|value| match value {
                Value::Null => String::new(),
                _ => js_string(value),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRequest {
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
    pub body: Option<Vec<u8>>,
}

impl GatewayRequest {
    pub fn new(url: impl Into<String>, method: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            method: method.into(),
            headers: BTreeMap::new(),
            body: None,
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        let name = name.into();
        set_header(&mut self.headers, &name, value.into());
        self
    }

    pub fn with_body(mut self, body: impl AsRef<[u8]>) -> Self {
        self.body = Some(body.as_ref().to_vec());
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl GatewayResponse {
    pub fn new(status: u16, body: impl AsRef<[u8]>) -> Self {
        Self {
            status,
            headers: BTreeMap::new(),
            body: body.as_ref().to_vec(),
        }
    }

    pub fn text(status: u16, body: impl AsRef<[u8]>) -> Self {
        let mut response = Self::new(status, body);
        response.headers.insert(
            "Content-Type".to_owned(),
            "text/plain; charset=utf-8".to_owned(),
        );
        response
    }

    pub fn json(status: u16, value: Value) -> Self {
        let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
        let mut response = Self::new(status, body);
        response
            .headers
            .insert("Content-Type".to_owned(), "application/json".to_owned());
        response
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub trait GatewayAdapter {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError>;

    /// Streaming form for SSE endpoints. Existing buffered adapters retain a
    /// compatible default; network adapters override it with a live reader.
    fn send_streaming(
        &self,
        request: GatewayRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        let response = self.send(request)?;
        if !(200..300).contains(&response.status) {
            return Err(ToolError::new(parse_api_error(
                response.status,
                &response.body_text(),
            )));
        }
        let is_sse = response.header("content-type").map(|value| {
            value
                .split(';')
                .next()
                .map(str::trim)
                .map(|value| value.eq_ignore_ascii_case("text/event-stream"))
                .unwrap_or(false)
        }) == Some(true)
            || looks_like_sse(&response.body);
        if !is_sse {
            return Err(ToolError::new(
                "Gateway returned a non-SSE response for a streaming request",
            ));
        }
        SseResponse::from_bytes(
            response.status,
            response.headers,
            &response.body,
            cancellation,
        )
    }
}

fn looks_like_sse(body: &[u8]) -> bool {
    let body = String::from_utf8_lossy(body);
    let body = body.trim_start();
    body.starts_with("data:")
        || body.starts_with("event:")
        || body.starts_with("id:")
        || body.starts_with("retry:")
        || body.starts_with(':')
}

pub fn fetch_with_auth(
    adapter: &dyn GatewayAdapter,
    mut request: GatewayRequest,
    context: Option<&RequestContext>,
) -> Result<GatewayResponse, ToolError> {
    if let Some(context) = context {
        for (name, value) in context.auth_headers() {
            set_header(&mut request.headers, &name, value);
        }
    }
    adapter.send(request)
}

pub fn fetch_response_with_auth(
    adapter: &dyn GatewayAdapter,
    request: GatewayRequest,
    context: Option<&RequestContext>,
) -> Result<GatewayResponse, ToolError> {
    let response = fetch_with_auth(adapter, request, context)?;
    if (200..300).contains(&response.status) {
        return Ok(response);
    }
    Err(ToolError::new(parse_api_error(
        response.status,
        &response.body_text(),
    )))
}

pub fn fetch_json_with_auth(
    adapter: &dyn GatewayAdapter,
    request: GatewayRequest,
    context: Option<&RequestContext>,
) -> Result<Value, ToolError> {
    let response = fetch_response_with_auth(adapter, request, context)?;
    serde_json::from_slice(&response.body).map_err(|error| ToolError::new(error.to_string()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaLink {
    pub content_type: String,
    pub media_url: String,
}

pub fn read_media_link(response: &GatewayResponse) -> Result<MediaLink, ToolError> {
    let content_type = response
        .header("content-type")
        .filter(|value| !value.is_empty())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let media_url = response
        .header("link")
        .and_then(parse_enclosure_link)
        .ok_or_else(|| ToolError::new("Media generation returned no public file URL"))?;
    Ok(MediaLink {
        content_type,
        media_url: media_url.to_owned(),
    })
}

fn parse_enclosure_link(header: &str) -> Option<&str> {
    let value = header
        .strip_prefix('<')?
        .strip_suffix(">; rel=\"enclosure\"")?;
    if value.is_empty() || value.contains('>') {
        None
    } else {
        Some(value)
    }
}

pub fn fetch_media_link(
    adapter: &dyn GatewayAdapter,
    request: GatewayRequest,
    context: Option<&RequestContext>,
) -> Result<MediaLink, ToolError> {
    let response = fetch_response_with_auth(adapter, request, context)?;
    read_media_link(&response)
}

#[derive(Debug, Clone, PartialEq)]
pub enum MediaRequestOutcome {
    Job(Value),
    Response(GatewayResponse),
}

pub fn request_media(
    adapter: &dyn GatewayAdapter,
    mut request: GatewayRequest,
    context: Option<&RequestContext>,
    prefer_async: bool,
) -> Result<MediaRequestOutcome, ToolError> {
    if prefer_async {
        set_header(&mut request.headers, "Prefer", "respond-async".to_owned());
    }
    let response = fetch_response_with_auth(adapter, request, context)?;
    if response.status == 202 {
        let job = serde_json::from_slice(&response.body)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(MediaRequestOutcome::Job(job))
    } else {
        Ok(MediaRequestOutcome::Response(response))
    }
}

pub fn parse_api_error(status: u16, error_text: &str) -> String {
    let parsed = serde_json::from_str::<Value>(error_text).ok();
    let gateway_message = parsed
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(|error| error.get("message"))
        .filter(|value| !value.is_null())
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|value| value.get("message"))
                .filter(|value| !value.is_null())
        })
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|value| value.get("error"))
                .filter(|value| !value.is_null())
        });
    let json_message = match gateway_message {
        Some(Value::String(message)) if !message.trim().is_empty() => Some(message.clone()),
        _ => None,
    };
    let raw_message = gateway_message
        .cloned()
        .unwrap_or_else(|| Value::String(error_text.to_owned()));
    let error_message = match raw_message {
        Value::String(message) => message,
        other => serde_json::to_string(&other).unwrap_or_default(),
    };

    match status {
        400 => {
            let lower = error_message.to_lowercase();
            if lower.contains("content moderation")
                || lower.contains("safety")
                || lower.contains("blocked")
            {
                "Content blocked by safety filters. Try rephrasing your prompt or disable 'safe' mode if appropriate.".to_owned()
            } else if lower.contains("invalid model") {
                "Invalid model specified. Use listModels to see available options.".to_owned()
            } else {
                format!("Bad request: {error_message}")
            }
        }
        401 => {
            if error_message.is_empty() {
                "Authentication failed. Send a valid API key as an Authorization bearer token. Get your key at https://enter.pollinations.ai/keys".to_owned()
            } else {
                error_message
            }
        }
        402 => {
            if error_message.is_empty() {
                "Check the account balance and key budget.".to_owned()
            } else {
                error_message
            }
        }
        403 => {
            if error_message.is_empty() {
                "Access forbidden. Your API key may not have permission for this operation."
                    .to_owned()
            } else {
                error_message
            }
        }
        404 => json_message.unwrap_or_else(|| {
            "Resource not found. The requested endpoint or model may not exist.".to_owned()
        }),
        429 => {
            if error_message.is_empty() {
                "Rate limited. You're making too many requests.".to_owned()
            } else {
                error_message
            }
        }
        500 => format!("Server error: {error_message}. Please try again later."),
        502 | 503 | 504 => json_message.unwrap_or_else(|| {
            "Service temporarily unavailable. Please try again in a few moments.".to_owned()
        }),
        _ => format!("Request failed ({status}): {error_message}"),
    }
}

fn set_header(headers: &mut BTreeMap<String, String>, name: &str, value: String) {
    if let Some(existing) = headers
        .keys()
        .find(|key| key.eq_ignore_ascii_case(name))
        .cloned()
    {
        headers.remove(&existing);
    }
    headers.insert(name.to_owned(), value);
}

fn header<'a>(headers: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}
