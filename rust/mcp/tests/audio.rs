use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use pollinations_mcp::{
    GatewayAdapter, GatewayRequest, GatewayResponse, IsolateSpeechHandler, RequestContext,
    ToolError, ToolHandler, TranscribeAudioHandler,
};
use serde_json::json;

#[derive(Default)]
struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
}

impl GatewayAdapter for MockGateway {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.requests.lock().unwrap().push(request);
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("mock response missing"))
    }
}

#[test]
fn audio_sources_are_loopback_only_and_multipart_is_preserved() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let source_address = listener.local_addr().unwrap();
    let source = thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            read_head(&mut stream);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\n\x00\x01\x02\xff",
                )
                .unwrap();
        }
    });
    let mut media = GatewayResponse::new(200, "");
    media
        .headers
        .insert("Content-Type".to_owned(), "audio/mpeg".to_owned());
    media.headers.insert(
        "Link".to_owned(),
        "<https://media.example/isolated>; rel=\"enclosure\"".to_owned(),
    );
    let gateway = Arc::new(MockGateway {
        requests: Mutex::new(Vec::new()),
        responses: Mutex::new(VecDeque::from(vec![
            GatewayResponse::json(200, json!({})),
            GatewayResponse::json(200, json!({ "text": "hello", "usage": { "tokens": 1 } })),
            GatewayResponse::json(200, json!({})),
            media,
        ])),
    });
    let context = RequestContext::from_token("sk_test");
    let source_url = format!("http://{source_address}/speech.mp3");
    let transcription = TranscribeAudioHandler::new(gateway.clone(), "http://loopback");
    let result = transcription
        .handle(&json!({ "source": source_url.clone() }), &context)
        .unwrap();
    assert_eq!(result.content[0].text(), "hello");

    let isolate = IsolateSpeechHandler::new(gateway.clone(), "http://loopback");
    let result = isolate
        .handle(&json!({ "source": source_url.clone() }), &context)
        .unwrap();
    assert!(matches!(
        &result.content[0],
        pollinations_mcp::ContentBlock::ResourceLink { uri, .. }
            if uri == "https://media.example/isolated"
    ));
    source.join().unwrap();

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert!(requests[0].url.ends_with("/account/key"));
    assert!(requests[2].url.ends_with("/account/key"));
    let transcription_body = requests[1].body.as_ref().unwrap();
    assert!(transcription_body
        .windows(4)
        .any(|window| window == b"\x00\x01\x02\xff"));
    assert!(String::from_utf8_lossy(transcription_body).contains("filename=\"speech.mp3\""));
    assert!(requests[1]
        .header("content-type")
        .unwrap()
        .starts_with("multipart/form-data; boundary="));
}

#[test]
fn audio_rejects_external_sources_before_gateway_access() {
    let gateway = Arc::new(MockGateway::default());
    let handler = TranscribeAudioHandler::new(gateway.clone(), "http://loopback");
    let error = handler
        .handle(
            &json!({ "source": "https://example.com/audio.mp3" }),
            &RequestContext::from_token("sk_test"),
        )
        .unwrap_err();
    assert!(error.message().contains("loopback"));
    assert!(gateway.requests.lock().unwrap().is_empty());
}

fn read_head(stream: &mut std::net::TcpStream) {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let count = stream.read(&mut buffer).unwrap();
        assert!(count > 0);
        bytes.extend_from_slice(&buffer[..count]);
        if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
            return;
        }
    }
}

trait ContentExt {
    fn text(&self) -> &str;
}

impl ContentExt for pollinations_mcp::ContentBlock {
    fn text(&self) -> &str {
        match self {
            Self::Text { text } => text,
            _ => panic!("expected text block"),
        }
    }
}
