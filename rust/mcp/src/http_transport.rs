use std::collections::BTreeMap;
use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use url::Url;

use crate::dispatch::ToolError;
use crate::gateway::{GatewayAdapter, GatewayRequest, GatewayResponse};
use crate::http::{buffered_sse_response, HttpAdapter, HttpRequest, HttpResponse};
use crate::rate_limit::{InMemoryRateLimiter, RateLimitAdapter, RateLimitDecision};
use crate::streaming::{CancellationToken, SseResponse};
use crate::MAX_BODY_BYTES;

const DEFAULT_IP_RATE_LIMIT: u32 = 200;
const DEFAULT_IP_RATE_WINDOW: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct IpRateLimiter {
    limit: u32,
    window: Duration,
    adapter: Arc<dyn RateLimitAdapter>,
}

impl IpRateLimiter {
    fn with_adapter(limit: u32, window: Duration, adapter: Arc<dyn RateLimitAdapter>) -> Self {
        Self {
            limit,
            window,
            adapter,
        }
    }

    fn check(&self, ip: &str, now: Instant) -> Result<RateLimitDecision, ToolError> {
        self.adapter.check_at(ip, self.limit, self.window, now)
    }
}

#[derive(Clone)]
pub struct LoopbackHttpAdapter {
    address: SocketAddr,
    connection: Arc<Mutex<ConnectionState>>,
    rate_limiter: IpRateLimiter,
}

#[derive(Default)]
struct ConnectionState {
    reader: Option<BufReader<TcpStream>>,
}

impl fmt::Debug for LoopbackHttpAdapter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LoopbackHttpAdapter")
            .field("address", &self.address)
            .finish()
    }
}

impl LoopbackHttpAdapter {
    pub fn new(address: SocketAddr) -> Result<Self, ToolError> {
        Self::with_ip_rate_limit(address, DEFAULT_IP_RATE_LIMIT, DEFAULT_IP_RATE_WINDOW)
    }

    pub fn with_ip_rate_limit(
        address: SocketAddr,
        limit: u32,
        window: Duration,
    ) -> Result<Self, ToolError> {
        Self::with_rate_limit_adapter(address, Arc::new(InMemoryRateLimiter::new()), limit, window)
    }

    pub fn with_rate_limit_adapter(
        address: SocketAddr,
        adapter: Arc<dyn RateLimitAdapter>,
        limit: u32,
        window: Duration,
    ) -> Result<Self, ToolError> {
        if !address.ip().is_loopback() {
            return Err(ToolError::new(
                "LoopbackHttpAdapter only accepts loopback addresses",
            ));
        }
        if limit == 0 || window.is_zero() {
            return Err(ToolError::new(
                "IP rate limit requires a positive limit and window",
            ));
        }
        Ok(Self {
            address,
            connection: Arc::new(Mutex::new(ConnectionState::default())),
            rate_limiter: IpRateLimiter::with_adapter(limit, window, adapter),
        })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn handle(&self, request: HttpRequest) -> HttpResponse {
        self.handle_at(request, Instant::now())
    }

    pub fn handle_at(&self, request: HttpRequest, now: Instant) -> HttpResponse {
        self.handle_inner(request, now)
    }

    fn handle_inner(&self, request: HttpRequest, now: Instant) -> HttpResponse {
        if let Some(response) = self.preflight(&request, now) {
            return response;
        }
        match self.send(request) {
            Ok(response) => response,
            Err(error) => HttpResponse::text(502, error.message()),
        }
    }

    fn preflight(&self, request: &HttpRequest, now: Instant) -> Option<HttpResponse> {
        if request.path == "/" {
            if let Some(ip) = request
                .header("cf-connecting-ip")
                .filter(|ip| !ip.is_empty())
            {
                match self.rate_limiter.check(ip, now) {
                    Ok(decision) if decision.allowed => {}
                    Ok(decision) => {
                        return Some(rate_limited_response(decision.retry_after));
                    }
                    Err(error) => {
                        return Some(HttpResponse::text(502, error.message()));
                    }
                }
            }
        }
        if request.body.len() > MAX_BODY_BYTES {
            return Some(HttpResponse::text(413, "Payload Too Large"));
        }
        if let Err(error) = validate_request(request) {
            return Some(HttpResponse::text(400, error.message()));
        }
        None
    }

    pub fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        self.handle_streaming_with_cancellation(request, CancellationToken::new())
    }

    pub fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        if let Some(response) = self.preflight(&request, Instant::now()) {
            return buffered_sse_response(response, cancellation);
        }
        self.send_streaming(request, cancellation)
    }

    fn send_streaming(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        open_sse_stream(
            &self.address,
            &request.method,
            &request.path,
            &request.headers,
            request.body.as_bytes(),
            cancellation,
        )
    }

    fn send(&self, request: HttpRequest) -> Result<HttpResponse, ToolError> {
        let close_requested = headers_have_token(&request.headers, "connection", "close");
        let mut state = self
            .connection
            .lock()
            .map_err(|_| ToolError::new("HTTP connection lock failed"))?;
        let result = send_on_connection(&self.address, &mut state, &request, close_requested);
        if result.is_err() {
            state.reader = None;
        }
        result
    }
}

/// One-shot HTTP network adapter for loopback tests and native local use.
/// It deliberately has no URL resolver or external-network fallback.
#[derive(Clone)]
pub struct LoopbackNetworkAdapter {
    inner: LoopbackHttpAdapter,
}

impl fmt::Debug for LoopbackNetworkAdapter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LoopbackNetworkAdapter")
            .field("address", &self.inner.address())
            .finish()
    }
}

impl LoopbackNetworkAdapter {
    pub fn new(address: SocketAddr) -> Result<Self, ToolError> {
        Ok(Self {
            inner: LoopbackHttpAdapter::new(address)?,
        })
    }

    pub fn with_ip_rate_limit(
        address: SocketAddr,
        limit: u32,
        window: Duration,
    ) -> Result<Self, ToolError> {
        Ok(Self {
            inner: LoopbackHttpAdapter::with_ip_rate_limit(address, limit, window)?,
        })
    }

    pub fn with_rate_limit_adapter(
        address: SocketAddr,
        adapter: Arc<dyn RateLimitAdapter>,
        limit: u32,
        window: Duration,
    ) -> Result<Self, ToolError> {
        Ok(Self {
            inner: LoopbackHttpAdapter::with_rate_limit_adapter(address, adapter, limit, window)?,
        })
    }

    pub fn address(&self) -> SocketAddr {
        self.inner.address()
    }

    pub fn handle_at(&self, request: HttpRequest, now: Instant) -> HttpResponse {
        self.inner.handle_at(request, now)
    }

    pub fn send(&self, request: HttpRequest) -> Result<HttpResponse, ToolError> {
        if request.body.len() > MAX_BODY_BYTES {
            return Err(ToolError::new("Payload Too Large"));
        }
        validate_request(&request)?;
        self.inner.send(request)
    }

    pub fn send_streaming(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        if request.body.len() > MAX_BODY_BYTES {
            return Err(ToolError::new("Payload Too Large"));
        }
        validate_request(&request)?;
        self.inner.send_streaming(request, cancellation)
    }
}

impl HttpAdapter for LoopbackNetworkAdapter {
    fn handle(&self, request: HttpRequest) -> HttpResponse {
        self.inner.handle(request)
    }

    fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        self.inner.handle_streaming(request)
    }

    fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        self.inner
            .handle_streaming_with_cancellation(request, cancellation)
    }
}

/// Gateway adapter backed only by a loopback TCP endpoint. Request URLs must
/// also name a loopback host; no DNS or external host is contacted.
#[derive(Clone)]
pub struct LoopbackGatewayAdapter {
    address: SocketAddr,
}

impl fmt::Debug for LoopbackGatewayAdapter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LoopbackGatewayAdapter")
            .field("address", &self.address)
            .finish()
    }
}

impl LoopbackGatewayAdapter {
    pub fn new(address: SocketAddr) -> Result<Self, ToolError> {
        if !address.ip().is_loopback() {
            return Err(ToolError::new(
                "LoopbackGatewayAdapter only accepts loopback addresses",
            ));
        }
        Ok(Self { address })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.send_request(request)
    }

    pub fn send_streaming(
        &self,
        request: GatewayRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        let (method, path, headers, body) = gateway_request_parts(request)?;
        open_sse_stream(&self.address, &method, &path, &headers, &body, cancellation)
    }

    fn send_request(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        let (method, path, headers, body) = gateway_request_parts(request)?;
        let timeout = Duration::from_secs(5);
        let stream = TcpStream::connect_timeout(&self.address, timeout).map_err(io_error)?;
        stream.set_read_timeout(Some(timeout)).map_err(io_error)?;
        stream.set_write_timeout(Some(timeout)).map_err(io_error)?;
        let mut reader = BufReader::new(stream);
        write_request_parts(
            &mut reader,
            &self.address,
            &method,
            &path,
            &headers,
            &body,
            true,
        )?;
        let (_version, status, headers, body, _close) = read_response_bytes(&mut reader)?;
        Ok(GatewayResponse {
            status,
            headers,
            body,
        })
    }
}

impl GatewayAdapter for LoopbackGatewayAdapter {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.send_request(request)
    }

    fn send_streaming(
        &self,
        request: GatewayRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        LoopbackGatewayAdapter::send_streaming(self, request, cancellation)
    }
}

fn gateway_request_parts(
    request: GatewayRequest,
) -> Result<(String, String, BTreeMap<String, String>, Vec<u8>), ToolError> {
    let GatewayRequest {
        url,
        method,
        headers,
        body,
    } = request;
    let parsed = Url::parse(&url).map_err(|_| ToolError::new("Invalid gateway URL"))?;
    if parsed.scheme() != "http" {
        return Err(ToolError::new(
            "Loopback gateway adapter only supports plain HTTP URLs",
        ));
    }
    if !parsed.username().is_empty()
        || parsed
            .password()
            .map(|password| !password.is_empty())
            .unwrap_or(false)
    {
        return Err(ToolError::new("Gateway URL credentials are not supported"));
    }
    if !is_loopback_url_host(parsed.host_str()) {
        return Err(ToolError::new(
            "LoopbackGatewayAdapter only accepts loopback URL hosts",
        ));
    }
    let mut path = parsed.path().to_owned();
    if let Some(query) = parsed.query() {
        path.push('?');
        path.push_str(query);
    }
    let validation = HttpRequest {
        method: method.clone(),
        path: path.clone(),
        headers: headers.clone(),
        body: String::new(),
    };
    validate_request(&validation)?;
    Ok((method, path, headers, body.unwrap_or_default()))
}

fn is_loopback_url_host(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .map(|address| address.is_loopback())
            .unwrap_or(false)
}

impl HttpAdapter for LoopbackHttpAdapter {
    fn handle(&self, request: HttpRequest) -> HttpResponse {
        self.handle_at(request, Instant::now())
    }

    fn handle_streaming(&self, request: HttpRequest) -> Result<SseResponse, ToolError> {
        LoopbackHttpAdapter::handle_streaming(self, request)
    }

    fn handle_streaming_with_cancellation(
        &self,
        request: HttpRequest,
        cancellation: CancellationToken,
    ) -> Result<SseResponse, ToolError> {
        LoopbackHttpAdapter::handle_streaming_with_cancellation(self, request, cancellation)
    }
}

fn rate_limited_response(retry_after: u64) -> HttpResponse {
    let mut response = HttpResponse::json(
        429,
        serde_json::json!({
            "error": "rate_limited",
            "message": "Too many requests. Please slow down.",
        }),
    );
    response
        .headers
        .insert("Retry-After".to_owned(), retry_after.to_string());
    response
}

enum ResponseBodyReader {
    Close(BufReader<TcpStream>),
    Length(std::io::Take<BufReader<TcpStream>>),
    Chunked(ChunkedBodyReader),
}

impl Read for ResponseBodyReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Close(reader) => reader.read(output),
            Self::Length(reader) => reader.read(output),
            Self::Chunked(reader) => reader.read(output),
        }
    }
}

struct ChunkedBodyReader {
    reader: BufReader<TcpStream>,
    remaining: usize,
    done: bool,
}

impl ChunkedBodyReader {
    fn new(reader: BufReader<TcpStream>) -> Self {
        Self {
            reader,
            remaining: 0,
            done: false,
        }
    }

    fn read_size(&mut self) -> std::io::Result<usize> {
        let line = read_body_line(&mut self.reader)?;
        let line = trim_line_ending(&line);
        let size = line.split(';').next().unwrap_or_default().trim();
        usize::from_str_radix(size, 16).map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid HTTP chunk size")
        })
    }
}

impl Read for ChunkedBodyReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        if output.is_empty() || self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            self.remaining = self.read_size()?;
            if self.remaining == 0 {
                loop {
                    let trailer = read_body_line(&mut self.reader)?;
                    if trailer == "\r\n" || trailer == "\n" {
                        break;
                    }
                }
                self.done = true;
                return Ok(0);
            }
        }
        let count = output.len().min(self.remaining);
        let count = self.reader.read(&mut output[..count])?;
        if count == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "Unexpected EOF in HTTP chunk",
            ));
        }
        self.remaining -= count;
        if self.remaining == 0 {
            let mut ending = [0u8; 2];
            self.reader.read_exact(&mut ending)?;
            if &ending != b"\r\n" {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Invalid HTTP chunk ending",
                ));
            }
        }
        Ok(count)
    }
}

fn read_body_line(reader: &mut BufReader<TcpStream>) -> std::io::Result<String> {
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "Unexpected EOF",
        ));
    }
    Ok(line)
}

fn send_on_connection(
    address: &SocketAddr,
    state: &mut ConnectionState,
    request: &HttpRequest,
    close_requested: bool,
) -> Result<HttpResponse, ToolError> {
    if state.reader.is_none() {
        let timeout = Duration::from_secs(5);
        let stream = TcpStream::connect_timeout(address, timeout).map_err(io_error)?;
        stream.set_read_timeout(Some(timeout)).map_err(io_error)?;
        stream.set_write_timeout(Some(timeout)).map_err(io_error)?;
        state.reader = Some(BufReader::new(stream));
    }

    let (response, response_close) = {
        let reader = state.reader.as_mut().expect("connection reader missing");
        write_request(reader, address, request, close_requested)?;
        read_response(reader)?
    };
    if close_requested || response_close {
        if let Some(reader) = state.reader.take() {
            let _ = reader.into_inner().shutdown(Shutdown::Both);
        }
    }
    Ok(response)
}

fn write_request(
    reader: &mut BufReader<TcpStream>,
    address: &SocketAddr,
    request: &HttpRequest,
    close_requested: bool,
) -> Result<(), ToolError> {
    write_request_parts(
        reader,
        address,
        &request.method,
        &request.path,
        &request.headers,
        request.body.as_bytes(),
        close_requested,
    )
}

fn write_request_parts(
    reader: &mut BufReader<TcpStream>,
    address: &SocketAddr,
    method: &str,
    path: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    close_requested: bool,
) -> Result<(), ToolError> {
    let mut head = format!("{method} {path} HTTP/1.1\r\n");
    for (name, value) in headers {
        if matches_ignore_ascii_case(
            name,
            &[
                "host",
                "content-length",
                "connection",
                "transfer-encoding",
                "expect",
            ],
        ) {
            continue;
        }
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    let connection = if close_requested {
        "close"
    } else {
        "keep-alive"
    };
    head.push_str(&format!(
        "Host: {}\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n",
        address,
        body.len(),
        connection
    ));
    let stream = reader.get_mut();
    stream.write_all(head.as_bytes()).map_err(io_error)?;
    stream.write_all(body).map_err(io_error)?;
    stream.flush().map_err(io_error)
}

fn open_sse_stream(
    address: &SocketAddr,
    method: &str,
    path: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    cancellation: CancellationToken,
) -> Result<SseResponse, ToolError> {
    let close_requested = headers_have_token(headers, "connection", "close");
    let timeout = Duration::from_secs(5);
    let stream = TcpStream::connect_timeout(address, timeout).map_err(io_error)?;
    stream.set_read_timeout(Some(timeout)).map_err(io_error)?;
    stream.set_write_timeout(Some(timeout)).map_err(io_error)?;
    let mut reader = BufReader::new(stream);
    write_request_parts(
        &mut reader,
        address,
        method,
        path,
        headers,
        body,
        close_requested,
    )?;
    let (_version, status, response_headers) = read_head(&mut reader)?;
    if !(200..300).contains(&status) {
        return Err(ToolError::new(format!(
            "SSE upstream returned HTTP {status}"
        )));
    }
    let is_sse = response_headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("content-type")
            && value
                .split(';')
                .next()
                .map(str::trim)
                .map(|value| value.eq_ignore_ascii_case("text/event-stream"))
                .unwrap_or(false)
    });
    if !is_sse {
        return Err(ToolError::new("SSE upstream returned a non-SSE response"));
    }
    reader
        .get_ref()
        .set_read_timeout(Some(Duration::from_millis(100)))
        .map_err(io_error)?;
    let chunked = headers_have_token(&response_headers, "transfer-encoding", "chunked");
    let length = if chunked {
        None
    } else {
        content_length(&response_headers)?
    };
    let body = if chunked {
        ResponseBodyReader::Chunked(ChunkedBodyReader::new(reader))
    } else if let Some(length) = length {
        ResponseBodyReader::Length(reader.take(length as u64))
    } else {
        ResponseBodyReader::Close(reader)
    };
    Ok(SseResponse::from_reader(
        status,
        response_headers,
        body,
        cancellation,
    ))
}

fn read_response(reader: &mut BufReader<TcpStream>) -> Result<(HttpResponse, bool), ToolError> {
    let (_version, status, headers, body, response_close) = read_response_bytes(reader)?;
    Ok((
        HttpResponse {
            status,
            headers,
            body: String::from_utf8_lossy(&body).into_owned(),
        },
        response_close,
    ))
}

fn read_response_bytes(
    reader: &mut BufReader<TcpStream>,
) -> Result<(String, u16, BTreeMap<String, String>, Vec<u8>, bool), ToolError> {
    let (version, status, headers) = read_head(reader)?;
    let no_body = (100..200).contains(&status) || status == 204 || status == 304;
    let chunked = headers_have_token(&headers, "transfer-encoding", "chunked");
    let content_length = if no_body {
        None
    } else {
        content_length(&headers)?
    };
    let close_delimited = !no_body && !chunked && content_length.is_none();
    let body = if no_body {
        Vec::new()
    } else if chunked {
        read_chunked_body(reader)?
    } else if let Some(length) = content_length {
        let mut body = vec![0; length];
        reader.read_exact(&mut body).map_err(io_error)?;
        body
    } else {
        let mut body = Vec::new();
        reader.read_to_end(&mut body).map_err(io_error)?;
        body
    };
    let response_close = headers_have_token(&headers, "connection", "close")
        || (version == "HTTP/1.0" && !headers_have_token(&headers, "connection", "keep-alive"))
        || close_delimited;
    Ok((version, status, headers, body, response_close))
}

fn read_head(
    reader: &mut BufReader<TcpStream>,
) -> Result<(String, u16, BTreeMap<String, String>), ToolError> {
    let status_line = read_line(reader)?;
    let status_line = trim_line_ending(&status_line);
    let mut parts = status_line.split_whitespace();
    let version = parts
        .next()
        .ok_or_else(|| ToolError::new("Invalid HTTP status line"))?;
    if !version.starts_with("HTTP/") {
        return Err(ToolError::new("Invalid HTTP status line"));
    }
    let status = parts
        .next()
        .and_then(|status| status.parse::<u16>().ok())
        .ok_or_else(|| ToolError::new("Invalid HTTP status line"))?;
    let version = version.to_owned();
    let mut headers = BTreeMap::new();
    loop {
        let line = read_line(reader)?;
        if line == "\r\n" || line == "\n" {
            break;
        }
        let line = trim_line_ending(&line);
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| ToolError::new("Invalid HTTP response header"))?;
        headers.insert(name.to_owned(), value.trim_start().to_owned());
    }
    Ok((version, status, headers))
}

fn read_line(reader: &mut BufReader<TcpStream>) -> Result<String, ToolError> {
    let mut line = String::new();
    if reader.read_line(&mut line).map_err(io_error)? == 0 {
        return Err(ToolError::new("Unexpected EOF"));
    }
    Ok(line)
}

fn read_chunked_body(reader: &mut BufReader<TcpStream>) -> Result<Vec<u8>, ToolError> {
    let mut body = Vec::new();
    loop {
        let line = read_line(reader)?;
        let line = trim_line_ending(&line);
        let size = line.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size, 16)
            .map_err(|_| ToolError::new("Invalid HTTP chunk size"))?;
        if size == 0 {
            loop {
                let trailer = read_line(reader)?;
                if trailer == "\r\n" || trailer == "\n" {
                    break;
                }
            }
            return Ok(body);
        }
        let end = body
            .len()
            .checked_add(size)
            .ok_or_else(|| ToolError::new("Chunked body too large"))?;
        body.try_reserve(size)
            .map_err(|_| ToolError::new("Chunked body too large"))?;
        let start = body.len();
        body.resize(end, 0);
        reader.read_exact(&mut body[start..]).map_err(io_error)?;
        let mut ending = [0u8; 2];
        reader.read_exact(&mut ending).map_err(io_error)?;
        if &ending != b"\r\n" {
            return Err(ToolError::new("Invalid HTTP chunk ending"));
        }
    }
}

fn content_length(headers: &BTreeMap<String, String>) -> Result<Option<usize>, ToolError> {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .map(|(_, value)| {
            value
                .trim()
                .parse::<usize>()
                .map_err(|_| ToolError::new("Invalid HTTP content length"))
        })
        .transpose()
}

fn headers_have_token(headers: &BTreeMap<String, String>, name: &str, token: &str) -> bool {
    headers.iter().any(|(header, value)| {
        header.eq_ignore_ascii_case(name)
            && value
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case(token))
    })
}

fn validate_request(request: &HttpRequest) -> Result<(), ToolError> {
    if request.method.is_empty()
        || request
            .method
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(ToolError::new("Invalid HTTP method"));
    }
    if !request.path.starts_with('/')
        || request
            .path
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(ToolError::new("Invalid HTTP request path"));
    }
    for (name, value) in &request.headers {
        if name.is_empty()
            || name.chars().any(|character| {
                character.is_whitespace() || character.is_control() || character == ':'
            })
            || value
                .chars()
                .any(|character| matches!(character, '\r' | '\n'))
        {
            return Err(ToolError::new("Invalid HTTP header"));
        }
    }
    Ok(())
}

fn matches_ignore_ascii_case(value: &str, candidates: &[&str]) -> bool {
    candidates
        .iter()
        .any(|candidate| value.eq_ignore_ascii_case(candidate))
}

fn trim_line_ending(line: &str) -> &str {
    line.strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line)
}

fn io_error(error: std::io::Error) -> ToolError {
    ToolError::new(error.to_string())
}
