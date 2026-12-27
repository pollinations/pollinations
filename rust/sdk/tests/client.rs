use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::TryStreamExt;
use pollinations_sdk::*;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    chunks: Vec<Vec<u8>>,
}

impl MockResponse {
    fn json(status: u16, value: Value) -> Self {
        Self::bytes(
            status,
            "application/json",
            serde_json::to_vec(&value).unwrap(),
        )
    }

    fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".to_string(), content_type.to_string())],
            chunks: vec![body],
        }
    }

    fn from_chunks(content_type: &str, chunks: Vec<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".to_string(), content_type.to_string())],
            chunks,
        }
    }

    fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }
}

struct MockServer {
    url: String,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    task: JoinHandle<()>,
}

impl MockServer {
    async fn start(responses: Vec<MockResponse>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let server_requests = Arc::clone(&requests);
        let task = tokio::spawn(async move {
            for response in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_request(&mut socket).await;
                server_requests.lock().unwrap().push(request);
                write_response(&mut socket, response).await;
            }
        });
        Self {
            url: format!("http://{address}"),
            requests,
            task,
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn read_request(socket: &mut TcpStream) -> CapturedRequest {
    let mut data = Vec::new();
    let mut buffer = [0_u8; 4096];
    let header_end = loop {
        if let Some(index) = find_bytes(&data, b"\r\n\r\n") {
            break index;
        }
        let count = socket.read(&mut buffer).await.unwrap();
        assert!(count > 0, "connection closed before request headers");
        data.extend_from_slice(&buffer[..count]);
    };
    let head = String::from_utf8(data[..header_end].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap().to_string();
    let path = request_parts.next().unwrap().to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let body_start = header_end + 4;
    let content_length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    while data.len() < body_start + content_length {
        let count = socket.read(&mut buffer).await.unwrap();
        assert!(count > 0, "connection closed before request body");
        data.extend_from_slice(&buffer[..count]);
    }
    CapturedRequest {
        method,
        path,
        headers,
        body: data[body_start..body_start + content_length].to_vec(),
    }
}

async fn write_response(socket: &mut TcpStream, response: MockResponse) {
    let length = response.chunks.iter().map(Vec::len).sum::<usize>();
    let reason = match response.status {
        200 => "OK",
        202 => "Accepted",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        _ => "Mock",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status, reason, length
    );
    for (name, value) in response.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    socket.write_all(head.as_bytes()).await.unwrap();
    for chunk in response.chunks {
        socket.write_all(&chunk).await.unwrap();
        socket.flush().await.unwrap();
        tokio::task::yield_now().await;
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn client_for(server: &MockServer) -> PollinationsClient {
    PollinationsClient::with_api_key("sk_test")
        .unwrap()
        .with_base_url(server.url.clone())
        .with_media_base_url(server.url.clone())
        .with_auth_base_url(server.url.clone())
}

fn message(role: &str, content: &str) -> Message {
    serde_json::from_value(json!({"role": role, "content": content})).unwrap()
}

fn chat_response() -> Value {
    json!({
        "id": "chatcmpl-test",
        "object": "chat.completion",
        "created": 1,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": "ok"},
            "finish_reason": "stop"
        }],
        "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    })
}

fn chat_chunk(content: Value, finish_reason: Value) -> Value {
    json!({
        "id": "chatcmpl-test",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "delta": {"content": content},
            "finish_reason": finish_reason
        }]
    })
}

#[tokio::test]
async fn text_maps_options_and_sends_bearer_auth() {
    let server = MockServer::start(vec![MockResponse::json(200, chat_response())]).await;
    let client = client_for(&server);
    let result = client
        .text(
            "hello",
            TextGenerateOptions {
                system_prompt: Some("be concise".to_string()),
                model: Some("openai".to_string()),
                max_tokens: Some(42),
                json: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result, "ok");

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(requests[0].headers["authorization"], "Bearer sk_test");
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(
        body["messages"],
        json!([
            {"role": "system", "content": "be concise"},
            {"role": "user", "content": "hello"}
        ])
    );
    assert_eq!(body["max_tokens"], 42);
    assert_eq!(body["stream"], false);
    assert_eq!(body["response_format"], json!({"type": "json_object"}));
    assert!(body.get("systemPrompt").is_none());
}

#[tokio::test]
async fn media_jobs_use_the_same_urls_and_validate_identifiers() {
    let id = "b".repeat(64);
    let stored_url = "https://media.example/stored.png";
    let server = MockServer::start(vec![
        MockResponse::bytes(200, "image/png", vec![1, 2])
            .with_header("Link", &format!("<{stored_url}>; rel=\"enclosure\"")),
        MockResponse::json(
            202,
            json!({"id": id, "status": "pending", "status_url": format!("/v1/jobs/{id}")}),
        ),
        MockResponse::json(
            200,
            json!({"id": id, "status": "succeeded", "created_at": 1}),
        ),
        MockResponse::bytes(200, "image/png", vec![3, 4]),
    ])
    .await;
    let client = client_for(&server);
    let image = client
        .image(
            "a cat",
            ImageGenerateOptions {
                seed: Some(0),
                reference_image: Some(StringOrStrings::Strings(vec![
                    "https://example.test/a.png".to_string(),
                    "https://example.test/b.png".to_string(),
                ])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(image.buffer, vec![1, 2]);
    assert_eq!(image.url, stored_url);

    let submission = client
        .image_async("a cat", Default::default())
        .await
        .unwrap();
    assert!(matches!(submission, MediaJobSubmission::Pending(_)));
    assert_eq!(
        client.job(&id).await.unwrap().status,
        MediaJobStatusValue::Succeeded
    );
    assert_eq!(client.job_result(&id).await.unwrap().buffer, vec![3, 4]);
    assert!(client.job("../other-account").await.is_err());

    let requests = server.requests();
    assert_eq!(requests.len(), 4);
    let image_url = url::Url::parse(&format!("http://localhost{}", requests[0].path)).unwrap();
    assert_eq!(image_url.path(), "/image/a%20cat");
    assert_eq!(
        image_url
            .query_pairs()
            .find(|(key, _)| key == "image")
            .unwrap()
            .1,
        "https://example.test/a.png|https://example.test/b.png"
    );
    assert_eq!(requests[1].headers["prefer"], "respond-async");
    assert_eq!(requests[2].path, format!("/v1/jobs/{id}"));
    assert_eq!(requests[3].path, format!("/v1/jobs/{id}/result"));
}

#[tokio::test]
async fn models_account_and_multipart_upload_are_covered() {
    let server = MockServer::start(vec![
        MockResponse::json(200, json!([{"name": "flux", "paid_only": false}])),
        MockResponse::json(200, json!({"balance": 1.25})),
        MockResponse::json(
            200,
            json!({
                "id": "media-id",
                "url": "https://media.example/media-id",
                "contentType": "image/png",
                "size": 3,
                "tags": ["cats", "gallery"]
            }),
        ),
    ])
    .await;
    let client = client_for(&server);
    let models = client.models(Some(ModelKind::Image)).await.unwrap();
    assert_eq!(models[0].name, "flux");
    assert_eq!(client.account_balance().await.unwrap().balance, 1.25);
    let uploaded = client
        .upload(
            vec![1, 2, 3],
            UploadOptions {
                name: Some("cat.png".to_string()),
                content_type: Some("image/png".to_string()),
                tags: Some(vec!["cats".to_string(), "gallery".to_string()]),
            },
        )
        .await
        .unwrap();
    assert_eq!(uploaded.id, "media-id");

    let requests = server.requests();
    assert_eq!(requests[0].path, "/image/models");
    assert_eq!(requests[1].path, "/account/balance");
    assert_eq!(requests[2].path, "/upload");
    let multipart = String::from_utf8_lossy(&requests[2].body);
    assert!(multipart.contains("filename=\"cat.png\""));
    assert!(multipart.contains("Content-Type: image/png"));
    assert!(multipart.contains("cats,gallery"));
}

#[tokio::test]
async fn chat_stream_decodes_sse_and_routing_metadata() {
    let first = chat_chunk(json!("hello"), Value::Null);
    let terminal = chat_chunk(Value::Null, json!("stop"));
    let body = format!(
        "data: {}\r\n\r\ndata: {}\r\n\r\ndata: [DONE]\r\n\r\n",
        first, terminal
    )
    .into_bytes();
    let split = body.len() / 2;
    let server = MockServer::start(vec![MockResponse::from_chunks(
        "text/event-stream",
        vec![body[..split].to_vec(), body[split..].to_vec()],
    )])
    .await;
    let client = client_for(&server);
    let options = ChatOptions {
        routing: Some(BTreeMap::from([(
            ChatRoutingCapability::Text,
            "router/model".to_string(),
        )])),
        ..Default::default()
    };
    let chunks = client
        .chat_stream(vec![message("user", "hi")], options)
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(chunks.len(), 2);

    let requests = server.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["stream"], true);
    assert_eq!(body["metadata"], json!({"model": "router/model"}));
}

#[tokio::test]
async fn responses_stream_yields_native_events() {
    let result = json!({
        "id": "resp_1",
        "object": "response",
        "model": "test",
        "status": "completed",
        "output": [],
        "usage": {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
    });
    let events = vec![
        json!({"type": "response.created", "response": result}),
        json!({
            "type": "response.output_text.delta",
            "item_id": "msg_1",
            "output_index": 0,
            "delta": "Hi"
        }),
        json!({"type": "response.completed", "response": result}),
    ];
    let body = format!(
        "{}data: [DONE]\n\n",
        events
            .iter()
            .map(|event| format!("data: {event}\n\n"))
            .collect::<String>()
    )
    .into_bytes();
    let server = MockServer::start(vec![MockResponse::from_chunks(
        "text/event-stream",
        vec![body],
    )])
    .await;
    let client = client_for(&server);
    let options: ResponsesOptions = serde_json::from_value(json!({"input": "hello"})).unwrap();
    let received = client
        .responses_stream(options)
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(received.len(), 3);
    let requests = server.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["input"], "hello");
    assert_eq!(body["stream"], true);
}

#[tokio::test]
async fn http_errors_preserve_code_request_id_and_retry_after() {
    let server = MockServer::start(vec![MockResponse::json(
        429,
        json!({"error": {"message": "slow down", "code": "RATE_LIMITED", "requestId": "req-body"}}),
    )
    .with_header("Retry-After", "120")
    .with_header("X-Request-Id", "req-header")])
    .await;
    let error = client_for(&server).account_balance().await.unwrap_err();
    assert_eq!(error.status, 429);
    assert_eq!(error.code, "RATE_LIMITED");
    assert_eq!(error.message, "slow down");
    assert_eq!(error.request_id.as_deref(), Some("req-body"));
    assert_eq!(error.retry_after, Some(120.0));
}

#[tokio::test]
async fn http_errors_accept_http_date_retry_after() {
    let retry_at =
        httpdate::fmt_http_date(std::time::SystemTime::now() + Duration::from_secs(3600));
    let server = MockServer::start(vec![MockResponse::json(
        429,
        json!({"error": {"message": "slow down", "code": "RATE_LIMITED"}}),
    )
    .with_header("Retry-After", &retry_at)])
    .await;

    let error = client_for(&server).account_balance().await.unwrap_err();
    let retry_after = error.retry_after.expect("HTTP-date Retry-After");
    assert!(retry_after > 0.0);
}

#[tokio::test]
async fn json_account_methods_reject_csv_mode() {
    let server = MockServer::start(Vec::new()).await;
    let client = client_for(&server);

    let error = client
        .account_usage(UsageOptions {
            format: Some(UsageFormat::Csv),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");

    let error = client
        .account_key_usage(UsageOptions {
            format: Some(UsageFormat::Csv),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");

    let error = client
        .account_usage_daily(DailyUsageOptions {
            format: Some(UsageFormat::Csv),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");

    let error = client
        .account_earnings(EarningsOptions {
            format: Some(UsageFormat::Csv),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn oauth_device_flow_and_authorization_url_are_native() {
    let options = AuthorizeOptions {
        redirect_url: "https://app.test/callback?a=1".to_string(),
        app_key: Some("pk_app".to_string()),
        state: Some("state value".to_string()),
        auth_base_url: Some("https://auth.test/".to_string()),
        models: Some(vec!["text".to_string(), "image".to_string()]),
        budget: Some(1.5),
        expiry: Some(30),
        permissions: Some(vec![AccountPermission::Profile, AccountPermission::Usage]),
    };
    let authorization_url = authorize_url(&options);
    let parsed = url::Url::parse(&authorization_url).unwrap();
    assert_eq!(parsed.path(), "/authorize");
    let query: BTreeMap<String, String> = parsed.query_pairs().into_owned().collect();
    assert_eq!(query["redirect_uri"], "https://app.test/callback?a=1");
    assert_eq!(query["client_id"], "pk_app");
    assert_eq!(query["models"], "text,image");
    assert_eq!(query["scope"], "profile usage");
    assert_eq!(query["budget"], "1.5");

    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "device_code": "dev",
                "user_code": "ABCD",
                "verification_uri_complete": "https://auth.test/device",
                "expires_in": 60,
                "interval": 5
            }),
        ),
        MockResponse::json(400, json!({"error": "authorization_pending"})),
        MockResponse::json(200, json!({"access_token": "sk_device"})),
    ])
    .await;
    let authorization =
        authorize_device_with_base_url(AuthorizeDeviceOptions::default(), server.url.clone())
            .await
            .unwrap();
    assert_eq!(authorization.user_code, "ABCD");
    assert_eq!(authorization.verification_uri, "https://auth.test/device");
    assert_eq!(
        authorization.poll_once().await.unwrap(),
        DevicePoll::Pending
    );
    assert_eq!(
        authorization.poll_once().await.unwrap(),
        DevicePoll::Authorized("sk_device".to_string())
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].path, "/api/device/code");
    assert_eq!(requests[1].path, "/api/oauth/token");
    assert_eq!(requests[2].path, "/api/oauth/token");
    for request in &requests {
        assert!(!request.headers.contains_key("authorization"));
    }
    let start_body = String::from_utf8_lossy(&requests[0].body);
    assert!(start_body.contains("client_id=pk_NgBAArhUeGvSRFba"));
    assert!(start_body.contains("scope=generate+keys+usage"));
    let token_body = String::from_utf8_lossy(&requests[1].body);
    assert!(token_body.contains("device_code=dev"));
    assert!(token_body.contains("client_id=pk_NgBAArhUeGvSRFba"));
}

#[tokio::test]
async fn model_catalog_separates_public_and_allowed_requests() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!([{"name": "public-model", "category": "text", "paid_only": false}]),
        ),
        MockResponse::json(
            200,
            json!([
                {"id": "provider/allowed", "name": "allowed", "paid_only": false},
                {"name": "allowed-by-name", "paid_only": false}
            ]),
        ),
    ])
    .await;
    let catalog = fetch_model_catalog(FetchModelCatalogOptions {
        api_key: Some("sk_test".to_string()),
        base_url: Some(server.url.clone()),
    })
    .await
    .unwrap();
    assert_eq!(catalog.models.len(), 1);
    assert!(catalog.allowed_model_ids.contains("provider/allowed"));
    assert!(catalog.allowed_model_ids.contains("allowed-by-name"));

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/models");
    assert_eq!(requests[1].path, "/models");
    assert!(!requests[0].headers.contains_key("authorization"));
    assert_eq!(requests[1].headers["authorization"], "Bearer sk_test");
}

#[tokio::test]
async fn image_edit_supports_json_and_multipart_sources() {
    let server = MockServer::start(vec![
        MockResponse::json(200, json!({"data": [{"b64_json": "AAAA"}]})),
        MockResponse::json(200, json!({"data": [{"b64_json": "AAAA"}]})),
    ])
    .await;
    let client = client_for(&server);
    let json_result = client
        .image_edit(
            "make it blue",
            ImageEditRequest {
                model: Some("edit-model".to_string()),
                image: Some(ImageEditSourceList::Many(vec![
                    ImageEditReference::Url("https://in.test/a.png".to_string()),
                    ImageEditReference::Url("https://in.test/b.png".to_string()),
                ])),
            },
        )
        .await
        .unwrap();
    assert_eq!(json_result.buffer, vec![0, 0, 0]);
    client
        .image_edit(
            "combine these",
            ImageEditRequest {
                model: Some("edit-model".to_string()),
                image: Some(ImageEditSourceList::Many(vec![
                    ImageEditReference::Url("https://in.test/a.png".to_string()),
                    ImageEditReference::File(MediaFile::new(
                        b"local image".to_vec(),
                        "photo.png",
                        "image/png",
                    )),
                ])),
            },
        )
        .await
        .unwrap();

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/v1/images/edits");
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["prompt"], "make it blue");
    assert_eq!(body["model"], "edit-model");
    assert_eq!(
        body["image"],
        json!([
            {"image_url": "https://in.test/a.png"},
            {"image_url": "https://in.test/b.png"}
        ])
    );
    let multipart = String::from_utf8_lossy(&requests[1].body);
    assert!(multipart.contains("filename=\"photo.png\""));
    assert!(multipart.contains("Content-Type: image/png"));
    assert!(multipart.contains("https://in.test/a.png"));
    assert!(multipart.contains("local image"));
}

#[tokio::test]
async fn transcription_supports_text_verbose_and_diarized_results() {
    let server = MockServer::start(vec![
        MockResponse::bytes(200, "text/plain", b"hello".to_vec()),
        MockResponse::json(
            200,
            json!({"text": "Hello.", "task": "transcribe", "language": "en", "duration": 1.0}),
        ),
        MockResponse::json(
            200,
            json!({
                "text": "Hello.",
                "task": "transcribe",
                "duration": 1.0,
                "usage": {"type": "duration", "seconds": 1.0},
                "segments": [{
                    "type": "transcript.text.segment",
                    "id": "seg_001",
                    "speaker": "A",
                    "text": "Hello.",
                    "start": 0.0,
                    "end": 1.0
                }]
            }),
        ),
    ])
    .await;
    let client = client_for(&server);
    let text = client
        .transcribe(
            MediaFile::unnamed(b"webm".to_vec(), "audio/webm;codecs=opus"),
            TranscribeOptions {
                response_format: Some(TranscriptionResponseFormat::Text),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(text.text(), "hello");
    let verbose = client
        .transcribe(
            MediaFile::new(b"wav".to_vec(), "clip.wav", "audio/wav"),
            TranscribeOptions {
                response_format: Some(TranscriptionResponseFormat::VerboseJson),
                speakers_expected: Some(2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(matches!(verbose, TranscriptionResult::Verbose(_)));
    let diarized = client
        .transcribe(
            MediaFile::new(b"wav".to_vec(), "clip.wav", "audio/wav"),
            TranscribeOptions {
                response_format: Some(TranscriptionResponseFormat::DiarizedJson),
                language: Some("en".to_string()),
                temperature: Some(0.5),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(diarized.text(), "Hello.");

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    let first = String::from_utf8_lossy(&requests[0].body);
    assert!(first.contains("filename=\"audio.webm\""));
    assert!(first.contains("name=\"response_format\""));
    let second = String::from_utf8_lossy(&requests[1].body);
    assert!(second.contains("filename=\"clip.wav\""));
    assert!(second.contains("name=\"speakers_expected\""));
    let third = String::from_utf8_lossy(&requests[2].body);
    assert!(third.contains("name=\"language\""));
    assert!(third.contains("name=\"temperature\""));
}

#[tokio::test]
async fn audio_transform_and_stem_separation_use_multipart() {
    let server = MockServer::start(vec![
        MockResponse::bytes(200, "audio/wav", vec![1]),
        MockResponse::bytes(200, "audio/wav", vec![2]),
        MockResponse::bytes(200, "application/zip", vec![3, 4]),
    ])
    .await;
    let client = client_for(&server);
    let changed = client
        .audio_transform(
            MediaFile::new(b"audio".to_vec(), "sample.wav", "audio/wav"),
            AudioTransformOptions {
                operation: AudioTransformOperation::VoiceChanger,
                model: Some("catalog-model".to_string()),
                voice: Some("alloy".to_string()),
                response_format: Some(AudioSpeechResponseFormat::Wav),
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.buffer, vec![1]);
    client
        .audio_transform(
            MediaFile::new(b"audio".to_vec(), "sample.wav", "audio/wav"),
            AudioTransformOptions {
                operation: AudioTransformOperation::VoiceIsolator,
                model: Some("catalog-model".to_string()),
                voice: Some("ignored".to_string()),
                response_format: Some(AudioSpeechResponseFormat::Wav),
            },
        )
        .await
        .unwrap();
    let stems = client
        .separate_stems(
            MediaFile::new(b"music".to_vec(), "music.wav", "audio/wav"),
            StemSeparationOptions {
                model: Some("catalog-model".to_string()),
                stem_variation_id: Some(StemVariationId::TwoStemsV1),
            },
        )
        .await
        .unwrap();
    assert_eq!(stems.buffer, vec![3, 4]);
    assert_eq!(stems.content_type, "application/zip");

    let requests = server.requests();
    assert_eq!(requests[0].path, "/v1/audio/voice-changer");
    assert_eq!(requests[1].path, "/v1/audio/voice-isolator");
    assert_eq!(requests[2].path, "/alpha/audio/stem-separation");
    let changer = String::from_utf8_lossy(&requests[0].body);
    assert!(changer.contains("name=\"voice\""));
    assert!(changer.contains("name=\"response_format\""));
    let isolator = String::from_utf8_lossy(&requests[1].body);
    assert!(!isolator.contains("name=\"voice\""));
    assert!(!isolator.contains("name=\"response_format\""));
    let stem_body = String::from_utf8_lossy(&requests[2].body);
    assert!(stem_body.contains("filename=\"music.wav\""));
    assert!(stem_body.contains("two_stems_v1"));
}

#[tokio::test]
async fn timestamped_speech_derives_words_and_rejects_bad_alignment() {
    let alignment = json!({
        "characters": ["H", "i", "\t", " ", "🌻", "!"],
        "character_start_times_seconds": [0.0, 0.1, 0.2, 0.3, 0.4, 0.5],
        "character_end_times_seconds": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]
    });
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "audio_base64": "QUJD",
                "alignment": null,
                "normalized_alignment": alignment
            }),
        ),
        MockResponse::json(
            200,
            json!({
                "audio_base64": "QUJD",
                "normalized_alignment": {
                    "characters": ["a"],
                    "character_start_times_seconds": [],
                    "character_end_times_seconds": [0.0]
                }
            }),
        ),
    ])
    .await;
    let client = client_for(&server);
    let result = client
        .audio_speech_with_timestamps(
            "hi 🌻!",
            AudioSpeechWithTimestampsOptions {
                model: Some("elevenlabs/eleven-v3".to_string()),
                voice: Some("nova".to_string()),
                response_format: Some(AudioSpeechResponseFormat::Pcm),
                seed: Some(0),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        result.words,
        vec![
            SpeechWordTiming {
                word: "Hi".to_string(),
                start: 0.0,
                end: 0.2,
            },
            SpeechWordTiming {
                word: "🌻!".to_string(),
                start: 0.4,
                end: 0.6,
            },
        ]
    );
    let error = client
        .audio_speech_with_timestamps("hi", Default::default())
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_RESPONSE");

    let requests = server.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["input"], "hi 🌻!");
    assert_eq!(body["response_format"], "pcm");
    assert_eq!(body["seed"], 0);
}

#[tokio::test(start_paused = true)]
async fn device_poll_waits_for_server_interval() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "device_code": "dev",
                "user_code": "ABCD",
                "verification_uri_complete": "https://auth.test/device",
                "expires_in": 60,
                "interval": 5
            }),
        ),
        MockResponse::json(200, json!({"access_token": "sk_device"})),
    ])
    .await;
    let authorization =
        authorize_device_with_base_url(AuthorizeDeviceOptions::default(), server.url.clone())
            .await
            .unwrap();
    let polling = tokio::spawn({
        let authorization = authorization.clone();
        async move { authorization.poll().await }
    });
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(5)).await;
    assert_eq!(polling.await.unwrap().unwrap(), "sk_device");
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn global_helpers_and_response_extras_use_default_client() {
    struct ResetOnDrop;
    impl Drop for ResetOnDrop {
        fn drop(&mut self) {
            reset_client();
        }
    }
    let _reset = ResetOnDrop;
    let raw_response = json!({
        "id": "chatcmpl-test",
        "object": "chat.completion",
        "created": 1,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": "ok"},
            "finish_reason": "stop"
        }],
        "usage": {
            "prompt_tokens": 2,
            "completion_tokens": 3,
            "total_tokens": 5,
            "prompt_tokens_details": {"cached_tokens": 1},
            "completion_tokens_details": {"reasoning_tokens": 2}
        }
    });
    let server = MockServer::start(vec![
        MockResponse::json(200, chat_response()),
        MockResponse::json(200, raw_response),
        MockResponse::bytes(200, "image/png", vec![1, 2, 3]),
        MockResponse::json(200, json!({"balance": 1.25})),
        MockResponse::bytes(
            200,
            "text/csv",
            b"timestamp,model\n2026-01-01,test\n".to_vec(),
        ),
    ])
    .await;
    configure(PollinationsConfig {
        api_key: Some("sk_test".to_string()),
        base_url: Some(server.url.clone()),
        ..Default::default()
    })
    .unwrap();

    assert_eq!(
        generate_text("hello", Default::default()).await.unwrap(),
        "ok"
    );
    let raw = generate_text_raw(
        "hello",
        TextGenerateOptions {
            system_prompt: Some("be concise".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(raw.text, "ok");
    assert_eq!(raw.tokens.input, 2);
    assert_eq!(raw.tokens.output, 3);
    assert_eq!(raw.tokens.total, 5);
    assert_eq!(raw.tokens.cached, Some(1));
    assert_eq!(raw.tokens.reasoning, Some(2));
    assert_eq!(raw.actual_model, "test-model");
    assert_eq!(raw.request_id, "chatcmpl-test");

    let image = generate_image("cat", Default::default()).await.unwrap();
    assert_eq!(image.to_base64(), "AQID");
    assert_eq!(image.to_data_url(), "data:image/png;base64,AQID");
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("temp/global-helper-image.bin");
    tokio::fs::create_dir_all(path.parent().unwrap())
        .await
        .unwrap();
    image.save_to_file(&path).await.unwrap();
    assert_eq!(tokio::fs::read(&path).await.unwrap(), vec![1, 2, 3]);
    tokio::fs::remove_file(&path).await.unwrap();

    assert_eq!(get_balance().await.unwrap().balance, 1.25);
    assert_eq!(
        get_usage_csv(Default::default()).await.unwrap(),
        "timestamp,model\n2026-01-01,test\n"
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 5);
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(requests[1].path, "/v1/chat/completions");
    assert_eq!(requests[2].path, "/image/cat");
    assert_eq!(requests[3].path, "/account/balance");
    assert_eq!(requests[4].path, "/account/usage?format=csv");

    reset_client();
    let error = get_balance().await.unwrap_err();
    assert_eq!(error.code, "API_KEY");
}

#[test]
fn public_text_request_and_outage_classification_are_covered() {
    let (messages, options) = build_text_request(
        "hello",
        &TextGenerateOptions {
            system_prompt: Some("be concise".to_string()),
            max_tokens: Some(42),
            json: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].role, MessageRole::System);
    assert_eq!(messages[1].role, MessageRole::User);
    assert_eq!(options.max_tokens, Some(42));
    assert!(matches!(
        options.response_format,
        Some(ResponseFormat::JsonObject(_))
    ));
    let error = build_text_request("", &TextGenerateOptions::default()).unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");

    let error_with_status = |status| PollinationsError {
        message: "failure".to_string(),
        code: "ERROR".to_string(),
        status,
        details: None,
        request_id: None,
        retry_after: None,
    };
    assert!(is_outage_error(&error_with_status(0)));
    assert!(is_outage_error(&error_with_status(503)));
    assert!(!is_outage_error(&error_with_status(401)));
    assert!(!is_outage_error(&error_with_status(403)));
}

#[test]
fn binary_response_extras_preserve_metadata_and_encoding() {
    let audio = wrap_audio_response(AudioBinaryResponse {
        buffer: vec![0, 1],
        content_type: "audio/mpeg".to_string(),
    });
    assert_eq!(audio.to_base64(), "AAE=");
    assert_eq!(audio.to_data_url(), "data:audio/mpeg;base64,AAE=");
    let video = wrap_video_response(VideoResponse {
        buffer: vec![1],
        content_type: "video/mp4".to_string(),
        url: Some("https://media.example/video.mp4".to_string()),
    });
    assert_eq!(
        video.url.as_deref(),
        Some("https://media.example/video.mp4")
    );
    assert_eq!(video.to_base64(), "AQ==");
}
