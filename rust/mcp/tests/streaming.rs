use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use pollinations_mcp::{
    CancellationToken, GatewayAdapter, GatewayRequest, HttpRequest, InMemoryRateLimiter,
    LoopbackGatewayAdapter, LoopbackHttpAdapter, LoopbackNetworkAdapter, RateLimitAdapter,
    RateLimitDecision, SseDecoder, SseEvent, ToolError,
};

#[test]
fn sse_decoder_handles_split_chunks_and_cancellation() {
    let mut decoder = SseDecoder::new();
    let input = b": comment\r\ndata: one\r\ndata: two\r\n\r\ndata: three\n\n";
    let mut events = Vec::new();
    for byte in input {
        events.extend(decoder.push(&[*byte]).unwrap());
    }
    assert_eq!(
        events,
        vec![SseEvent::new("one\ntwo"), SseEvent::new("three")]
    );

    let token = CancellationToken::new();
    let mut response = pollinations_mcp::SseResponse::from_results(
        200,
        Default::default(),
        vec![Ok(SseEvent::new("later"))].into_iter(),
        token.clone(),
    );
    token.cancel();
    assert!(response.next().is_none());
}

#[test]
fn sse_metadata_and_multiline_encoding_follow_the_spec() {
    let mut decoder = SseDecoder::new();
    let events = decoder
        .push(b"id: 7\nretry: 100\ndata: one\n\ndata: two\n\n")
        .unwrap();
    assert_eq!(events[0].id.as_deref(), Some("7"));
    assert_eq!(events[1].id.as_deref(), Some("7"));
    assert_eq!(events[0].retry, Some(100));
    assert_eq!(events[1].retry, Some(100));
    assert_eq!(
        SseEvent::new("one\r\ntwo\rthree").encode(),
        "data: one\ndata: two\ndata: three\n\n"
    );
}

#[test]
fn in_memory_rate_limit_is_shared_and_reports_retry_after() {
    let limiter = InMemoryRateLimiter::new();
    let clone = limiter.clone();
    let now = Instant::now();
    let window = Duration::from_secs(10);
    assert!(clone.check_at("client", 2, window, now).unwrap().allowed);
    assert!(limiter.check_at("client", 2, window, now).unwrap().allowed);
    let denied = limiter.check_at("client", 2, window, now).unwrap();
    assert!(!denied.allowed);
    assert_eq!(denied.retry_after, 10);
    assert!(limiter.check_at("other", 2, window, now).unwrap().allowed);
    assert!(
        limiter
            .check_at("client", 2, window, now + window)
            .unwrap()
            .allowed
    );
}

struct Deny;

impl RateLimitAdapter for Deny {
    fn check(
        &self,
        _key: &str,
        _limit: u32,
        _window: Duration,
    ) -> Result<RateLimitDecision, ToolError> {
        Ok(RateLimitDecision::denied(7))
    }
}

#[test]
fn loopback_rate_limit_adapter_uses_distributed_decision() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let adapter = LoopbackHttpAdapter::with_rate_limit_adapter(
        address,
        std::sync::Arc::new(Deny),
        1,
        Duration::from_secs(10),
    )
    .unwrap();
    let response = adapter
        .handle(HttpRequest::new("POST", "/", "{}").with_header("CF-Connecting-IP", "203.0.113.7"));
    assert_eq!(response.status, 429);
    assert_eq!(response.header("retry-after"), Some("7"));
}

#[test]
fn loopback_stream_is_incremental_and_cancellable() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (release_tx, release_rx) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        read_request_head(&mut stream).unwrap();
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        write_chunk(&mut stream, b"data: first\n\n").unwrap();
        stream.flush().unwrap();
        let _ = release_rx.recv_timeout(Duration::from_secs(2));
        let _ = write_chunk(&mut stream, b"data: second\n\n");
        let _ = stream.write_all(b"0\r\n\r\n");
    });

    let adapter = LoopbackHttpAdapter::new(address).unwrap();
    let token = CancellationToken::new();
    let mut response = adapter
        .handle_streaming_with_cancellation(
            HttpRequest::new("POST", "/", "{}").with_header("Authorization", "Bearer sk_test"),
            token.clone(),
        )
        .unwrap();
    assert_eq!(
        response.next().unwrap().unwrap().data,
        "first",
        "the first event must arrive before the server is released"
    );
    token.cancel();
    assert!(response.next().is_none());
    drop(response);
    release_tx.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn cancellation_interrupts_a_waiting_loopback_read() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (release_tx, release_rx) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_request_head(&mut stream).unwrap();
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        stream.flush().unwrap();
        let _ = release_rx.recv_timeout(Duration::from_secs(2));
    });
    let adapter = LoopbackHttpAdapter::new(address).unwrap();
    let token = CancellationToken::new();
    let mut response = adapter
        .handle_streaming_with_cancellation(HttpRequest::new("POST", "/", "{}"), token.clone())
        .unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    let reader = thread::spawn(move || {
        let cancelled = response.next().is_none();
        done_tx.send(cancelled).unwrap();
    });
    thread::sleep(Duration::from_millis(50));
    token.cancel();
    assert!(done_rx.recv_timeout(Duration::from_secs(1)).unwrap());
    reader.join().unwrap();
    release_tx.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn loopback_gateway_preserves_binary_and_rejects_external_hosts() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_request_head(&mut stream).unwrap();
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\nConnection: close\r\n\r\n\x00\x01\x02\xff",
            )
            .unwrap();
    });
    let adapter = LoopbackGatewayAdapter::new(address).unwrap();
    let response = adapter
        .send(GatewayRequest::new(format!("http://{address}/binary"), "POST").with_body([0, 1]))
        .unwrap();
    assert_eq!(response.body, vec![0, 1, 2, 255]);
    server.join().unwrap();

    let error = adapter
        .send(GatewayRequest::new("http://example.com/", "GET"))
        .unwrap_err();
    assert!(error.message().contains("loopback"));
}

#[test]
fn loopback_gateway_streaming_override_is_live() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (release_tx, release_rx) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_request_head(&mut stream).unwrap();
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        write_chunk(&mut stream, b"data: gateway-first\n\n").unwrap();
        stream.flush().unwrap();
        let _ = release_rx.recv_timeout(Duration::from_secs(2));
        let _ = write_chunk(&mut stream, b"data: gateway-second\n\n");
        let _ = stream.write_all(b"0\r\n\r\n");
    });
    let adapter = LoopbackGatewayAdapter::new(address).unwrap();
    let token = CancellationToken::new();
    let mut response = GatewayAdapter::send_streaming(
        &adapter,
        GatewayRequest::new(format!("http://{address}/v1/chat/completions"), "POST")
            .with_body("{}"),
        token.clone(),
    )
    .unwrap();
    assert_eq!(response.next().unwrap().unwrap().data, "gateway-first");
    token.cancel();
    assert!(response.next().is_none());
    drop(response);
    release_tx.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn loopback_network_adapter_sends_http_requests() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_request_head(&mut stream).unwrap();
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .unwrap();
    });
    let adapter = LoopbackNetworkAdapter::new(address).unwrap();
    let response = adapter
        .send(HttpRequest::new("GET", "/health", ""))
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.body, "ok");
    server.join().unwrap();
}

fn read_request_head(stream: &mut TcpStream) -> std::io::Result<()> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 1024];
    let mut required = None;
    loop {
        if required.is_none() {
            if let Some(header_end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&bytes[..header_end]);
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        if name.eq_ignore_ascii_case("content-length") {
                            value.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                required = Some(header_end + 4 + content_length);
            }
        }
        if required.is_some_and(|required| bytes.len() >= required) {
            return Ok(());
        }
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "missing request",
            ));
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
}

fn write_chunk(stream: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
    write!(stream, "{:X}\r\n", data.len())?;
    stream.write_all(data)?;
    stream.write_all(b"\r\n")
}
