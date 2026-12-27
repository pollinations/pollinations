use std::{future::Future, path::Path, pin::Pin, process::Command};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use clap::{Args, Subcommand};
use futures_util::{SinkExt, StreamExt};
use reqwest::Method;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

use crate::{
    account::{empty_request, json_request},
    config::Config,
    output::{print_object, print_table, OutputMode},
    require_key, string_field, CliError, CliResult,
};

pub const LEASE_SECONDS: u64 = 600;
pub const KEEP_SECONDS: u64 = i32::MAX as u64;
const E2B_PATH: &str = "/alpha/e2b";
const SSH_INCLUDE: &str = "Include ~/.pollinations/ssh/config";

#[derive(Args)]
pub struct SandboxArgs {
    #[command(subcommand)]
    command: SandboxCommand,
}

#[derive(Subcommand)]
enum SandboxCommand {
    /// Start a sandbox you can ssh into
    Create(SandboxCreateArgs),
    /// List your sandboxes
    List,
    /// Keep a sandbox running for at least a number of seconds
    Timeout(SandboxTimeoutArgs),
    /// Pause a sandbox while keeping its files and memory
    Pause { id: String },
    /// Show a sandbox's system log
    Logs { id: String },
    /// Delete sandboxes and their files
    Kill(SandboxKillArgs),
    /// Set up ssh to <sandbox-id>.polli
    #[command(name = "ssh-config")]
    SshConfig,
    /// ssh ProxyCommand for <sandbox-id>.polli
    #[command(hide = true)]
    Proxy(SandboxProxyArgs),
}

#[derive(Args)]
struct SandboxProxyArgs {
    host: String,
}

#[derive(Args)]
struct SandboxCreateArgs {
    /// Sandbox template
    #[arg(default_value = "pollinations")]
    template: String,
    /// Seconds to keep running without ssh; 0 never expires
    #[arg(long, value_parser = parse_timeout)]
    timeout: Option<u64>,
    /// Resume when a request reaches one of its ports while paused
    #[arg(long)]
    auto_resume: bool,
}

#[derive(Args)]
struct SandboxTimeoutArgs {
    id: String,
    /// Seconds from now, or 0 to never expire
    #[arg(value_parser = parse_timeout)]
    seconds: u64,
}

#[derive(Args)]
struct SandboxKillArgs {
    #[arg(required = true)]
    ids: Vec<String>,
}

fn parse_timeout(value: &str) -> Result<u64, String> {
    let seconds = value
        .parse::<u64>()
        .map_err(|_| "Give a whole number of seconds, or 0 to never expire.".to_string())?;
    Ok(seconds)
}

fn wire_timeout(seconds: u64) -> u64 {
    if seconds == 0 {
        KEEP_SECONDS
    } else {
        seconds
    }
}

fn sandbox_id(id: &str) -> CliResult<&str> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(CliError::new(format!(
            "Expected a sandbox id, got \"{id}\""
        )));
    }
    Ok(id)
}

/// Local SSH setup is injected so tests never invoke ssh-keygen or edit a
/// real home directory.
pub trait SshSetup {
    fn setup(&self, config: &Config) -> Result<(), String>;
}

#[derive(Debug, Default)]
pub struct SystemSshSetup;

impl SshSetup for SystemSshSetup {
    fn setup(&self, config: &Config) -> Result<(), String> {
        setup_ssh(config)
    }
}

pub type SandboxProxyFuture<'a> = Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

/// The proxy boundary is injectable so SSH can be tested without contacting a
/// sandbox. The system implementation only relays bytes; it never creates,
/// revokes, or rotates SSH credentials.
pub trait SandboxProxy {
    fn proxy<'a>(&'a self, config: &'a Config, host: &'a str) -> SandboxProxyFuture<'a>;
}

#[derive(Debug, Default)]
pub struct SystemSandboxProxy;

impl SandboxProxy for SystemSandboxProxy {
    fn proxy<'a>(&'a self, config: &'a Config, host: &'a str) -> SandboxProxyFuture<'a> {
        Box::pin(system_proxy(config, host))
    }
}

pub(crate) async fn sandbox(
    args: SandboxArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    sandbox_with_adapters(
        args,
        config,
        key_override,
        mode,
        &SystemSshSetup,
        &SystemSandboxProxy,
    )
    .await
}

#[allow(dead_code)]
pub(crate) async fn sandbox_with_ssh(
    args: SandboxArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
    ssh: &dyn SshSetup,
) -> CliResult<()> {
    sandbox_with_adapters(args, config, key_override, mode, ssh, &SystemSandboxProxy).await
}

pub(crate) async fn sandbox_with_adapters(
    args: SandboxArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
    ssh: &dyn SshSetup,
    proxy: &dyn SandboxProxy,
) -> CliResult<()> {
    match args.command {
        SandboxCommand::Create(args) => {
            let key = require_key(config, key_override)?;
            let timeout = args.timeout.unwrap_or(LEASE_SECONDS);
            let mut body = json!({
                "templateID": args.template,
                "timeout": wire_timeout(timeout),
                "autoPause": true,
            });
            if args.auto_resume {
                body["autoResume"] = json!({"enabled": true});
            }
            let connection = json_request(
                config,
                &key,
                Method::POST,
                &format!("{E2B_PATH}/sandboxes"),
                Some(body),
            )
            .await
            .map_err(|error| {
                CliError::new(format!("Failed to create sandbox: {}", error.message))
            })?;
            let id = string_field(&connection, "sandboxID")
                .ok_or_else(|| {
                    CliError::new("Failed to create sandbox: response missing sandboxID")
                })?
                .to_string();
            if let Err(error) = ssh.setup(config) {
                let mut result = json!({"id": id});
                if let Some(notice) = string_field(&connection, "notice") {
                    result["notice"] = json!(notice);
                }
                if mode == OutputMode::Json {
                    crate::emit_json(&result)?;
                } else {
                    print_object(&result);
                }
                return Err(CliError::new(format!(
                    "Sandbox {id} created, but failed to set up ssh: {error}"
                )));
            }
            let mut result = json!({"id": id, "ssh": format!("ssh {id}.polli")});
            if let Some(notice) = string_field(&connection, "notice") {
                result["notice"] = json!(notice);
            }
            if mode == OutputMode::Json {
                crate::emit_json(&result)
            } else {
                if timeout == 0 {
                    eprintln!("Sandbox {id} created. It runs until you pause or kill it.");
                } else {
                    eprintln!(
                        "Sandbox {id} created. It pauses after {} minutes without an ssh session; `--timeout 0` keeps it running.",
                        LEASE_SECONDS / 60
                    );
                }
                print_object(&result);
                Ok(())
            }
        }
        SandboxCommand::List => {
            let key = require_key(config, key_override)?;
            let value = json_request(
                config,
                &key,
                Method::GET,
                &format!("{E2B_PATH}/v2/sandboxes"),
                None,
            )
            .await
            .map_err(|error| {
                CliError::new(format!("Failed to list sandboxes: {}", error.message))
            })?;
            let sandboxes = value
                .as_array()
                .cloned()
                .or_else(|| value.get("data").and_then(Value::as_array).cloned())
                .ok_or_else(|| CliError::new("Failed to list sandboxes: expected an array"))?;
            if mode == OutputMode::Json {
                return crate::emit_json(&sandboxes);
            }
            if sandboxes.is_empty() {
                eprintln!("No results.");
                return Ok(());
            }
            let rows = sandboxes
                .iter()
                .map(|sandbox| {
                    let template = string_field(sandbox, "alias")
                        .or_else(|| string_field(sandbox, "templateID"))
                        .unwrap_or("-")
                        .to_string();
                    let size = format!(
                        "{} vCPU, {} MB",
                        sandbox.get("cpuCount").and_then(Value::as_u64).unwrap_or(0),
                        sandbox.get("memoryMB").and_then(Value::as_u64).unwrap_or(0)
                    );
                    let state = if sandbox.get("state").and_then(Value::as_str) == Some("running") {
                        format!(
                            "running until {}",
                            string_field(sandbox, "endAt").unwrap_or("-")
                        )
                    } else {
                        string_field(sandbox, "state").unwrap_or("-").to_string()
                    };
                    vec![
                        string_field(sandbox, "sandboxID")
                            .unwrap_or("-")
                            .to_string(),
                        sandbox
                            .get("metadata")
                            .and_then(|metadata| metadata.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("-")
                            .to_string(),
                        template,
                        size,
                        state,
                    ]
                })
                .collect::<Vec<_>>();
            print_table(&["id", "name", "template", "size", "state"], &rows);
            Ok(())
        }
        SandboxCommand::Timeout(args) => {
            let key = require_key(config, key_override)?;
            let id = sandbox_id(&args.id)?;
            let seconds = wire_timeout(args.seconds);
            json_request(
                config,
                &key,
                Method::POST,
                &format!("{E2B_PATH}/sandboxes/{id}/connect"),
                Some(json!({"timeout": seconds})),
            )
            .await
            .map_err(|error| {
                CliError::new(format!(
                    "Failed to set the timeout of sandbox {id}: {}",
                    error.message
                ))
            })?;
            let sandbox = json_request(
                config,
                &key,
                Method::GET,
                &format!("{E2B_PATH}/sandboxes/{id}"),
                None,
            )
            .await
            .map_err(|error| {
                CliError::new(format!(
                    "Failed to set the timeout of sandbox {id}: {}",
                    error.message
                ))
            })?;
            let end_at = string_field(&sandbox, "endAt").unwrap_or("-");
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"id": id, "endAt": end_at}))
            } else {
                if args.seconds == 0 {
                    eprintln!("Sandbox {id} runs until you pause or kill it.");
                } else {
                    eprintln!("Sandbox {id} runs until {end_at}, then pauses.");
                }
                Ok(())
            }
        }
        SandboxCommand::Pause { id } => {
            let key = require_key(config, key_override)?;
            let id = sandbox_id(&id)?;
            empty_request(
                config,
                &key,
                Method::POST,
                &format!("{E2B_PATH}/sandboxes/{id}/pause"),
            )
            .await
            .map_err(|error| {
                CliError::new(format!("Failed to pause sandbox {id}: {}", error.message))
            })?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"id": id}))
            } else {
                eprintln!(
                    "Sandbox {id} paused. Resume it with `ssh {id}.polli` or `polli sandbox timeout {id} <seconds>`."
                );
                Ok(())
            }
        }
        SandboxCommand::Logs { id } => {
            let key = require_key(config, key_override)?;
            let id = sandbox_id(&id)?;
            let value = json_request(
                config,
                &key,
                Method::GET,
                &format!("{E2B_PATH}/sandboxes/{id}/logs"),
                None,
            )
            .await
            .map_err(|error| {
                CliError::new(format!(
                    "Failed to get the logs of sandbox {id}: {}",
                    error.message
                ))
            })?;
            let entries = value
                .get("logEntries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|entry| entry.get("level").and_then(Value::as_str) != Some("debug"))
                .collect::<Vec<_>>();
            if mode == OutputMode::Json {
                return crate::emit_json(&entries);
            }
            for entry in entries {
                let level = string_field(&entry, "level").unwrap_or("").to_uppercase();
                let message = string_field(&entry, "message").unwrap_or("");
                let mut line = format!(
                    "{} {level} {message}",
                    string_field(&entry, "timestamp").unwrap_or("-")
                );
                if let Some(fields) = entry.get("fields").and_then(Value::as_object) {
                    for (key, value) in fields {
                        if matches!(
                            key.as_str(),
                            "edge_trace_id" | "trace_id" | "span_id" | "source_type"
                        ) {
                            continue;
                        }
                        let value = value
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| value.to_string());
                        if value.chars().any(char::is_whitespace) {
                            line.push_str(&format!(
                                " {key}={}",
                                serde_json::to_string(&value).unwrap_or_default()
                            ));
                        } else {
                            line.push_str(&format!(" {key}={value}"));
                        }
                    }
                }
                println!("{line}");
            }
            Ok(())
        }
        SandboxCommand::Kill(args) => {
            let key = require_key(config, key_override)?;
            let ids = args.ids;
            for id in &ids {
                sandbox_id(id)?;
            }
            for id in &ids {
                empty_request(
                    config,
                    &key,
                    Method::DELETE,
                    &format!("{E2B_PATH}/sandboxes/{id}"),
                )
                .await
                .map_err(|error| {
                    CliError::new(format!("Failed to kill sandboxes: {}", error.message))
                })?;
                if mode != OutputMode::Json {
                    eprintln!("Sandbox {id} killed.");
                }
            }
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"ids": ids}))
            } else {
                Ok(())
            }
        }
        SandboxCommand::Proxy(args) => {
            let key = require_key(config, key_override)?;
            let mut proxy_config = config.clone();
            proxy_config.env_api_key = Some(key);
            proxy
                .proxy(&proxy_config, &args.host)
                .await
                .map_err(|error| {
                    CliError::new(format!("Could not reach sandbox {}: {error}", args.host))
                })?;
            Ok(())
        }
        SandboxCommand::SshConfig => {
            ssh.setup(config)
                .map_err(|error| CliError::new(format!("Failed to set up ssh: {error}")))?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"configured": true}))
            } else {
                eprintln!("ssh, scp and rsync now reach <sandbox-id>.polli");
                Ok(())
            }
        }
    }
}

pub const SSH_PORT: u16 = 8022;
const ENVD_PORT: u16 = 49983;

/// Strip the optional quotes emitted by OpenSSH on Windows and validate the
/// identifier before it is interpolated into any URL.
pub fn sandbox_host_id(host: &str) -> CliResult<String> {
    let host = host
        .strip_prefix('\'')
        .and_then(|host| host.strip_suffix('\''))
        .unwrap_or(host);
    let id = host.strip_suffix(".polli").unwrap_or(host);
    sandbox_id(id).map(str::to_string)
}

/// Derive the provider-specific port URL without constructing it from user
/// input. Azure uses `<id>--<port>.<domain>`; other providers use
/// `<port>-<id>.<domain>`.
pub fn sandbox_url(connection: &Value, port: u16, scheme: &str) -> String {
    let id = string_field(connection, "sandboxID").unwrap_or("");
    let domain = string_field(connection, "domain")
        .filter(|domain| !domain.is_empty())
        .unwrap_or("e2b.app");
    if domain.ends_with(".adcproxy.io") {
        format!("{scheme}://{id}--{port}.{domain}")
    } else {
        format!("{scheme}://{port}-{id}.{domain}")
    }
}

/// Connect's JSON RPC uses a one-byte flags field followed by a big-endian
/// length and a JSON payload.
pub fn envd_frame(message: &Value) -> Result<Vec<u8>, String> {
    let payload = serde_json::to_vec(message).map_err(|error| error.to_string())?;
    let length =
        u32::try_from(payload.len()).map_err(|_| "envd message is too large".to_string())?;
    let mut frame = Vec::with_capacity(payload.len() + 5);
    frame.push(0);
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Decode envd's length-prefixed process events. Output is returned as UTF-8
/// lossy text and the optional process exit code is retained for the caller.
pub fn decode_envd_response(body: &[u8]) -> Result<(String, Option<i64>), String> {
    let mut output = String::new();
    let mut exit_code = None;
    let mut at = 0;
    while at + 5 <= body.len() {
        let flags = body[at];
        let length =
            u32::from_be_bytes([body[at + 1], body[at + 2], body[at + 3], body[at + 4]]) as usize;
        let end = at + 5 + length;
        if end > body.len() {
            return Err("Truncated envd response frame".to_string());
        }
        let message: Value = serde_json::from_slice(&body[at + 5..end])
            .map_err(|error| format!("Invalid envd JSON frame: {error}"))?;
        if flags & 2 != 0 {
            if let Some(error) = message.get("error") {
                return Err(format!(
                    "envd: {}",
                    string_field(error, "message").unwrap_or("process failed")
                ));
            }
        }
        let event = message.get("event").cloned().unwrap_or_else(|| json!({}));
        for stream in ["stdout", "stderr"] {
            if let Some(data) = event
                .get("data")
                .and_then(|data| data.get(stream))
                .and_then(Value::as_str)
            {
                let decoded = BASE64.decode(data).map_err(|error| error.to_string())?;
                output.push_str(&String::from_utf8_lossy(&decoded));
            }
        }
        if let Some(end) = event.get("end") {
            exit_code = Some(end.get("exitCode").and_then(Value::as_i64).unwrap_or(0));
        }
        at = end;
    }
    if at != body.len() {
        return Err("Truncated envd response header".to_string());
    }
    Ok((output, exit_code))
}

/// This script starts the SSH/WebSocket services but deliberately does not
/// edit authorized_keys or any other credential store. Enrollment of a new
/// public key is an external credential operation and is not performed here.
pub const NON_CREDENTIAL_SSH_BOOTSTRAP: &str = r#"set -e
if [ ! -x /usr/sbin/sshd ] || ! command -v rsync >/dev/null; then
    command -v apt-get >/dev/null || { echo 'polli ssh needs a Debian-based template' >&2; exit 1; }
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-upgrade openssh-server rsync >/dev/null
fi
if [ ! -x /usr/local/bin/websocat ]; then
    curl -fsSL -o /tmp/websocat https://github.com/vi/websocat/releases/download/v1.14.1/websocat.x86_64-unknown-linux-musl
    echo '66f8dd3a0394761556339117f8bb5123bddefd44e087af2a72ec22b0bd08d514  /tmp/websocat' | sha256sum -c --quiet
    install -m 755 /tmp/websocat /usr/local/bin/websocat
fi
mkdir -p /run/sshd
if [ -d /run/systemd/system ]; then
    systemctl start ssh
elif [ -s /run/sshd.pid ] && kill -0 "$(cat /run/sshd.pid)" 2>/dev/null; then
    kill -HUP "$(cat /run/sshd.pid)"
else
    /usr/sbin/sshd
fi
if ! { [ -s /run/polli-ws.pid ] && kill -0 "$(cat /run/polli-ws.pid)" 2>/dev/null; }; then
    setsid nohup sh -c 'while :; do taskset -c 0 websocat -b -E "ws-l:0.0.0.0:8022" tcp:127.0.0.1:22; sleep 1; done' >/dev/null 2>&1 </dev/null &
    echo $! > /run/polli-ws.pid
fi
"#;

fn envd_exit_error(output: &str, exit_code: Option<i64>) -> Option<String> {
    if exit_code == Some(0) {
        return None;
    }
    Some(format!(
        "setup exited with {}: {}",
        exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "unknown".to_string()),
        output.trim()
    ))
}

pub async fn run_envd_bootstrap(
    client: &reqwest::Client,
    connection: &Value,
    script: &str,
    envs: &[(String, String)],
) -> Result<(), String> {
    let url = format!(
        "{}/process.Process/Start",
        sandbox_url(connection, ENVD_PORT, "https")
    );
    let envs = envs
        .iter()
        .map(|(name, value)| (name.clone(), json!(value)))
        .collect::<serde_json::Map<String, Value>>();
    let request = json!({"process": {"cmd": "/bin/bash", "args": ["-c", script], "envs": envs}});
    let mut request_builder = client
        .post(url)
        .header("content-type", "application/connect+json")
        .header("authorization", format!("Basic {}", BASE64.encode("root:")))
        .body(envd_frame(&request)?);
    if let Some(token) = string_field(connection, "envdAccessToken") {
        request_builder = request_builder.header("x-access-token", token);
    }
    let response = request_builder
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let body = response.bytes().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "envd {status}: {}",
            String::from_utf8_lossy(&body).trim()
        ));
    }
    let (output, exit_code) = decode_envd_response(&body)?;
    if let Some(error) = envd_exit_error(&output, exit_code) {
        return Err(error);
    }
    Ok(())
}

/// Relay stdin/stdout to the sandbox's SSH WebSocket. No network endpoint is
/// contacted until this function is explicitly called by the proxy command.
pub async fn relay_websocket(connection: &Value) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let url = sandbox_url(connection, SSH_PORT, "wss");
    let mut request = url
        .into_client_request()
        .map_err(|error| error.to_string())?;
    if let Some(token) = string_field(connection, "trafficAccessToken") {
        let value = token
            .parse()
            .map_err(|_| "Invalid sandbox traffic access token".to_string())?;
        request
            .headers_mut()
            .insert("e2b-traffic-access-token", value);
    }
    let (socket, _) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(|_| "WebSocket to the sandbox failed".to_string())?;
    let (mut sink, mut stream) = socket.split();
    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut input = [0_u8; 16 * 1024];
    loop {
        tokio::select! {
            read = stdin.read(&mut input) => {
                let count = read.map_err(|error| error.to_string())?;
                if count == 0 {
                    let _ = sink.send(Message::Close(None)).await;
                    return Ok(());
                }
                sink.send(Message::Binary(input[..count].to_vec()))
                    .await
                    .map_err(|error| error.to_string())?;
            }
            message = stream.next() => {
                match message {
                    Some(Ok(Message::Binary(bytes))) => {
                        stdout.write_all(&bytes).await.map_err(|error| error.to_string())?;
                        stdout.flush().await.map_err(|error| error.to_string())?;
                    }
                    Some(Ok(Message::Text(text))) => {
                        stdout.write_all(text.as_bytes()).await.map_err(|error| error.to_string())?;
                        stdout.flush().await.map_err(|error| error.to_string())?;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        sink.send(Message::Pong(payload)).await.map_err(|error| error.to_string())?;
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(_)) => {}
                    Some(Err(error)) => return Err(error.to_string()),
                }
            }
        }
    }
}

async fn system_proxy(config: &Config, host: &str) -> Result<(), String> {
    let id = sandbox_host_id(host).map_err(|error| error.message)?;
    let key = config
        .resolve_api_key(None)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| "No API key configured".to_string())?;
    let connection = json_request(
        config,
        &key,
        Method::POST,
        &format!("{E2B_PATH}/sandboxes/{id}/connect"),
        Some(json!({"timeout": LEASE_SECONDS})),
    )
    .await
    .map_err(|error| error.message)?;
    // The public key is read only to make a missing local enrollment visible;
    // this path never writes it to the sandbox.
    let public_key_path = config.config_dir.join("ssh/id_ed25519.pub");
    if !public_key_path.exists() {
        return Err(
            "Local SSH public key is missing; run `polli sandbox ssh-config` first".to_string(),
        );
    }
    let client = reqwest::Client::new();
    run_envd_bootstrap(
        &client,
        &connection,
        NON_CREDENTIAL_SSH_BOOTSTRAP,
        &[("POLLI_SSH_PORT".to_string(), SSH_PORT.to_string())],
    )
    .await?;
    let renew_config = config.clone();
    let renew_key = key.clone();
    let renew_id = id.clone();
    let renewal = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            if json_request(
                &renew_config,
                &renew_key,
                Method::POST,
                &format!("{E2B_PATH}/sandboxes/{renew_id}/connect"),
                Some(json!({"timeout": LEASE_SECONDS})),
            )
            .await
            .is_err()
            {
                eprintln!("polli: lease renewal failed");
            }
        }
    });
    let result = relay_websocket(&connection).await;
    renewal.abort();
    result
}

fn home_dir(config: &Config) -> &Path {
    config
        .config_dir
        .parent()
        .unwrap_or(config.config_dir.as_path())
}

pub(crate) fn has_ssh_include(current: &str) -> bool {
    current.lines().any(|line| line == SSH_INCLUDE)
}

fn setup_ssh(config: &Config) -> Result<(), String> {
    let home = home_dir(config);
    let ssh_dir = config.config_dir.join("ssh");
    std::fs::create_dir_all(&ssh_dir).map_err(|error| error.to_string())?;
    set_private(&ssh_dir)?;
    let key = ssh_dir.join("id_ed25519");
    if !key.exists() {
        let status = Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "polli-sandbox", "-f"])
            .arg(&key)
            .status()
            .map_err(|error| format!("Could not start ssh-keygen: {error}"))?;
        if !status.success() {
            return Err(format!("ssh-keygen exited with {status}"));
        }
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let polli = format!("\"{}\"", executable.display());
    let config_path = ssh_dir.join("config");
    let mut lines = vec![
        "# Written by `polli sandbox ssh-config`.".to_string(),
        "Host *.polli \"!*'*\" !*!*".to_string(),
        "    User user".to_string(),
        format!("    IdentityFile \"{}\"", key.display()),
        "    IdentitiesOnly yes".to_string(),
        format!(
            "    UserKnownHostsFile \"{}\"",
            ssh_dir.join("known_hosts").display()
        ),
        "    StrictHostKeyChecking accept-new".to_string(),
        "    ServerAliveInterval 30".to_string(),
        format!("    ProxyCommand {polli} sandbox proxy -- '%h'"),
    ];
    if cfg!(not(windows)) {
        lines.extend([
            "    ControlMaster auto".to_string(),
            format!(
                "    ControlPath \"{}\"",
                home.join(".ssh/polli-%C").display()
            ),
            "    ControlPersist 10m".to_string(),
        ]);
    }
    lines.push(String::new());
    std::fs::write(&config_path, lines.join("\n")).map_err(|error| error.to_string())?;

    let user_config = home.join(".ssh/config");
    let current = std::fs::read_to_string(&user_config).unwrap_or_default();
    if !has_ssh_include(&current) {
        if let Some(parent) = user_config.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            set_private(parent)?;
        }
        std::fs::write(&user_config, format!("{SSH_INCLUDE}\n\n{current}"))
            .map_err(|error| error.to_string())?;
        set_private_file(&user_config)?;
    }
    Ok(())
}

#[cfg(unix)]
fn set_private(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn set_private(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn set_private_file(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn set_private_file(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeout_and_id_validation_are_safe() {
        assert_eq!(wire_timeout(0), KEEP_SECONDS);
        assert_eq!(wire_timeout(60), 60);
        assert!(parse_timeout("1.5").is_err());
        assert!(sandbox_id("../account/keys").is_err());
        assert!(sandbox_id("sbx1?x=2").is_err());
        assert_eq!(sandbox_id("sbx-1").unwrap(), "sbx-1");
    }

    #[test]
    fn proxy_urls_and_envd_frames_are_validated() {
        assert_eq!(sandbox_host_id("'box1.polli'").unwrap(), "box1");
        assert!(sandbox_host_id("../box.polli").is_err());
        let connection = json!({"sandboxID": "box1", "domain": "example.com"});
        assert_eq!(
            sandbox_url(&connection, SSH_PORT, "wss"),
            "wss://8022-box1.example.com"
        );
        let azure = json!({"sandboxID": "uuid", "domain": "sandbox.adcproxy.io"});
        assert_eq!(
            sandbox_url(&azure, 8022, "wss"),
            "wss://uuid--8022.sandbox.adcproxy.io"
        );
        let frame = envd_frame(&json!({"process": {"cmd": "true"}})).unwrap();
        assert_eq!(frame[0], 0);
        let (output, exit) = decode_envd_response(&frame).unwrap();
        assert!(output.is_empty());
        assert_eq!(exit, None);
        assert!(!NON_CREDENTIAL_SSH_BOOTSTRAP.contains("authorized_keys"));
    }

    #[test]
    fn envd_requires_an_explicit_success_exit() {
        assert!(envd_exit_error("", None).is_some());
        assert!(envd_exit_error("failed", Some(1))
            .unwrap()
            .contains("failed"));
        assert!(envd_exit_error("", Some(0)).is_none());
    }

    #[tokio::test]
    async fn proxy_adapter_is_injectable_without_network_access() {
        struct RecordingProxy {
            hosts: std::sync::Mutex<Vec<String>>,
        }
        impl SandboxProxy for RecordingProxy {
            fn proxy<'a>(&'a self, _config: &'a Config, host: &'a str) -> SandboxProxyFuture<'a> {
                self.hosts.lock().unwrap().push(host.to_string());
                Box::pin(async { Ok(()) })
            }
        }
        struct NoSsh;
        impl SshSetup for NoSsh {
            fn setup(&self, _config: &Config) -> Result<(), String> {
                Ok(())
            }
        }
        let config = Config {
            environment: "test".to_string(),
            base_url: "https://gen.pollinations.ai".to_string(),
            enter_url: "https://enter.pollinations.ai".to_string(),
            media_url: "https://media.pollinations.ai".to_string(),
            config_dir: std::env::temp_dir().join("polli-test-config"),
            credentials_file: std::env::temp_dir().join("polli-test-credentials"),
            env_api_key: Some("sk_test".to_string()),
            login_client_id: None,
        };
        let proxy = RecordingProxy {
            hosts: std::sync::Mutex::new(Vec::new()),
        };
        sandbox_with_adapters(
            SandboxArgs {
                command: SandboxCommand::Proxy(SandboxProxyArgs {
                    host: "box1.polli".to_string(),
                }),
            },
            &config,
            None,
            OutputMode::Json,
            &NoSsh,
            &proxy,
        )
        .await
        .unwrap();
        assert_eq!(proxy.hosts.lock().unwrap().as_slice(), &["box1.polli"]);
    }

    #[test]
    fn ssh_include_recognizes_crlf_and_does_not_duplicate() {
        assert!(has_ssh_include(&format!("Host old\r\n{SSH_INCLUDE}\r\n")));
        assert!(!has_ssh_include("Host old\n"));
    }
}
