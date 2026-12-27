use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::dispatch::{Dispatcher, RequestContext, ToolError};
use crate::protocol::{JsonRpcRequest, JsonRpcResponse, INVALID_REQUEST, PARSE_ERROR};
use crate::streaming::{CancellationToken, SseDecoder, SseEvent, SseResponse, SseStreamItem};
use crate::MAX_BODY_BYTES;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

impl HttpRequest {
    pub fn new(
        method: impl Into<String>,
        path: impl Into<String>,
        body: impl Into<String>,
    ) -> Self {
        Self {
            method: method.into(),
            path: path.into(),
            headers: BTreeMap::new(),
            body: body.into(),
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.insert(name.into(), value.into());
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

impl HttpResponse {
    pub fn text(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            headers: BTreeMap::from([(
                "Content-Type".to_owned(),
                "text/plain; charset=utf-8".to_owned(),
            )]),
            body: body.into(),
        }
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: BTreeMap::new(),
            body: String::new(),
        }
    }

    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("Content-Type".to_owned(), "application/json".to_owned())]),
            body: serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_owned()),
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

pub trait HttpAdapter {
    fn handle(&self, request: HttpRequest) -> HttpResponse;

    fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        self.handle_streaming_with_cancellation(request, CancellationToken::new())
    }

    fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        buffered_sse_response(self.handle(request), cancellation)
    }
}

pub struct StatelessHttp {
    dispatcher: Dispatcher,
}

impl StatelessHttp {
    pub fn new(dispatcher: Dispatcher) -> Self {
        Self { dispatcher }
    }

    pub fn dispatcher(&self) -> &Dispatcher {
        &self.dispatcher
    }

    pub fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        self.handle_streaming_with_cancellation(request, CancellationToken::new())
    }

    pub fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        buffered_sse_response(self.handle(request), cancellation)
    }

    pub fn handle(&self, request: HttpRequest) -> HttpResponse {
        self.handle_inner(request)
    }

    fn handle_inner(&self, request: HttpRequest) -> HttpResponse {
        if request.method.eq_ignore_ascii_case("GET") && request.path == "/health" {
            return HttpResponse::json(
                200,
                json!({
                    "name": "pollinations-mcp",
                    "transport": "streamable-http",
                    "endpoint": "/",
                    "stateless": true,
                }),
            );
        }
        if request.path != "/" {
            return HttpResponse::text(404, "Not found");
        }

        let Some(token) = read_bearer_token(request.header("authorization")) else {
            return unauthorized_response();
        };
        if !request.method.eq_ignore_ascii_case("POST") {
            return HttpResponse::text(405, "Method Not Allowed");
        }
        if request.body.len() > MAX_BODY_BYTES {
            return HttpResponse::text(413, "Payload Too Large");
        }

        let value: Value = match serde_json::from_str(&request.body) {
            Ok(value) => value,
            Err(_) => {
                return json_rpc_response(
                    400,
                    &JsonRpcResponse::error(Value::Null, PARSE_ERROR, "Parse error"),
                )
            }
        };
        if value.is_array() {
            return HttpResponse::json(
                400,
                json!({
                    "error": "invalid_request",
                    "message": "Batch requests are not supported.",
                }),
            );
        }
        let rpc_request: JsonRpcRequest = match serde_json::from_value(value) {
            Ok(request) => request,
            Err(_) => {
                return json_rpc_response(
                    400,
                    &JsonRpcResponse::error(Value::Null, INVALID_REQUEST, "Invalid Request"),
                )
            }
        };

        let context = RequestContext::from_token(token);
        match self.dispatcher.handle_request(rpc_request, &context) {
            Some(response) => json_rpc_response(200, &response),
            None => HttpResponse::empty(202),
        }
    }
}

impl HttpAdapter for StatelessHttp {
    fn handle(&self, request: HttpRequest) -> HttpResponse {
        self.handle_inner(request)
    }

    fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        StatelessHttp::handle_streaming(self, request)
    }

    fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        StatelessHttp::handle_streaming_with_cancellation(self, request, cancellation)
    }
}

pub(crate) fn buffered_sse_response(
    response: HttpResponse,
    cancellation: CancellationToken,
) -> Result<SseResponse, ToolError> {
    let HttpResponse {
        status,
        mut headers,
        body,
    } = response;
    let is_sse = headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("content-type")
            && value
                .split(';')
                .next()
                .map(str::trim)
                .map(|value| value.eq_ignore_ascii_case("text/event-stream"))
                .unwrap_or(false)
    });
    let events: Vec<SseStreamItem> = if is_sse {
        SseDecoder::new()
            .push(body.as_bytes())?
            .into_iter()
            .map(Ok)
            .collect()
    } else if body.is_empty() {
        Vec::new()
    } else {
        vec![Ok(SseEvent::new(body))]
    };
    headers.insert("Content-Type".to_owned(), "text/event-stream".to_owned());
    Ok(SseResponse::from_results(
        status,
        headers,
        events.into_iter(),
        cancellation,
    ))
}

pub fn read_bearer_token(authorization: Option<&str>) -> Option<String> {
    let authorization = authorization?.trim();
    let mut parts = authorization.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() {
        Some(token.to_owned())
    } else {
        None
    }
}

fn unauthorized_response() -> HttpResponse {
    let mut response = HttpResponse::json(
        401,
        json!({
            "error": "unauthorized",
            "message": "Send a Pollinations API key as a bearer token.",
        }),
    );
    response.headers.insert(
        "WWW-Authenticate".to_owned(),
        "Bearer realm=\"mcp.pollinations.ai\"".to_owned(),
    );
    response
}

fn json_rpc_response(status: u16, response: &JsonRpcResponse) -> HttpResponse {
    match serde_json::to_value(response) {
        Ok(value) => HttpResponse::json(status, value),
        Err(_) => HttpResponse::text(500, "Internal Server Error"),
    }
}
