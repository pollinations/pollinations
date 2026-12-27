use std::{
    collections::BTreeMap,
    io::{Cursor, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

struct MockResponse {
    status: u16,
    content_type: String,
    body: Vec<u8>,
}

impl MockResponse {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json".to_string(),
            body: serde_json::to_vec(&value).unwrap(),
        }
    }

    fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            content_type: content_type.to_string(),
            body,
        }
    }
}

struct MockServer {
    url: String,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
}

impl MockServer {
    fn start(responses: Vec<MockResponse>) -> Self {
        Self::start_with(|_| responses)
    }

    fn start_with(build: impl FnOnce(&str) -> Vec<MockResponse>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("http://{address}");
        let responses = build(&url);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let server_requests = Arc::clone(&requests);
        let _task = thread::spawn(move || {
            for response in responses {
                let (mut socket, _) = listener.accept().unwrap();
                let request = read_request(&mut socket);
                server_requests.lock().unwrap().push(request);
                write_response(&mut socket, response);
            }
        });
        Self { url, requests }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

fn read_request(socket: &mut TcpStream) -> CapturedRequest {
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut data = Vec::new();
    let mut buffer = [0_u8; 4096];
    let header_end = loop {
        if let Some(index) = find_bytes(&data, b"\r\n\r\n") {
            break index;
        }
        let count = socket.read(&mut buffer).unwrap();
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
        let count = socket.read(&mut buffer).unwrap();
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

fn write_response(socket: &mut TcpStream, response: MockResponse) {
    let reason = match response.status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        503 => "Service Unavailable",
        _ => "Mock",
    };
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        response.status,
        reason,
        response.content_type,
        response.body.len()
    );
    socket.write_all(head.as_bytes()).unwrap();
    socket.write_all(&response.body).unwrap();
    socket.flush().unwrap();
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn cli_command(
    args: &[&str],
    server: &MockServer,
    home: &TempDir,
    api_key: Option<&str>,
) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_polli"));
    command
        .args(args)
        .current_dir(home.path())
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("POLLINATIONS_ENV", "")
        .env("POLLINATIONS_BASE_URL", &server.url)
        .env("POLLINATIONS_ENTER_URL", &server.url)
        .env("POLLINATIONS_MEDIA_URL", &server.url)
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("no_proxy", "127.0.0.1,localhost");
    if let Some(key) = api_key {
        command.env("POLLINATIONS_API_KEY", key);
    } else {
        command.env_remove("POLLINATIONS_API_KEY");
    }
    command
}

fn run_cli(args: &[&str], server: &MockServer, home: &TempDir, api_key: Option<&str>) -> Output {
    cli_command(args, server, home, api_key).output().unwrap()
}

fn run_cli_with_input(
    args: &[&str],
    server: &MockServer,
    home: &TempDir,
    api_key: Option<&str>,
    input: &str,
) -> Output {
    let mut child = cli_command(args, server, home, api_key)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn chat_response() -> Value {
    json!({
        "id": "chatcmpl-test",
        "object": "chat.completion",
        "created": 1,
        "model": "server-model",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": "hello"},
            "finish_reason": "stop"
        }],
        "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    })
}

#[test]
fn models_forwards_filters_and_emits_filtered_json() {
    let server = MockServer::start(vec![MockResponse::json(
        200,
        json!([
            {"name": "flux", "category": "image"},
            {"name": "openai", "category": "text", "description": "text model"}
        ]),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &[
            "--json",
            "models",
            "audio",
            "--source",
            "official",
            "--reliability",
            "all",
            "--type",
            "text",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let models: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(models.as_array().unwrap().len(), 1);
    assert_eq!(models[0]["name"], "openai");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].path,
        "/models?query=audio&source=official&reliability=all"
    );
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some("Bearer sk_test"),
        "requests: {requests:#?}"
    );
}

#[test]
fn text_generation_uses_sdk_and_formats_metadata() {
    let server = MockServer::start(vec![MockResponse::json(200, chat_response())]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &[
            "--json",
            "gen",
            "text",
            "hello",
            "--model",
            "test-model",
            "--temperature",
            "0.5",
            "--max-tokens",
            "42",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let result: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(
        result,
        json!({"content": "hello", "model": "server-model", "tokens": 5})
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(requests[0].headers["authorization"], "Bearer sk_test");
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["model"], "test-model");
    assert_eq!(body["temperature"], 0.5);
    assert_eq!(body["max_tokens"], 42);
    assert_eq!(body["messages"][0]["content"], "hello", "body: {body}");
}

#[test]
fn streamed_text_collects_content_and_terminal_usage() {
    let first = json!({
        "id": "chatcmpl-test",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "server-model",
        "choices": [{
            "index": 0,
            "delta": {"content": "hello"},
            "finish_reason": null
        }]
    });
    let last = json!({
        "id": "chatcmpl-test",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "server-model",
        "choices": [{
            "index": 0,
            "delta": {},
            "finish_reason": "stop"
        }],
        "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    });
    let body = format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n", first, last);
    let server = MockServer::start(vec![MockResponse::bytes(
        200,
        "text/event-stream",
        body.into_bytes(),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "gen", "text", "hello", "--stream"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let result: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(
        result,
        json!({"content": "hello", "model": "server-model", "tokens": 5})
    );
    let requests = server.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["stream"], true);
}

#[test]
fn image_generation_writes_bytes_and_infers_content_type() {
    let server = MockServer::start(vec![MockResponse::bytes(
        200,
        "image/jpeg; charset=binary",
        vec![1, 2, 3],
    )]);
    let home = tempfile::tempdir().unwrap();
    let output_path = home.path().join("image.jpg");
    let output = run_cli(
        &["--json", "gen", "image", "a fox"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(std::fs::read(&output_path).unwrap(), vec![1, 2, 3]);
    let result: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(result["path"], "image.jpg");
    assert_eq!(result["size"], 3);
    assert_eq!(result["model"], "zimage");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].path.starts_with("/image/a%20fox?"));
    assert!(requests[0].path.contains("model=zimage"));
}

#[test]
fn auth_login_status_and_logout_use_local_credentials() {
    let server = MockServer::start(vec![
        MockResponse::json(200, json!({"valid": true})),
        MockResponse::json(200, json!({"githubUsername": "test-user"})),
        MockResponse::json(200, json!({"githubUsername": "test-user"})),
        MockResponse::json(
            200,
            json!({"balance": 4.4691, "accountBalance": {"total": 1.0}}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let login = run_cli(
        &["--json", "auth", "login", "--token", "sk_test"],
        &server,
        &home,
        None,
    );
    assert!(login.status.success(), "{}", stderr(&login));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&login)).unwrap(),
        json!({"authenticated": true})
    );
    assert!(!stdout(&login).contains("sk_test"));
    let credentials = home.path().join(".pollinations/credentials.json");
    assert!(credentials.exists());

    let status = run_cli(&["--json", "auth", "status"], &server, &home, None);
    assert!(status.status.success(), "{}", stderr(&status));
    let status_json: Value = serde_json::from_str(&stdout(&status)).unwrap();
    assert_eq!(status_json["authenticated"], true);
    assert_eq!(status_json["name"], "test-user");
    assert_eq!(status_json["pollen"], 1.0);
    assert_eq!(status_json["key_budget"], 4.4691);
    assert!(!stdout(&status).contains("sk_test"));

    let logout = run_cli(&["--json", "auth", "logout"], &server, &home, None);
    assert!(logout.status.success(), "{}", stderr(&logout));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&logout)).unwrap(),
        json!({"authenticated": false, "cleared": true})
    );
    assert!(!credentials.exists());
}

#[test]
fn missing_auth_and_invalid_output_have_nonzero_exit_codes() {
    let server = MockServer::start(vec![]);
    let home = tempfile::tempdir().unwrap();
    let missing = run_cli(&["--json", "auth", "status"], &server, &home, None);
    assert_eq!(missing.status.code(), Some(1));
    let missing_json: Value = serde_json::from_str(&stdout(&missing)).unwrap();
    assert_eq!(missing_json["authenticated"], false);
    assert!(server.requests().is_empty());

    let directory = home.path().join("existing-directory");
    std::fs::create_dir(&directory).unwrap();
    let invalid = run_cli(
        &[
            "--json",
            "gen",
            "text",
            "hello",
            "--output",
            directory.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert_eq!(invalid.status.code(), Some(1));
    assert!(stderr(&invalid).contains("directory, not a file"));
    assert!(server.requests().is_empty());
}

#[test]
fn models_stats_filters_rollups_and_honors_window() {
    let server = MockServer::start(vec![MockResponse::json(
        200,
        json!({"data": [
            {"model": "flux", "event_type": "generate.image", "is_rollup": 1, "total_requests": 10, "errors_5xx": 1, "avg_latency_ms": 2000},
            {"model": "provider-row", "is_rollup": 0, "total_requests": 10},
            {"model": "quiet", "is_rollup": 1, "total_requests": 1}
        ]}),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "models", "--stats", "--window", "5"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let rows: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["model"], "flux");
    assert_eq!(server.requests()[0].path, "/models/status?minutes=5");
}

#[test]
fn image_estimate_reads_pricing_without_generating() {
    let server = MockServer::start(vec![MockResponse::json(
        200,
        json!([{
            "name": "flux",
            "pricing": {"completionImageTokens": "0.01", "currency": "usd"}
        }]),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &[
            "--json",
            "gen",
            "image",
            "a fox",
            "--model",
            "flux",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let estimate: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(estimate["model"], "flux");
    assert_eq!(estimate["pollen"], 0.01);
    assert_eq!(estimate["lines"][0]["quantity"], 1);
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/image/models");
}

#[test]
fn video_estimate_uses_defaults_variants_and_reference_frames() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!([{
                "name": "google/veo-3.1-fast",
                "default_duration": 4,
                "pricing": {"currency": "usd", "completionVideoSeconds": "0.08", "completionAudioSeconds": "0.02"}
            }]),
        ),
        MockResponse::json(
            200,
            json!([{
                "name": "tiers",
                "resolutions": ["1080p"],
                "default_duration": 4,
                "pricing": {"completionVideoSeconds": "0.1"},
                "pricing_variants": [
                    {"name": "1080p_image", "label": "I2V", "pricing": {"promptImageTokens": "0.01", "completionVideoSeconds": "0.5", "completionAudioSeconds": "0.02"}},
                    {"name": "1080p", "label": "1080p", "pricing": {"completionVideoSeconds": "0.4"}},
                    {"name": "medium_1080p", "label": "Medium", "pricing": {"completionVideoSeconds": "0.3"}}
                ]
            }]),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let default = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "a waterfall",
            "--duration",
            "6",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(default.status.success(), "{}", stderr(&default));
    let estimate: Value = serde_json::from_str(&stdout(&default)).unwrap();
    assert_eq!(estimate["model"], "google/veo-3.1-fast");
    assert!((estimate["pollen"].as_f64().unwrap() - 0.48).abs() < 1e-9);

    let variant = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "waves",
            "--model",
            "tiers",
            "--resolution",
            "1080p",
            "--duration",
            "2",
            "--audio",
            "--image",
            "https://example.com/start.png",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(variant.status.success(), "{}", stderr(&variant));
    let estimate: Value = serde_json::from_str(&stdout(&variant)).unwrap();
    assert!((estimate["pollen"].as_f64().unwrap() - 1.05).abs() < 1e-9);
    assert!(estimate["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|line| { line["unit"] == "input image" && line["quantity"] == 1 }));
    assert!(estimate["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|line| { line["unit"] == "audio second" && line["quantity"] == 2 }));
    assert!(estimate["note"]
        .as_str()
        .unwrap()
        .contains("Other rates apply"));
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests
        .iter()
        .all(|request| request.path == "/image/models"));
}

#[test]
fn video_estimate_reports_unknown_cost_and_validates_request() {
    let model = json!([{
        "name": "token-video",
        "allowed_durations": [4, 6],
        "pricing": {"currency": "usd", "completionVideoTokens": "0.001", "promptTextTokens": "0.0001"}
    }]);
    let server = MockServer::start(vec![
        MockResponse::json(200, model.clone()),
        MockResponse::json(200, model),
    ]);
    let home = tempfile::tempdir().unwrap();
    let unknown = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "waves",
            "--model",
            "token-video",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(unknown.status.success(), "{}", stderr(&unknown));
    let estimate: Value = serde_json::from_str(&stdout(&unknown)).unwrap();
    assert!(estimate["pollen"].is_null());
    assert!(estimate["unpriced"]
        .as_array()
        .unwrap()
        .iter()
        .any(|field| field == "completionVideoTokens"));
    assert!(estimate["note"]
        .as_str()
        .unwrap()
        .contains("Not included in the estimate"));

    let invalid = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "waves",
            "--model",
            "token-video",
            "--duration",
            "5",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!invalid.status.success());
    assert!(stderr(&invalid).contains("allowed values: 4, 6"));
    let guidance = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "waves",
            "--reference-images",
            "https://example.com/guide.png",
            "--estimate",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!guidance.status.success());
    assert!(stderr(&guidance).contains("--estimate does not support"));
    assert_eq!(server.requests().len(), 2);
}

#[test]
fn interactive_chat_json_emits_one_compact_turn() {
    let server = MockServer::start(vec![MockResponse::json(200, chat_response())]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli_with_input(
        &["--json", "gen", "chat"],
        &server,
        &home,
        Some("sk_test"),
        "hello\n/exit\n",
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let output_text = stdout(&output);
    let lines = output_text.lines().collect::<Vec<_>>();
    assert_eq!(lines.len(), 1);
    let turn: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(turn["role"], "assistant");
    assert_eq!(turn["content"], "hello");
    assert_eq!(turn["tokens"], 5);
    let requests = server.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["messages"][0]["content"], "hello");
    assert_eq!(body["stream"], false);
}

#[test]
fn keys_list_create_and_revoke_use_account_routes() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"data": [{
                "id": "key1", "name": "bot", "prefix": "sk_ab", "pollenBalance": 1.2,
                "expiresAt": null, "permissions": {"models": ["text"]},
                "createdAt": "2026-01-01", "lastRequest": null, "enabled": true
            }]}),
        ),
        MockResponse::json(
            200,
            json!({"id": "key2", "key": "sk_new", "name": "new", "type": "secret", "prefix": "sk_ne", "expiresAt": null, "permissions": null, "pollenBudget": null, "metadata": {}}),
        ),
        MockResponse::bytes(200, "application/json", vec![]),
    ]);
    let home = tempfile::tempdir().unwrap();
    let list = run_cli(&["--json", "keys", "list"], &server, &home, Some("sk_test"));
    assert!(list.status.success(), "{}", stderr(&list));
    let keys: Value = serde_json::from_str(&stdout(&list)).unwrap();
    assert_eq!(keys[0]["name"], "bot");
    let create = run_cli(
        &["--json", "keys", "create", "--name", "new"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(create.status.success(), "{}", stderr(&create));
    let created: Value = serde_json::from_str(&stdout(&create)).unwrap();
    assert_eq!(created["key"], "sk_new");
    assert_eq!(created["expires"], "never");
    assert_eq!(created["budget"], "unlimited");
    let revoke = run_cli(
        &["--json", "keys", "revoke", "key2"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(revoke.status.success(), "{}", stderr(&revoke));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&revoke)).unwrap(),
        json!({"id": "key2"})
    );
    let requests = server.requests();
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].path, "/account/keys");
    assert_eq!(requests[1].method, "POST");
    assert_eq!(requests[2].method, "DELETE");
    assert_eq!(requests[2].path, "/account/keys/key2");
}

#[test]
fn usage_balance_and_history_preserve_json_shapes() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"balance": 4.0, "accountBalance": {"total": 1.0}}),
        ),
        MockResponse::json(
            200,
            json!({"usage": [{
            "timestamp": "2026-01-01", "type": "generate.text", "model": "openai",
            "api_key": "bot", "input_text_tokens": 2, "output_text_tokens": 3,
            "cost_usd": 0.01, "meter_source": "test"
        }], "count": 1}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let balance = run_cli(&["--json", "usage"], &server, &home, Some("sk_test"));
    assert!(balance.status.success(), "{}", stderr(&balance));
    let balance_json: Value = serde_json::from_str(&stdout(&balance)).unwrap();
    assert_eq!(balance_json["pollen"], 1.0);
    assert_eq!(balance_json["key_budget"], 4.0);
    let history = run_cli(
        &[
            "--json",
            "usage",
            "--history",
            "--limit",
            "1",
            "--model",
            "openai",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(history.status.success(), "{}", stderr(&history));
    let rows: Value = serde_json::from_str(&stdout(&history)).unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["model"], "openai");
    let requests = server.requests();
    assert_eq!(requests[1].path, "/account/usage?limit=1&models=openai");
}

#[test]
fn usage_key_names_resolve_and_preserve_global_auth() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"data": [{"id": "id_kimi", "name": "kimi"}, {"id": "id_kimi3", "name": "kimi3"}]}),
        ),
        MockResponse::json(
            200,
            json!({"usage": [{"api_key_id": "id_kimi", "model": "openai"}], "count": 1}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &[
            "--key",
            "sk_test",
            "--json",
            "usage",
            "--history",
            "--key=kimi",
            "--key=kimi3",
        ],
        &server,
        &home,
        Some("sk_env"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let rows: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(rows[0]["api_key_id"], "id_kimi");
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/account/keys");
    assert_eq!(requests[0].headers["authorization"], "Bearer sk_test");
    assert_eq!(
        requests[1].path,
        "/account/usage?limit=20&api_key_ids=id_kimi%2Cid_kimi3"
    );
    assert_eq!(requests[1].headers["authorization"], "Bearer sk_test");
}

#[test]
fn usage_key_ids_filter_history_daily_and_csv() {
    let key_id = "a".repeat(32);
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"usage": [{"api_key_id": key_id, "model": "openai"}], "count": 1}),
        ),
        MockResponse::json(
            200,
            json!({"usage": [
                {"date": "2026-01-01", "api_key_id": key_id, "model": "openai", "requests": 1},
                {"date": "2026-01-01", "api_key_id": "other", "model": "openai", "requests": 2}
            ], "count": 2}),
        ),
        MockResponse::bytes(
            200,
            "text/csv",
            b"date,api_key_id\n2026-01-01,aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n".to_vec(),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let history = run_cli(
        &["--json", "usage", "--history", "--key", key_id.as_str()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(history.status.success(), "{}", stderr(&history));
    let daily = run_cli(
        &["--json", "usage", "--daily", "--key", key_id.as_str()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(daily.status.success(), "{}", stderr(&daily));
    let daily_rows: Value = serde_json::from_str(&stdout(&daily)).unwrap();
    assert_eq!(daily_rows.as_array().unwrap().len(), 1);
    assert_eq!(daily_rows[0]["api_key_id"], key_id);
    let csv = run_cli(
        &["usage", "--daily", "--csv", "--key", key_id.as_str()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(csv.status.success(), "{}", stderr(&csv));
    assert!(stdout(&csv).contains("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].path,
        format!("/account/usage?limit=20&api_key_ids={key_id}")
    );
    assert_eq!(requests[1].path, "/account/usage/daily?days=7");
    assert_eq!(
        requests[2].path,
        format!("/account/usage/daily?days=7&format=csv&api_key_ids={key_id}")
    );
}

#[test]
fn usage_unknown_key_name_reports_near_matches() {
    let server = MockServer::start(vec![MockResponse::json(
        200,
        json!({"data": [{"id": "id_kimi", "name": "kimi"}, {"id": "id_kimi3", "name": "kimi3"}]}),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "usage", "--history", "--key", "kim"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!output.status.success());
    assert!(stderr(&output).contains("Unknown key \"kim\". Near matches: kimi, kimi3"));
    assert_eq!(server.requests().len(), 1);
}

#[test]
fn keys_update_patches_changed_fields_and_clears_limits() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"id": "key-1", "name": "bot", "expiresAt": "2027-01-01T00:00:00.000Z", "pollenBalance": 0, "questPollenOnly": true, "permissions": {"models": ["text", "flux"]}}),
        ),
        MockResponse::json(
            200,
            json!({"id": "key-1", "name": "bot", "expiresAt": null, "pollenBalance": null, "questPollenOnly": false, "permissions": null}),
        ),
        MockResponse::json(
            200,
            json!({"id": "key-1", "name": "bot", "expiresAt": "2027-01-01T00:00:00.000Z", "pollenBalance": 5, "questPollenOnly": false, "permissions": null}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let update = run_cli(
        &[
            "--json",
            "keys",
            "update",
            "key-1",
            "--name",
            "bot",
            "--description",
            "nightly",
            "--budget",
            "0",
            "--models",
            "flux",
            "text",
            "--permissions",
            "profile",
            "usage",
            "--quest-pollen-only",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(update.status.success(), "{}", stderr(&update));
    let updated: Value = serde_json::from_str(&stdout(&update)).unwrap();
    assert_eq!(updated["budget"], 0);
    assert_eq!(updated["quest_pollen_only"], true);
    let clear = run_cli(
        &[
            "--json",
            "keys",
            "update",
            "key-1",
            "--no-budget",
            "--no-expiry",
            "--all-models",
            "--no-permissions",
            "--no-quest-pollen-only",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(clear.status.success(), "{}", stderr(&clear));
    let cleared: Value = serde_json::from_str(&stdout(&clear)).unwrap();
    assert_eq!(cleared["expires"], "never");
    assert_eq!(cleared["budget"], "unlimited");
    assert_eq!(cleared["quest_pollen_only"], false);
    let expiry = run_cli(
        &["--json", "keys", "update", "key-1", "--expires-in", "3600"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(expiry.status.success(), "{}", stderr(&expiry));
    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].method, "PATCH");
    assert_eq!(requests[0].path, "/account/keys/key-1");
    let first: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(
        first,
        json!({
            "name": "bot",
            "description": "nightly",
            "pollenBudget": 0,
            "allowedModels": ["flux", "text"],
            "accountPermissions": ["profile", "usage"],
            "questPollenOnly": true
        })
    );
    let second: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(
        second,
        json!({
            "pollenBudget": null,
            "expiresAt": null,
            "allowedModels": null,
            "accountPermissions": null,
            "questPollenOnly": false
        })
    );
    let third: Value = serde_json::from_slice(&requests[2].body).unwrap();
    assert!(third["expiresAt"].as_str().unwrap().ends_with(".000Z"));
    assert!(third.get("expiresIn").is_none());
}

#[test]
fn keys_update_rejects_empty_and_conflicting_changes() {
    let server = MockServer::start(vec![]);
    let home = tempfile::tempdir().unwrap();
    let empty = run_cli(
        &["--json", "keys", "update", "key-1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!empty.status.success());
    assert!(stderr(&empty).contains("Pass at least one option"));
    let conflict = run_cli(
        &[
            "--json",
            "keys",
            "update",
            "key-1",
            "--models",
            "text",
            "--all-models",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!conflict.status.success());
    assert!(stderr(&conflict).contains("--all-models conflicts"));
    let invalid_budget = run_cli(
        &["--json", "keys", "update", "key-1", "--budget", "-1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(!invalid_budget.status.success());
    assert!(stderr(&invalid_budget).contains("--budget must be a non-negative number"));
    assert!(server.requests().is_empty());
}

#[test]
fn quests_combines_rewards_and_filters_claimable() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"quests": [{
                "id": "quest1", "title": "Quest", "category": "test", "state": "available",
                "rewardAmount": 1.0, "balanceBucket": "tier", "url": null
            }]}),
        ),
        MockResponse::json(
            200,
            json!({"rewards": [{
                "id": "reward1", "questId": "quest1", "title": "Reward", "pollenAmount": 1.0,
                "balanceBucket": "tier", "earnedAt": "2026-01-01", "claimedAt": null
            }]}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "quests", "--claimable"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let quests: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(quests.as_array().unwrap().len(), 1);
    assert_eq!(quests[0]["status"], "claimable");
    assert_eq!(quests[0]["claimableRewards"][0]["id"], "reward1");
    assert_eq!(server.requests()[0].path, "/account/quests");
    assert_eq!(server.requests()[1].path, "/account/quests/rewards");
}

#[test]
fn agents_list_and_sites_list_delete_use_local_routes() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"data": [{
                "id": "agent1", "name": "agent", "model": "community/agent", "type": "prompt_agent",
                "baseModel": "openai", "visibility": "private", "mcpServers": ["pollinations"]
            }]}),
        ),
        MockResponse::json(
            200,
            json!({"data": [{
                "name": "site", "url": "https://site.pollinations.app", "publishedAt": "2026-01-01", "blocked": false
            }]}),
        ),
        MockResponse::bytes(200, "application/json", vec![]),
    ]);
    let home = tempfile::tempdir().unwrap();
    let agents = run_cli(
        &["--json", "agents", "list"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(agents.status.success(), "{}", stderr(&agents));
    let agents_json: Value = serde_json::from_str(&stdout(&agents)).unwrap();
    assert_eq!(agents_json[0]["id"], "agent1");
    let sites = run_cli(
        &["--json", "sites", "list"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(sites.status.success(), "{}", stderr(&sites));
    let sites_json: Value = serde_json::from_str(&stdout(&sites)).unwrap();
    assert_eq!(sites_json[0]["name"], "site");
    let delete = run_cli(
        &["--json", "sites", "delete", "site"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(delete.status.success(), "{}", stderr(&delete));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&delete)).unwrap(),
        json!({"name": "site"})
    );
    let requests = server.requests();
    assert_eq!(requests[0].path, "/account/agents");
    assert_eq!(requests[1].path, "/account/sites");
    assert_eq!(requests[2].method, "DELETE");
    assert_eq!(requests[2].path, "/account/sites/site");
}

#[test]
fn upload_sends_local_bytes_and_docs_filters_sections() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"id": "file1", "url": "https://media.test/file1", "contentType": "text/plain", "size": 4}),
        ),
        MockResponse::bytes(
            200,
            "text/plain",
            b"# Docs\n\n## /v1/chat/completions\n\nChat docs\n\n## /image\n\nImage docs\n".to_vec(),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join("note.txt");
    std::fs::write(&file, b"test").unwrap();
    let upload = run_cli(
        &["--json", "upload", file.to_str().unwrap()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(upload.status.success(), "{}", stderr(&upload));
    let uploaded: Value = serde_json::from_str(&stdout(&upload)).unwrap();
    assert_eq!(uploaded["url"], "https://media.test/file1");
    let docs = run_cli(
        &["--json", "docs", "/v1/chat/completions"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(docs.status.success(), "{}", stderr(&docs));
    let docs_json: Value = serde_json::from_str(&stdout(&docs)).unwrap();
    assert!(docs_json["content"].as_str().unwrap().contains("Chat docs"));
    assert!(!docs_json["content"]
        .as_str()
        .unwrap()
        .contains("Image docs"));
    let requests = server.requests();
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/upload");
    assert_eq!(requests[0].body, b"test");
    assert_eq!(requests[1].path, "/docs/llm.txt");
}

#[test]
fn interactive_chat_human_streams_and_saves_transcript() {
    let first = json!({
        "id": "chatcmpl-test", "object": "chat.completion.chunk", "created": 1,
        "model": "server-model", "choices": [{
            "index": 0, "delta": {"content": "hello"}, "finish_reason": null
        }]
    });
    let last = json!({
        "id": "chatcmpl-test", "object": "chat.completion.chunk", "created": 1,
        "model": "server-model", "choices": [{
            "index": 0, "delta": {}, "finish_reason": "stop"
        }], "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    });
    let body = format!("data: {first}\n\ndata: {last}\n\ndata: [DONE]\n\n");
    let server = MockServer::start(vec![MockResponse::bytes(
        200,
        "text/event-stream",
        body.into_bytes(),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli_with_input(
        &["gen", "chat"],
        &server,
        &home,
        Some("sk_test"),
        "hello\n/save transcript.txt\n/exit\n",
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(stderr(&output).contains("ai > hello"));
    assert!(stderr(&output).contains("Saved to transcript.txt"));
    assert_eq!(
        std::fs::read_to_string(home.path().join("transcript.txt")).unwrap(),
        "You: hello\n\nAI: hello"
    );
    let requests = server.requests();
    let request: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(request["stream"], true);
}

#[test]
fn audio_video_and_3d_save_binary_generation_results() {
    let server = MockServer::start(vec![
        MockResponse::bytes(200, "audio/wav", vec![1, 2]),
        MockResponse::bytes(200, "video/mp4", vec![3, 4]),
        MockResponse::bytes(200, "model/ply", vec![5, 6]),
    ]);
    let home = tempfile::tempdir().unwrap();
    let audio_path = home.path().join("speech.wav");
    let audio = run_cli(
        &[
            "--json",
            "gen",
            "audio",
            "hello",
            "--voice",
            "nova",
            "--output",
            audio_path.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(audio.status.success(), "{}", stderr(&audio));
    assert_eq!(std::fs::read(&audio_path).unwrap(), vec![1, 2]);
    let video_path = home.path().join("video.mp4");
    let video = run_cli(
        &[
            "--json",
            "gen",
            "video",
            "a fox",
            "--duration",
            "5",
            "--output",
            video_path.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(video.status.success(), "{}", stderr(&video));
    assert_eq!(std::fs::read(&video_path).unwrap(), vec![3, 4]);
    let model_path = home.path().join("model.ply");
    let model = run_cli(
        &[
            "--json",
            "gen",
            "3d",
            "a fox",
            "--output",
            model_path.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(model.status.success(), "{}", stderr(&model));
    assert_eq!(std::fs::read(&model_path).unwrap(), vec![5, 6]);
    let requests = server.requests();
    assert!(requests[0].path.starts_with("/audio/hello?"));
    assert!(requests[0].path.contains("voice=nova"));
    assert!(requests[1].path.contains("duration=5"));
    assert!(requests[2].path.starts_with("/3d/a%20fox?"));
}

#[test]
fn embeddings_and_decisions_preserve_output_contracts() {
    let request_file = tempfile::tempdir().unwrap();
    let decision_path = request_file.path().join("decision.json");
    std::fs::write(
        &decision_path,
        r#"{"state":"ready","questions":{"q":{"type":"choice","instructions":"Continue?","criteria":{"yes":null}}}}"#,
    )
    .unwrap();
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"data": [{"embedding": [0.1, 0.2], "index": 1}, {"embedding": [0.3], "index": 0}], "model": "embed", "usage": {"prompt_tokens": 2, "total_tokens": 2}}),
        ),
        MockResponse::json(
            200,
            json!({"answers": {"q": {"type": "choice", "choice": "yes", "confidence": 0.875}}, "usage": {"input_tokens": 2, "output_tokens": 1}}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let embeddings = run_cli(
        &["gen", "embeddings", "one", "two"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(embeddings.status.success(), "{}", stderr(&embeddings));
    assert_eq!(stdout(&embeddings), "[0.3]\n[0.1,0.2]\n");
    let decision = run_cli(
        &["--json", "gen", "decide", decision_path.to_str().unwrap()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(decision.status.success(), "{}", stderr(&decision));
    let decision_json: Value = serde_json::from_str(&stdout(&decision)).unwrap();
    assert_eq!(decision_json["answers"]["q"]["choice"], "yes");
    let requests = server.requests();
    let embedding_body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(embedding_body["input"], json!(["one", "two"]));
    assert_eq!(requests[1].path, "/alpha/decisions");
}

#[test]
fn transcription_audio_editing_and_stems_use_multipart_and_zip() {
    let mut zip_writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    zip_writer
        .start_file("vocals.mp3", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip_writer.write_all(b"vocals").unwrap();
    zip_writer
        .start_file("instrumental.mp3", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip_writer.write_all(b"instrumental").unwrap();
    let zip_bytes = zip_writer.finish().unwrap().into_inner();
    let server = MockServer::start(vec![
        MockResponse::json(200, json!({"text": "hello"})),
        MockResponse::bytes(200, "audio/mpeg", vec![1]),
        MockResponse::bytes(200, "audio/mpeg", vec![2]),
        MockResponse::bytes(200, "application/zip", zip_bytes),
    ]);
    let home = tempfile::tempdir().unwrap();
    let input = home.path().join("sample.mp3");
    std::fs::write(&input, b"audio").unwrap();
    let transcript = run_cli(
        &["--json", "gen", "transcribe", input.to_str().unwrap()],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(transcript.status.success(), "{}", stderr(&transcript));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&transcript)).unwrap()["text"],
        "hello"
    );
    let voice_path = home.path().join("voice.mp3");
    let voice = run_cli(
        &[
            "--json",
            "gen",
            "audio-voice-change",
            input.to_str().unwrap(),
            "--output",
            voice_path.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(voice.status.success(), "{}", stderr(&voice));
    assert_eq!(std::fs::read(&voice_path).unwrap(), vec![1]);
    let isolated_path = home.path().join("isolated.mp3");
    let isolated = run_cli(
        &[
            "--json",
            "gen",
            "audio-isolate",
            input.to_str().unwrap(),
            "--output",
            isolated_path.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(isolated.status.success(), "{}", stderr(&isolated));
    assert_eq!(std::fs::read(&isolated_path).unwrap(), vec![2]);
    let stems_dir = home.path().join("stems");
    let stems = run_cli(
        &[
            "--json",
            "gen",
            "audio-stems",
            input.to_str().unwrap(),
            "--output",
            stems_dir.to_str().unwrap(),
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(stems.status.success(), "{}", stderr(&stems));
    assert_eq!(
        std::fs::read(stems_dir.join("vocals.mp3")).unwrap(),
        b"vocals"
    );
    assert_eq!(
        std::fs::read(stems_dir.join("instrumental.mp3")).unwrap(),
        b"instrumental"
    );
    let requests = server.requests();
    assert_eq!(requests[0].path, "/v1/audio/transcriptions");
    assert_eq!(requests[1].path, "/v1/audio/voice-changer");
    assert_eq!(requests[2].path, "/v1/audio/voice-isolator");
    assert_eq!(requests[3].path, "/alpha/audio/stem-separation");
}

#[test]
fn earnings_and_my_models_use_account_routes() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"daily": [], "perEntity": [{"entity_name": "App", "source": "byop", "requests": 2, "pollen_earned": 1.25, "cost_usd": 3.0}]}),
        ),
        MockResponse::json(
            200,
            json!({"data": [{"id": "model1", "modelId": "community/model", "title": "Model", "type": "proxy", "modality": "text", "visibility": "private"}]}),
        ),
        MockResponse::json(
            200,
            json!({"id": "model1", "modelId": "community/model", "title": "Model", "type": "proxy", "modality": "text", "visibility": "private"}),
        ),
        MockResponse::bytes(200, "application/json", vec![]),
        MockResponse::json(200, json!({"data": ["upstream-model"]})),
        MockResponse::json(200, json!({"ok": true})),
    ]);
    let home = tempfile::tempdir().unwrap();
    let earnings = run_cli(
        &["--json", "earnings", "--days", "7"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(earnings.status.success(), "{}", stderr(&earnings));
    let earnings_json: Value = serde_json::from_str(&stdout(&earnings)).unwrap();
    assert_eq!(earnings_json["perEntity"][0]["entity_name"], "App");
    let models = run_cli(
        &["--json", "my-models", "list"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(models.status.success(), "{}", stderr(&models));
    let models_json: Value = serde_json::from_str(&stdout(&models)).unwrap();
    assert_eq!(models_json[0]["id"], "model1");
    let create = run_cli(
        &[
            "--json",
            "my-models",
            "create",
            "--name",
            "model",
            "--title",
            "Model",
            "--bearer-token",
            "upstream-secret",
            "--api",
            "chat_completions",
            "--url",
            "https://upstream.test/v1/chat/completions",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(create.status.success(), "{}", stderr(&create));
    let delete = run_cli(
        &["--json", "my-models", "delete", "model1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(delete.status.success(), "{}", stderr(&delete));
    let upstream = run_cli(
        &[
            "--json",
            "my-models",
            "models",
            "--base-url",
            "https://upstream.test/v1",
            "--bearer-token",
            "upstream-secret",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(upstream.status.success(), "{}", stderr(&upstream));
    let test = run_cli(
        &[
            "--json",
            "my-models",
            "test",
            "--bearer-token",
            "upstream-secret",
            "--api",
            "chat_completions",
            "--url",
            "https://upstream.test/v1/chat/completions",
            "--model",
            "upstream-model",
        ],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(test.status.success(), "{}", stderr(&test));
    let requests = server.requests();
    assert_eq!(requests[0].path, "/account/earnings?days=7");
    assert_eq!(requests[1].path, "/account/my-models");
    assert_eq!(requests[2].method, "POST");
    assert_eq!(requests[3].method, "DELETE");
    assert_eq!(requests[4].path, "/account/my-models/models");
    assert_eq!(requests[5].path, "/account/my-models/test");
    let create_body: Value = serde_json::from_slice(&requests[2].body).unwrap();
    assert_eq!(create_body["api"], "chat_completions");
    assert_eq!(create_body["bearerToken"], "upstream-secret");
}

#[test]
fn my_models_health_shows_listing_failures_and_run_details() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "days": [{"day": "2026-12-10", "succeeded": 3, "failed": 1}],
                "failures": [{
                    "status": 502, "code": "usage_missing", "host": "api.example.com",
                    "failures": 1, "counted": 1, "fromPollinations": 0, "fromOwner": 1,
                    "lastAt": "2026-12-10T08:00:00.000Z", "message": "Upstream returned no usage"
                }],
                "runs": [{
                    "id": "run1", "startedAt": "2026-12-10T08:00:00.000Z", "status": 200,
                    "durationMs": 1500, "cost": 0.5, "modelCalls": 2, "toolCalls": 1, "error": null
                }]
            }),
        ),
        MockResponse::json(
            200,
            json!({"data": [{"id": "model-id", "modelId": "community/me/m", "visibility": "public"}]}),
        ),
        MockResponse::json(
            200,
            json!({"id": "community/me/m", "health": {"success_rate": 75, "requests": 50}}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["my-models", "health", "model-id"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("75.0% success over the last 50 calls"));
    assert!(text.contains("hidden"));
    assert!(text.contains("502 · usage_missing · api.example.com"));
    assert!(text.contains("checks"));
    assert!(text.contains("yours"));
    assert!(text.contains("1.5"));
    assert!(text.contains("$0.50"));
    assert!(text.contains("generations"));
    let errors = stderr(&output);
    assert!(errors.contains("Final failures were the answer a caller got"));
    assert!(errors.contains("report `usage` at the end of every answer"));
    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].path, "/account/my-models/model-id/health");
    assert_eq!(requests[1].path, "/account/my-models");
    assert_eq!(requests[2].path, "/v1/models/community/me/m");
}

#[test]
fn my_models_health_private_model_uses_week_and_skips_catalog() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "days": [{"day": "2026-12-10", "succeeded": 3, "failed": 1}],
                "failures": [], "runs": []
            }),
        ),
        MockResponse::json(
            200,
            json!({"data": [{"id": "model-id", "modelId": "community/me/m", "visibility": "private"}]}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["my-models", "health", "model-id"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(stdout(&output).contains("75.0% success over 4 calls in 7 days · private, not listed"));
    assert!(stderr(&output).contains("No failed calls in the last 7 days."));
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/account/my-models/model-id/health");
    assert_eq!(requests[1].path, "/account/my-models");
}

#[test]
fn my_models_health_json_preserves_raw_report_and_listing() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "days": [{"day": "2026-12-10", "succeeded": 1, "failed": 0}],
                "failures": [],
                "runs": [{"id": "run1", "durationMs": 250, "cost": 0.25}]
            }),
        ),
        MockResponse::json(
            200,
            json!({"data": [{"id": "model-id", "modelId": "community/me/m", "visibility": "public"}]}),
        ),
        MockResponse::json(
            200,
            json!({"health": {"success_rate": 90, "requests": 10, "listed": true}}),
        ),
    ]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "my-models", "health", "model-id"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let report: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(report["runs"][0]["id"], "run1");
    assert_eq!(report["runs"][0]["durationMs"], 250);
    assert_eq!(report["listing"]["success_rate"], 90);
    assert_eq!(report["listing"]["listed"], true);
}

#[test]
fn mcp_list_filters_entries_and_preserves_optional_auth() {
    let catalog = json!({"data": [
        {"id": "pollinations", "name": "Pollinations", "description": "Generate media", "url": "http://127.0.0.1/mcp/pollinations"},
        {"id": "ffmpeg", "name": "FFmpeg", "url": "http://127.0.0.1/mcp/ffmpeg"},
        {"id": "missing-url", "name": "Missing"},
        {"name": "missing-id", "url": "http://127.0.0.1/mcp/missing"},
        {"id": "", "name": "empty-id", "url": "http://127.0.0.1/mcp/empty"},
        {"id": "empty-url", "name": "empty-url", "url": ""}
    ]});
    let server = MockServer::start(vec![
        MockResponse::json(200, catalog.clone()),
        MockResponse::json(200, catalog),
    ]);
    let home = tempfile::tempdir().unwrap();
    let anonymous = run_cli(&["--json", "mcp", "list"], &server, &home, None);
    assert!(anonymous.status.success(), "{}", stderr(&anonymous));
    let authenticated = run_cli(&["--json", "mcp", "list"], &server, &home, Some("sk_test"));
    assert!(authenticated.status.success(), "{}", stderr(&authenticated));
    let expected = json!([
        {"id": "pollinations", "name": "Pollinations", "url": "http://127.0.0.1/mcp/pollinations", "description": "Generate media"},
        {"id": "ffmpeg", "name": "FFmpeg", "url": "http://127.0.0.1/mcp/ffmpeg", "description": ""}
    ]);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&anonymous)).unwrap(),
        expected
    );
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&authenticated)).unwrap(),
        expected
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests
        .iter()
        .all(|request| request.method == "GET" && request.path == "/mcp"));
    assert!(!requests[0].headers.contains_key("authorization"));
    assert_eq!(requests[1].headers["authorization"], "Bearer sk_test");
    assert!(!home.path().join(".pollinations").exists());
}

#[test]
fn mcp_list_human_table_and_empty_catalog() {
    let server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({"data": [{"id": "ffmpeg", "name": "FFmpeg", "url": "http://127.0.0.1/mcp/ffmpeg"}]}),
        ),
        MockResponse::json(200, json!({"data": []})),
    ]);
    let home = tempfile::tempdir().unwrap();
    let table = run_cli(&["mcp", "list"], &server, &home, None);
    assert!(table.status.success(), "{}", stderr(&table));
    let text = stdout(&table);
    assert!(text.contains("id"));
    assert!(text.contains("name"));
    assert!(text.contains("url"));
    assert!(text.contains("description"));
    assert!(text.contains("ffmpeg"));
    assert!(text.contains("FFmpeg"));
    let empty = run_cli(&["mcp", "list"], &server, &home, None);
    assert!(empty.status.success(), "{}", stderr(&empty));
    assert!(stderr(&empty).contains("No results."));
    assert_eq!(server.requests().len(), 2);
}

#[test]
fn agents_sync_uses_the_agent_sync_route() {
    let server = MockServer::start(vec![MockResponse::json(
        200,
        json!({"updated": true, "deployedCommitSha": "abc123"}),
    )]);
    let home = tempfile::tempdir().unwrap();
    let output = run_cli(
        &["--json", "agents", "sync", "agent1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&output)).unwrap(),
        json!({"updated": true, "deployedCommitSha": "abc123"})
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/account/agents/agent1/sync");
}

#[test]
fn sites_deploy_uploads_manifest_buckets_and_completes() {
    let upload_server = MockServer::start(vec![MockResponse::json(
        200,
        json!({"success": true, "result": {"jwt": "next-jwt"}}),
    )]);
    let home = tempfile::tempdir().unwrap();
    let site_dir = home.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();
    let bytes = b"<h1>Hello</h1>".to_vec();
    std::fs::write(site_dir.join("index.html"), &bytes).unwrap();
    std::fs::write(site_dir.join(".env"), b"do-not-publish").unwrap();
    let base64 = BASE64.encode(&bytes);
    let digest = Sha256::digest(format!("{base64}html").as_bytes());
    let hash = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..32]
        .to_string();
    let account_server = MockServer::start(vec![
        MockResponse::json(
            200,
            json!({
                "uploadUrl": format!("{}/bucket", upload_server.url),
                "jwt": "first-jwt",
                "buckets": [[hash.clone()]]
            }),
        ),
        MockResponse::json(
            200,
            json!({"name": "site", "url": "https://site.pollinations.app"}),
        ),
    ]);
    let output = run_cli(
        &[
            "--json",
            "sites",
            "deploy",
            site_dir.to_str().unwrap(),
            "--name",
            "site",
        ],
        &account_server,
        &home,
        Some("sk_test"),
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&output)).unwrap()["url"],
        "https://site.pollinations.app"
    );
    let requests = account_server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/account/sites/site/upload");
    let manifest: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(manifest["manifest"]["/index.html"]["hash"], hash);
    assert!(manifest["manifest"].get("/.env").is_none());
    assert_eq!(requests[1].method, "PUT");
    assert_eq!(requests[1].path, "/account/sites/site");
    let completion: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(completion["jwt"], "next-jwt");
    let uploads = upload_server.requests();
    assert_eq!(uploads.len(), 1);
    assert!(String::from_utf8_lossy(&uploads[0].body).contains(&base64));
}

#[test]
fn sandbox_create_timeout_pause_kill_and_id_validation_use_loopback() {
    let home = tempfile::tempdir().unwrap();
    let ssh_dir = home.path().join(".pollinations/ssh");
    std::fs::create_dir_all(&ssh_dir).unwrap();
    std::fs::write(ssh_dir.join("id_ed25519"), b"test-key").unwrap();
    let create_server =
        MockServer::start(vec![MockResponse::json(200, json!({"sandboxID": "sbx1"}))]);
    let created = run_cli(
        &["--json", "sandbox", "create", "--timeout", "0"],
        &create_server,
        &home,
        Some("sk_test"),
    );
    assert!(created.status.success(), "{}", stderr(&created));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&created)).unwrap()["ssh"],
        "ssh sbx1.polli"
    );
    let create_request = &create_server.requests()[0];
    let create_body: Value = serde_json::from_slice(&create_request.body).unwrap();
    assert_eq!(create_body["timeout"], i32::MAX);
    assert_eq!(create_body["autoPause"], true);

    let server = MockServer::start(vec![
        MockResponse::json(200, json!({"sandboxID": "sbx1"})),
        MockResponse::json(
            200,
            json!({"sandboxID": "sbx1", "endAt": "2026-12-09T00:00:00.000Z"}),
        ),
        MockResponse::bytes(204, "application/json", vec![]),
        MockResponse::bytes(204, "application/json", vec![]),
    ]);
    let timeout = run_cli(
        &["--json", "sandbox", "timeout", "sbx1", "0"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(timeout.status.success(), "{}", stderr(&timeout));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&timeout)).unwrap()["endAt"],
        "2026-12-09T00:00:00.000Z"
    );
    let paused = run_cli(
        &["--json", "sandbox", "pause", "sbx1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(paused.status.success(), "{}", stderr(&paused));
    let killed = run_cli(
        &["--json", "sandbox", "kill", "sbx1"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(killed.status.success(), "{}", stderr(&killed));
    let requests = server.requests();
    assert_eq!(requests[0].path, "/alpha/e2b/sandboxes/sbx1/connect");
    assert_eq!(requests[1].path, "/alpha/e2b/sandboxes/sbx1");
    assert_eq!(requests[2].path, "/alpha/e2b/sandboxes/sbx1/pause");
    assert_eq!(requests[3].method, "DELETE");

    let invalid_server = MockServer::start(vec![]);
    let invalid = run_cli(
        &["--json", "sandbox", "pause", "../account/keys"],
        &invalid_server,
        &home,
        Some("sk_test"),
    );
    assert!(!invalid.status.success());
    assert!(stderr(&invalid).contains("Expected a sandbox id"));
    assert!(invalid_server.requests().is_empty());
}

#[test]
fn mcp_install_status_and_remove_use_owned_json_entries() {
    let server = MockServer::start_with(|url| {
        vec![MockResponse::json(
            200,
            json!({"data": [{"id": "pollinations", "name": "Pollinations", "url": format!("{url}/mcp/pollinations")}]}),
        )]
    });
    let home = tempfile::tempdir().unwrap();
    let install = run_cli(
        &["--json", "mcp", "install", "cursor", "--all"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(install.status.success(), "{}", stderr(&install));
    let installed: Value = serde_json::from_str(&stdout(&install)).unwrap();
    assert_eq!(installed["installed"], json!(["pollinations"]));
    let config_path = home.path().join(".cursor/mcp.json");
    let config: Value =
        serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(
        config["mcpServers"]["pollinations"]["headers"]["Authorization"],
        "Bearer sk_test"
    );
    let status = run_cli(
        &["--json", "mcp", "status", "cursor"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(status.status.success(), "{}", stderr(&status));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&status)).unwrap()[0]["installed"],
        "pollinations"
    );
    let remove = run_cli(
        &["--json", "mcp", "remove", "cursor"],
        &server,
        &home,
        Some("sk_test"),
    );
    assert!(remove.status.success(), "{}", stderr(&remove));
    assert_eq!(
        serde_json::from_str::<Value>(&stdout(&remove)).unwrap()["removed"],
        json!(["pollinations"])
    );
    assert_eq!(server.requests().len(), 1);
}

#[test]
fn mcp_list_http_and_malformed_responses_fail_with_prefix() {
    let server = MockServer::start(vec![
        MockResponse::json(503, json!({"error": "down"})),
        MockResponse::bytes(200, "application/json", b"{not-json".to_vec()),
        MockResponse::json(200, json!({"data": {}})),
    ]);
    let home = tempfile::tempdir().unwrap();
    for _ in 0..3 {
        let output = run_cli(&["--json", "mcp", "list"], &server, &home, None);
        assert!(!output.status.success());
        assert!(stderr(&output).contains("Failed to fetch the MCP server catalog"));
    }
    assert_eq!(server.requests().len(), 3);
    assert!(!home.path().join(".pollinations").exists());
}
