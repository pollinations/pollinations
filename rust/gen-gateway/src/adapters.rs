use std::{fmt, future::Future, pin::Pin};

use axum::{
    body::{to_bytes, Body},
    extract::Request,
    http::{HeaderName, HeaderValue, StatusCode},
    response::Response,
};
use serde_json::Value;

use crate::config::Upstream;

/// A provider-neutral HTTP request. Paths are relative to the configured
/// upstream and include the query string when one was supplied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl AdapterRequest {
    pub fn new(method: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            method: method.into(),
            path: path.into(),
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.set_header(name, value);
        self
    }

    pub fn with_body(mut self, body: impl AsRef<[u8]>) -> Self {
        self.body = body.as_ref().to_vec();
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn set_header(&mut self, name: impl Into<String>, value: impl Into<String>) {
        let name = name.into();
        self.remove_header(&name);
        self.headers.push((name, value.into()));
    }

    pub fn remove_header(&mut self, name: &str) {
        self.headers
            .retain(|(candidate, _)| !candidate.eq_ignore_ascii_case(name));
    }
}

/// A buffered provider response. Buffering is intentional at this boundary:
/// provider adapters can be replaced by loopback mocks in native tests, while
/// existing streaming text routes continue to use the streaming proxy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl AdapterResponse {
    pub fn new(status: u16, body: impl AsRef<[u8]>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.as_ref().to_vec(),
        }
    }

    pub fn text(status: u16, body: impl Into<String>) -> Self {
        let mut response = Self::new(status, body.into().into_bytes());
        response.set_header("content-type", "text/plain; charset=utf-8");
        response
    }

    pub fn json(status: u16, value: Value) -> Self {
        let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
        let mut response = Self::new(status, body);
        response.set_header("content-type", "application/json; charset=utf-8");
        response
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn set_header(&mut self, name: impl Into<String>, value: impl Into<String>) {
        let name = name.into();
        self.remove_header(&name);
        self.headers.push((name, value.into()));
    }

    pub fn remove_header(&mut self, name: &str) {
        self.headers
            .retain(|(candidate, _)| !candidate.eq_ignore_ascii_case(name));
    }

    pub fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::BAD_GATEWAY);
        let switching_protocols = status == StatusCode::SWITCHING_PROTOCOLS;
        let mut response = Response::new(Body::from(self.body));
        *response.status_mut() = status;
        for (name, value) in self.headers {
            let upgrade_header = switching_protocols
                && (name.eq_ignore_ascii_case("connection")
                    || name.eq_ignore_ascii_case("upgrade"));
            if is_hop_by_hop(&name) && !upgrade_header {
                continue;
            }
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(&value),
            ) {
                response.headers_mut().append(name, value);
            }
        }
        response
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterError {
    pub message: String,
}

impl AdapterError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for AdapterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AdapterError {}

pub type AdapterFuture =
    Pin<Box<dyn Future<Output = Result<AdapterResponse, AdapterError>> + Send + 'static>>;

/// The single HTTP boundary used by MCP, jobs, E2B, media, and realtime
/// routes. Production adapters may use provider bindings; tests can inject a
/// loopback implementation without changing route code.
pub trait ProviderAdapter: Send + Sync {
    fn send(&self, request: AdapterRequest) -> AdapterFuture;

    fn upgrade(&self, _request: AdapterRequest) -> AdapterFuture {
        Box::pin(async { Err(AdapterError::new("WebSocket upgrades are not supported")) })
    }
}

#[derive(Clone)]
pub struct HttpProviderAdapter {
    client: reqwest::Client,
    upstream: Upstream,
}

impl HttpProviderAdapter {
    pub fn new(client: reqwest::Client, upstream: Upstream) -> Self {
        Self { client, upstream }
    }
}

impl ProviderAdapter for HttpProviderAdapter {
    fn send(&self, request: AdapterRequest) -> AdapterFuture {
        let this = self.clone();
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|error| AdapterError::new(error.to_string()))?;
            let mut headers = reqwest::header::HeaderMap::new();
            for (name, value) in request.headers {
                if is_hop_by_hop(&name) || name.eq_ignore_ascii_case("content-length") {
                    continue;
                }
                if let (Ok(name), Ok(value)) = (
                    reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                    reqwest::header::HeaderValue::from_str(&value),
                ) {
                    headers.append(name, value);
                }
            }
            let mut builder = this
                .client
                .request(method.clone(), this.upstream.url(&request.path))
                .headers(headers);
            if !request.body.is_empty()
                || !matches!(method, reqwest::Method::GET | reqwest::Method::HEAD)
            {
                builder = builder.body(request.body);
            }
            let response = builder
                .send()
                .await
                .map_err(|error| AdapterError::new(error.to_string()))?;
            let status = response.status().as_u16();
            let headers = response
                .headers()
                .iter()
                .map(|(name, value)| {
                    (
                        name.as_str().to_owned(),
                        value.to_str().unwrap_or_default().to_owned(),
                    )
                })
                .collect();
            let body = response
                .bytes()
                .await
                .map_err(|error| AdapterError::new(error.to_string()))?
                .to_vec();
            Ok(AdapterResponse {
                status,
                headers,
                body,
            })
        })
    }
}

pub async fn request_from_axum(
    request: Request,
    max_bytes: usize,
) -> Result<AdapterRequest, AdapterResponse> {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, max_bytes).await.map_err(|_| {
        AdapterResponse::text(
            StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
            format!("Request body exceeds the {max_bytes} byte limit"),
        )
    })?;
    let path = parts
        .uri
        .path_and_query()
        .map(|value| value.as_str().to_owned())
        .unwrap_or_else(|| "/".to_owned());
    let headers = parts
        .headers
        .iter()
        .filter(|(name, _)| !name.as_str().eq_ignore_ascii_case("host"))
        .map(|(name, value)| {
            (
                name.as_str().to_owned(),
                value.to_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    Ok(AdapterRequest {
        method: parts.method.to_string(),
        path,
        headers,
        body: body.to_vec(),
    })
}

pub fn adapter_error(error: AdapterError) -> AdapterResponse {
    AdapterResponse::json(
        StatusCode::BAD_GATEWAY.as_u16(),
        serde_json::json!({"error": {"code": "bad_gateway", "message": error.message}}),
    )
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}
