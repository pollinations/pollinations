use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use pollinations_mcp::{
    Dispatcher, HttpAdapter, HttpRequest, HttpResponse, LoopbackHttpAdapter, StatelessHttp,
    MAX_BODY_BYTES,
};
use serde_json::{json, Value};

struct TestServer {
    address: SocketAddr,
    seen: Arc<Mutex<Vec<String>>>,
    handle: Option<JoinHandle<()>>,
}

impl TestServer {
    fn start(connections: usize) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let server_seen = Arc::clone(&seen);
        let handle = thread::spawn(move || {
            let http = StatelessHttp::new(Dispatcher::new());
            for _ in 0..connections {
                let mut stream = accept(&listener);
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let request = read_request(&mut stream).unwrap();
                server_seen.lock().unwrap().push(
                    request
                        .header("authorization")
                        .unwrap_or("missing")
                        .to_owned(),
                );
                let response = http.handle(request);
                write_response(&mut stream, response).unwrap();
            }
        });
        Self {
            address,
            seen,
            handle: Some(handle),
        }
    }

    fn adapter(&self) -> LoopbackHttpAdapter {
        LoopbackHttpAdapter::new(self.address).unwrap()
    }

    fn seen(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn accept(listener: &TcpListener) -> TcpStream {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match listener.accept() {
            Ok((stream, _)) => return stream,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "loopback accept timed out");
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => panic!("loopback accept failed: {error}"),
        }
    }
}

fn read_request(stream: &mut TcpStream) -> io::Result<HttpRequest> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 4096];
    let header_end = loop {
        if let Some(end) = find_header_end(&bytes) {
            break end;
        }
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            return Err(invalid_data("unexpected EOF"));
        }
        bytes.extend_from_slice(&buffer[..count]);
    };
    let head = std::str::from_utf8(&bytes[..header_end])
        .map_err(|_| invalid_data("invalid header utf8"))?;
    let mut lines = head.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| invalid_data("missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| invalid_data("missing method"))?
        .to_owned();
    let path = parts
        .next()
        .ok_or_else(|| invalid_data("missing path"))?
        .to_owned();
    let mut headers = BTreeMap::new();
    let mut content_length = 0usize;
    for line in lines {
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| invalid_data("invalid request header"))?;
        let value = value.trim_start().to_owned();
        if name.eq_ignore_ascii_case("content-length") {
            content_length = value
                .parse()
                .map_err(|_| invalid_data("invalid content length"))?;
        }
        headers.insert(name.to_owned(), value);
    }
    let body_start = header_end + 4;
    let total = body_start + content_length;
    while bytes.len() < total {
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            return Err(invalid_data("unexpected EOF"));
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    let body = String::from_utf8_lossy(&bytes[body_start..total]).into_owned();
    Ok(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn write_response(stream: &mut TcpStream, response: HttpResponse) -> io::Result<()> {
    let HttpResponse {
        status,
        headers,
        body,
    } = response;
    let body = body.into_bytes();
    let mut head = format!("HTTP/1.1 {status} OK\r\n");
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    stream.write_all(head.as_bytes())?;
    stream.write_all(&body)?;
    stream.flush()
}

fn find_header_end(bytes: &[u8]) -> Option<usize> {
    bytes.windows(4).position(|window| window == b"\r\n\r\n")
}

fn invalid_data(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn rpc_request(token: &str, body: Value) -> HttpRequest {
    HttpRequest::new("POST", "/", body.to_string())
        .with_header("Authorization", format!("Bearer {token}"))
        .with_header("Content-Type", "application/json")
}

#[test]
fn loopback_transport_preserves_tokens_and_http_errors() {
    let server = TestServer::start(4);
    let adapter = server.adapter();
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });

    let first = HttpAdapter::handle(&adapter, rpc_request("pk_first", list.clone()));
    assert_eq!(first.status, 200);
    let second = HttpAdapter::handle(&adapter, rpc_request("sk_second", list));
    assert_eq!(second.status, 200);

    let unauthorized = HttpAdapter::handle(&adapter, HttpRequest::new("POST", "/", "{}"));
    assert_eq!(unauthorized.status, 401);
    assert_eq!(
        unauthorized.header("www-authenticate"),
        Some("Bearer realm=\"mcp.pollinations.ai\"")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&unauthorized.body).unwrap()["error"],
        "unauthorized"
    );

    let batch = HttpAdapter::handle(
        &adapter,
        rpc_request(
            "sk_test",
            json!([{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }]),
        ),
    );
    assert_eq!(batch.status, 400);
    assert_eq!(
        serde_json::from_str::<Value>(&batch.body).unwrap()["message"],
        "Batch requests are not supported."
    );
    assert_eq!(
        server.seen(),
        vec![
            "Bearer pk_first".to_owned(),
            "Bearer sk_second".to_owned(),
            "missing".to_owned(),
            "Bearer sk_test".to_owned(),
        ]
    );
}

#[test]
fn loopback_transport_enforces_body_limit_before_connecting() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let adapter = LoopbackHttpAdapter::new(address).unwrap();

    let response = HttpAdapter::handle(
        &adapter,
        HttpRequest::new("POST", "/", "x".repeat(MAX_BODY_BYTES + 1)),
    );
    assert_eq!(response.status, 413);
    assert_eq!(response.body, "Payload Too Large");
}

#[test]
fn loopback_transport_rejects_non_loopback_addresses() {
    assert!(LoopbackHttpAdapter::new("192.0.2.1:80".parse().unwrap()).is_err());
}

#[derive(Default)]
struct ScriptedState {
    connections: usize,
    requests: Vec<HttpRequest>,
}

/// Raw HTTP/1.1 server for chunked and keep-alive tests. Each script entry is
/// one accepted connection: the server reads one request and writes one raw
/// response per script item, then closes that connection.
struct ScriptedServer {
    address: SocketAddr,
    state: Arc<Mutex<ScriptedState>>,
    shutdown: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl ScriptedServer {
    fn start(scripts: Vec<Vec<String>>) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let state = Arc::new(Mutex::new(ScriptedState::default()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let server_state = Arc::clone(&state);
        let server_shutdown = Arc::clone(&shutdown);
        let handle = thread::spawn(move || {
            let mut scripts = scripts.into_iter();
            while !server_shutdown.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_read_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        server_state.lock().unwrap().connections += 1;
                        if let Some(script) = scripts.next() {
                            for response in script {
                                let request = read_request(&mut stream).unwrap();
                                server_state.lock().unwrap().requests.push(request);
                                stream.write_all(response.as_bytes()).unwrap();
                                stream.flush().unwrap();
                            }
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("loopback accept failed: {error}"),
                }
            }
        });
        Self {
            address,
            state,
            shutdown,
            handle: Some(handle),
        }
    }

    fn adapter(&self) -> LoopbackHttpAdapter {
        LoopbackHttpAdapter::new(self.address).unwrap()
    }

    fn connections(&self) -> usize {
        self.state.lock().unwrap().connections
    }

    fn requests(&self) -> Vec<HttpRequest> {
        self.state.lock().unwrap().requests.clone()
    }
}

impl Drop for ScriptedServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn list_request(token: &str, id: i64) -> HttpRequest {
    rpc_request(
        token,
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/list" }),
    )
}

fn ip_request(token: &str, id: i64, ip: &str) -> HttpRequest {
    list_request(token, id).with_header("cf-connecting-ip", ip)
}

fn raw_response(body: &str, connection: Option<&str>) -> String {
    let connection = connection
        .map(|value| format!("Connection: {value}\r\n"))
        .unwrap_or_default();
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{connection}Content-Length: {}\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn loopback_transport_decodes_chunked_bodies_and_preserves_headers() {
    let chunked = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/plain\r\n",
        "X-Test-Header: preserved-value\r\n",
        "Transfer-Encoding: chunked\r\n",
        "Connection: close\r\n",
        "\r\n",
        "5\r\nhello\r\n",
        "6\r\n world\r\n",
        "0\r\n",
        "\r\n",
    );
    let server = ScriptedServer::start(vec![vec![chunked.to_owned()]]);
    let adapter = server.adapter();

    let response = HttpAdapter::handle(&adapter, list_request("sk_chunked", 1));
    assert_eq!(response.status, 200);
    assert_eq!(response.body, "hello world");
    assert_eq!(response.header("content-type"), Some("text/plain"));
    assert_eq!(response.header("x-test-header"), Some("preserved-value"));
    assert_eq!(server.connections(), 1);
}

#[test]
fn loopback_transport_reuses_keep_alive_connection_for_multiple_requests() {
    let body1 = r#"{"result":"one"}"#;
    let body2 = r#"{"result":"two"}"#;
    // One connection serves both requests; only the second response closes it.
    let server = ScriptedServer::start(vec![vec![
        raw_response(body1, None),
        raw_response(body2, Some("close")),
    ]]);
    let adapter = server.adapter();

    let first = HttpAdapter::handle(&adapter, list_request("sk_keep_alive", 1));
    assert_eq!(first.status, 200);
    assert_eq!(first.body, body1);
    let second = HttpAdapter::handle(&adapter, list_request("sk_keep_alive", 2));
    assert_eq!(second.status, 200);
    assert_eq!(second.body, body2);

    assert_eq!(server.connections(), 1);
    assert_eq!(server.requests().len(), 2);
}

#[test]
fn loopback_transport_reconnects_after_server_connection_close() {
    let body1 = r#"{"result":"first"}"#;
    let body2 = r#"{"result":"second"}"#;
    // Two connections, one request each; both responses demand close.
    let server = ScriptedServer::start(vec![
        vec![raw_response(body1, Some("close"))],
        vec![raw_response(body2, Some("close"))],
    ]);
    let adapter = server.adapter();

    let first = HttpAdapter::handle(&adapter, list_request("sk_reconnect", 1));
    assert_eq!(first.status, 200);
    assert_eq!(first.body, body1);
    let second = HttpAdapter::handle(&adapter, list_request("sk_reconnect", 2));
    assert_eq!(second.status, 200);
    assert_eq!(second.body, body2);

    assert_eq!(server.connections(), 2);
    assert_eq!(server.requests().len(), 2);
}

#[test]
fn loopback_transport_honors_request_connection_close() {
    let body1 = r#"{"result":"first"}"#;
    let body2 = r#"{"result":"second"}"#;
    // The first response does not ask for close; the request header must drive it.
    let server = ScriptedServer::start(vec![
        vec![raw_response(body1, None)],
        vec![raw_response(body2, Some("close"))],
    ]);
    let adapter = server.adapter();

    let first = HttpAdapter::handle(
        &adapter,
        list_request("sk_client_close", 1).with_header("Connection", "close"),
    );
    assert_eq!(first.status, 200);
    assert_eq!(first.body, body1);
    let second = HttpAdapter::handle(&adapter, list_request("sk_client_close", 2));
    assert_eq!(second.status, 200);
    assert_eq!(second.body, body2);

    let requests = server.requests();
    assert_eq!(server.connections(), 2);
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].header("connection"), Some("close"));
}

#[test]
fn loopback_transport_rate_limit_allows_requests_and_isolates_ips() {
    let response = raw_response(r#"{"ok":true}"#, Some("close"));
    let server = ScriptedServer::start(vec![
        vec![response.clone()],
        vec![response.clone()],
        vec![response.clone()],
        vec![response],
    ]);
    let adapter =
        LoopbackHttpAdapter::with_ip_rate_limit(server.address, 2, Duration::from_secs(10))
            .unwrap();
    let start = Instant::now();

    let first = adapter.handle_at(ip_request("sk_a", 1, "192.0.2.10"), start);
    assert_eq!(first.status, 200);
    let second = adapter.handle_at(
        ip_request("sk_a", 2, "192.0.2.10"),
        start + Duration::from_secs(1),
    );
    assert_eq!(second.status, 200);
    let limited = adapter.handle_at(
        ip_request("sk_a", 3, "192.0.2.10"),
        start + Duration::from_secs(2),
    );
    assert_eq!(limited.status, 429);
    let other_ip = adapter.handle_at(
        ip_request("sk_b", 4, "192.0.2.11"),
        start + Duration::from_secs(2),
    );
    assert_eq!(other_ip.status, 200);
    let without_ip = adapter.handle_at(list_request("sk_none", 5), start);
    assert_eq!(without_ip.status, 200);

    assert_eq!(server.connections(), 4);
}

#[test]
fn loopback_transport_rate_limit_returns_worker_refusal() {
    let response = raw_response(r#"{"ok":true}"#, Some("close"));
    let server = ScriptedServer::start(vec![vec![response]]);
    let adapter =
        LoopbackHttpAdapter::with_ip_rate_limit(server.address, 1, Duration::from_secs(10))
            .unwrap();
    let start = Instant::now();

    let allowed = adapter.handle_at(ip_request("sk_a", 1, "192.0.2.10"), start);
    assert_eq!(allowed.status, 200);
    let refusal = adapter.handle_at(ip_request("sk_a", 2, "192.0.2.10"), start);
    assert_eq!(refusal.status, 429);
    assert_eq!(refusal.header("content-type"), Some("application/json"));
    assert_eq!(refusal.header("retry-after"), Some("10"));
    assert_eq!(
        serde_json::from_str::<Value>(&refusal.body).unwrap(),
        json!({
            "error": "rate_limited",
            "message": "Too many requests. Please slow down.",
        })
    );
    assert_eq!(server.connections(), 1);
}

#[test]
fn loopback_transport_rate_limit_window_expires() {
    let response = raw_response(r#"{"ok":true}"#, Some("close"));
    let server = ScriptedServer::start(vec![vec![response.clone()], vec![response]]);
    let adapter =
        LoopbackHttpAdapter::with_ip_rate_limit(server.address, 1, Duration::from_secs(10))
            .unwrap();
    let start = Instant::now();

    let first = adapter.handle_at(ip_request("sk_a", 1, "192.0.2.10"), start);
    assert_eq!(first.status, 200);
    let before_expiry = adapter.handle_at(
        ip_request("sk_a", 2, "192.0.2.10"),
        start + Duration::from_secs(9),
    );
    assert_eq!(before_expiry.status, 429);
    let after_expiry = adapter.handle_at(
        ip_request("sk_a", 3, "192.0.2.10"),
        start + Duration::from_secs(10),
    );
    assert_eq!(after_expiry.status, 200);

    assert_eq!(server.connections(), 2);
}
