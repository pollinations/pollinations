use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use clap::Args;
use reqwest::Method;
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

use crate::{
    account::json_request, config::Config, get_json, output::OutputMode, CliError, CliResult,
};

#[derive(Args)]
pub struct AcpArgs {
    /// Agent to start with; the editor can switch models
    agent: Option<String>,
}

pub type AcpFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;
pub const MAX_ROUNDS: usize = 20;

/// Network responses are injected so ACP contract tests use no real API.
pub trait AcpBackend: Sync {
    fn authenticated(&self) -> bool;
    fn list_agents(&self) -> AcpFuture<'_, Vec<Value>>;
    fn respond(&self, model: &str, input: Value) -> AcpFuture<'_, Value>;

    /// Streaming is optional for compatibility with existing injected
    /// backends. The default turns a non-streaming response into the same
    /// response events consumed by the prompt engine.
    fn respond_stream(
        &self,
        model: &str,
        input: Value,
        _tools: Vec<Value>,
    ) -> AcpFuture<'_, Vec<Value>> {
        let model = model.to_string();
        Box::pin(async move {
            let response = self.respond(&model, input).await?;
            Ok(response_events(response))
        })
    }
}

struct HttpAcpBackend {
    config: Config,
    key: String,
}

impl HttpAcpBackend {
    fn new(config: &Config, key_override: Option<&str>) -> Self {
        Self {
            config: config.clone(),
            key: config.resolve_api_key(key_override).unwrap_or_default(),
        }
    }
}

impl AcpBackend for HttpAcpBackend {
    fn authenticated(&self) -> bool {
        !self.key.is_empty()
    }

    fn list_agents(&self) -> AcpFuture<'_, Vec<Value>> {
        let config = self.config.clone();
        let key = self.key.clone();
        Box::pin(async move {
            let value = get_json(
                &reqwest::Client::new(),
                &config.base_url,
                "/v1/models?agent=true",
                Some(&key),
            )
            .await
            .map_err(|error| error.message)?;
            value
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .or_else(|| value.as_array().cloned())
                .ok_or_else(|| "Invalid agent list response".to_string())
        })
    }

    fn respond(&self, model: &str, input: Value) -> AcpFuture<'_, Value> {
        let config = self.config.clone();
        let key = self.key.clone();
        let model = model.to_string();
        Box::pin(async move {
            json_request(
                &config,
                &key,
                Method::POST,
                "/v1/responses",
                Some(json!({"model": model, "input": input, "stream": false})),
            )
            .await
            .map_err(|error| error.message)
        })
    }

    fn respond_stream(
        &self,
        model: &str,
        input: Value,
        tools: Vec<Value>,
    ) -> AcpFuture<'_, Vec<Value>> {
        let config = self.config.clone();
        let key = self.key.clone();
        let model = model.to_string();
        Box::pin(async move {
            let mut body = json!({"model": model, "input": input, "stream": true});
            if !tools.is_empty() {
                body["tools"] = json!(tools);
            }
            let response = reqwest::Client::new()
                .post(format!(
                    "{}/v1/responses",
                    config.base_url.trim_end_matches('/')
                ))
                .bearer_auth(key)
                .json(&body)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            let status = response.status();
            let text = response.text().await.map_err(|error| error.to_string())?;
            if !status.is_success() {
                return Err(format!("Responses request failed ({status}): {text}"));
            }
            let events = parse_sse(&text)?;
            if events.is_empty() && !text.trim().is_empty() {
                let response: Value =
                    serde_json::from_str(&text).map_err(|error| error.to_string())?;
                return Ok(response_events(response));
            }
            Ok(events)
        })
    }
}

/// Parse SSE data fields without depending on a browser or a second async
/// runtime. Both LF and CRLF input are accepted.
pub fn parse_sse(text: &str) -> Result<Vec<Value>, String> {
    let normalized = text.replace("\r\n", "\n");
    let mut events = Vec::new();
    for block in normalized.split("\n\n") {
        let mut data = String::new();
        for line in block.lines() {
            if let Some(value) = line.trim_start().strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(value.trim_start());
            }
        }
        if data.is_empty() || data.trim() == "[DONE]" {
            continue;
        }
        let value: Value = serde_json::from_str(data.trim())
            .map_err(|error| format!("Invalid SSE JSON: {error}"))?;
        events.push(value);
    }
    Ok(events)
}

fn response_events(response: Value) -> Vec<Value> {
    let mut events = Vec::new();
    if let Some(output) = response.get("output").and_then(Value::as_array) {
        for item in output {
            events.push(json!({"type": "response.output_item.done", "output_item": item}));
        }
    }
    let text = response_text(&response);
    if !text.is_empty() {
        events.push(json!({"type": "response.output_text.delta", "delta": text}));
    }
    events.push(json!({"type": "response.completed", "response": response}));
    events
}

#[derive(Debug, Clone)]
struct EditorTool {
    connection: String,
    name: String,
    source_name: String,
    definition: Value,
}

#[derive(Debug, Clone)]
struct Session {
    agent: String,
    agents: Vec<Value>,
    history: Vec<Value>,
    tools: HashMap<String, EditorTool>,
    connections: Vec<String>,
    always_allowed: HashSet<String>,
}

/// Editor-side MCP transport. Implementations may use HTTP, stdio, or a mock;
/// the ACP engine only depends on this contract.
pub trait EditorMcp: Send + Sync {
    fn connect(&self, server: Value, cwd: String) -> AcpFuture<'_, String>;
    fn list_tools(&self, connection: String) -> AcpFuture<'_, Vec<Value>>;
    fn call_tool(&self, connection: String, tool: String, arguments: Value)
        -> AcpFuture<'_, Value>;
    fn close(&self, _connection: String) -> AcpFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// ACP client requests (principally permission requests) are routed by the
/// NDJSON transport while the prompt is in flight.
pub trait AcpClient: Send + Sync {
    fn request(&self, method: String, params: Value) -> AcpFuture<'_, Value>;
    #[allow(dead_code)]
    fn notify(&self, _message: Value) -> Result<(), String> {
        Ok(())
    }
}

struct HttpEditorMcp {
    client: reqwest::Client,
    next_id: AtomicU64,
    initialized: Mutex<HashSet<String>>,
    headers: Mutex<HashMap<String, reqwest::header::HeaderMap>>,
}

impl HttpEditorMcp {
    fn new() -> Self {
        Self {
            client: reqwest::Client::new(),
            next_id: AtomicU64::new(1),
            initialized: Mutex::new(HashSet::new()),
            headers: Mutex::new(HashMap::new()),
        }
    }

    async fn ensure_initialized(&self, url: &str) -> Result<(), String> {
        if self
            .initialized
            .lock()
            .map_err(|error| error.to_string())?
            .contains(url)
        {
            return Ok(());
        }
        self.rpc(
            url,
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "polli", "version": env!("CARGO_PKG_VERSION")}
            }),
        )
        .await?;
        self.initialized
            .lock()
            .map_err(|error| error.to_string())?
            .insert(url.to_string());
        Ok(())
    }

    async fn rpc(&self, url: &str, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let headers = self
            .headers
            .lock()
            .map_err(|error| error.to_string())?
            .get(url)
            .cloned();
        let mut request = self
            .client
            .post(url)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .json(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        if let Some(headers) = headers {
            request = request.headers(headers);
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        let status = response.status();
        let response_headers = response.headers().clone();
        let content_type = response_headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let text = response.text().await.map_err(|error| error.to_string())?;
        let value: Value = if content_type.contains("text/event-stream") {
            parse_sse(&text)?
                .into_iter()
                .rev()
                .find(|event| event.get("result").is_some() || event.get("error").is_some())
                .ok_or_else(|| "MCP SSE response did not contain a JSON-RPC result".to_string())?
        } else {
            serde_json::from_str(&text).map_err(|error| error.to_string())?
        };
        if !status.is_success() {
            return Err(format!("MCP HTTP {status}: {value}"));
        }
        if method == "initialize" {
            let mut headers = self.headers.lock().map_err(|error| error.to_string())?;
            let headers = headers.entry(url.to_string()).or_default();
            if let Some(session) = response_headers.get("mcp-session-id") {
                headers.insert("mcp-session-id", session.clone());
            }
            if let Some(version) = response_headers.get("mcp-protocol-version") {
                headers.insert("mcp-protocol-version", version.clone());
            }
        }
        if let Some(error) = value.get("error") {
            return Err(error.to_string());
        }
        Ok(value.get("result").cloned().unwrap_or(value))
    }
}

impl EditorMcp for HttpEditorMcp {
    fn connect(&self, server: Value, _cwd: String) -> AcpFuture<'_, String> {
        Box::pin(async move {
            let url = server
                .get("url")
                .and_then(Value::as_str)
                .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
                .ok_or_else(|| {
                    "Only HTTP MCP servers are supported by the native adapter".to_string()
                })?
                .to_string();
            let mut headers = reqwest::header::HeaderMap::new();
            for (name, value) in name_value_pairs(server.get("headers")) {
                let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                    .map_err(|error| error.to_string())?;
                let value = reqwest::header::HeaderValue::from_str(&value)
                    .map_err(|error| error.to_string())?;
                headers.insert(name, value);
            }
            self.headers
                .lock()
                .map_err(|error| error.to_string())?
                .insert(url.clone(), headers);
            self.ensure_initialized(&url).await?;
            Ok(url)
        })
    }

    fn list_tools(&self, connection: String) -> AcpFuture<'_, Vec<Value>> {
        Box::pin(async move {
            self.ensure_initialized(&connection).await?;
            let result = self.rpc(&connection, "tools/list", json!({})).await?;
            Ok(result
                .get("tools")
                .and_then(Value::as_array)
                .cloned()
                .or_else(|| result.as_array().cloned())
                .unwrap_or_default())
        })
    }

    fn call_tool(
        &self,
        connection: String,
        tool: String,
        arguments: Value,
    ) -> AcpFuture<'_, Value> {
        Box::pin(async move {
            self.ensure_initialized(&connection).await?;
            self.rpc(
                &connection,
                "tools/call",
                json!({"name": tool, "arguments": arguments}),
            )
            .await
        })
    }
}

struct RouterEditorMcp {
    http: HttpEditorMcp,
    process: crate::acp_process::ProcessEditorMcp,
}

impl RouterEditorMcp {
    fn new() -> Self {
        Self {
            http: HttpEditorMcp::new(),
            process: crate::acp_process::ProcessEditorMcp::new(),
        }
    }

    fn parts(connection: &str) -> Result<(&str, &str), String> {
        connection
            .split_once(':')
            .ok_or_else(|| format!("Unknown MCP connection: {connection}"))
    }
}

impl EditorMcp for RouterEditorMcp {
    fn connect(&self, server: Value, cwd: String) -> AcpFuture<'_, String> {
        Box::pin(async move {
            if server.get("type").and_then(Value::as_str) == Some("sse") {
                return Err("SSE transport is not supported".to_string());
            }
            if server.get("url").and_then(Value::as_str).is_some() {
                let connection = self.http.connect(server, cwd).await?;
                Ok(format!("http:{connection}"))
            } else {
                let connection = self.process.connect(server, cwd).await?;
                Ok(format!("stdio:{connection}"))
            }
        })
    }

    fn list_tools(&self, connection: String) -> AcpFuture<'_, Vec<Value>> {
        Box::pin(async move {
            let (kind, id) = Self::parts(&connection)?;
            match kind {
                "http" => self.http.list_tools(id.to_string()).await,
                "stdio" => self.process.list_tools(id.to_string()).await,
                _ => Err(format!("Unknown MCP transport: {kind}")),
            }
        })
    }

    fn call_tool(
        &self,
        connection: String,
        tool: String,
        arguments: Value,
    ) -> AcpFuture<'_, Value> {
        Box::pin(async move {
            let (kind, id) = Self::parts(&connection)?;
            match kind {
                "http" => self.http.call_tool(id.to_string(), tool, arguments).await,
                "stdio" => {
                    self.process
                        .call_tool(id.to_string(), tool, arguments)
                        .await
                }
                _ => Err(format!("Unknown MCP transport: {kind}")),
            }
        })
    }

    fn close(&self, connection: String) -> AcpFuture<'_, ()> {
        Box::pin(async move {
            let (kind, id) = Self::parts(&connection)?;
            match kind {
                "http" => Ok(()),
                "stdio" => self.process.close(id.to_string()).await,
                _ => Err(format!("Unknown MCP transport: {kind}")),
            }
        })
    }
}

struct CancelToken {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

impl CancelToken {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
        self.notify.notify_one();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    async fn wait(&self) {
        let notified = self.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

#[derive(Clone, Default)]
struct CancelRegistry {
    inner: Arc<Mutex<HashMap<String, Arc<CancelToken>>>>,
}

impl CancelRegistry {
    fn insert(&self, id: String, token: Arc<CancelToken>) {
        if let Ok(mut tokens) = self.inner.lock() {
            tokens.insert(id, token);
        }
    }

    fn remove(&self, id: &str) {
        if let Ok(mut tokens) = self.inner.lock() {
            tokens.remove(id);
        }
    }

    fn get(&self, id: &str) -> Option<Arc<CancelToken>> {
        self.inner.lock().ok()?.get(id).cloned()
    }

    fn cancel(&self, id: &str) {
        if let Some(token) = self.get(id) {
            token.cancel();
        }
    }
}

struct AcpServer<'a> {
    backend: &'a dyn AcpBackend,
    default_agent: Option<String>,
    sessions: HashMap<String, Session>,
    next_id: u64,
    mcp: Option<Arc<dyn EditorMcp>>,
    client: Option<Arc<dyn AcpClient>>,
    cancellations: CancelRegistry,
}

impl<'a> AcpServer<'a> {
    fn new(backend: &'a dyn AcpBackend, default_agent: Option<String>) -> Self {
        Self {
            backend,
            default_agent,
            sessions: HashMap::new(),
            next_id: 0,
            mcp: None,
            client: None,
            cancellations: CancelRegistry::default(),
        }
    }

    #[allow(dead_code)]
    fn with_adapters(
        backend: &'a dyn AcpBackend,
        default_agent: Option<String>,
        mcp: Arc<dyn EditorMcp>,
        client: Arc<dyn AcpClient>,
    ) -> Self {
        let mut server = Self::new(backend, default_agent);
        server.mcp = Some(mcp);
        server.client = Some(client);
        server
    }

    fn session_id(&mut self) -> String {
        self.next_id += 1;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("session-{nonce}-{}", self.next_id)
    }

    async fn dispatch(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<(Value, Vec<Value>), String> {
        match method {
            "initialize" => Ok((
                json!({
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "promptCapabilities": {"image": true, "embeddedContext": true},
                        "sessionCapabilities": {"close": {}}
                    },
                    "authMethods": [{
                        "id": "pollinations-login",
                        "name": "Sign in to Pollinations",
                        "description": "Approve a key in your browser, or set POLLINATIONS_API_KEY."
                    }],
                    "agentInfo": {"name": "polli", "title": "Pollinations", "version": env!("CARGO_PKG_VERSION")}
                }),
                Vec::new(),
            )),
            "authenticate" => {
                if self.backend.authenticated() {
                    Ok((json!({}), Vec::new()))
                } else {
                    Err("Sign-in failed. Run polli auth login in a terminal, or set POLLINATIONS_API_KEY.".to_string())
                }
            }
            "session/new" => {
                if !self.backend.authenticated() {
                    return Err("Authentication required".to_string());
                }
                let mut agents = self.backend.list_agents().await?;
                let selected = self
                    .default_agent
                    .clone()
                    .or_else(|| {
                        agents
                            .first()
                            .and_then(|agent| agent.get("id"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .ok_or_else(|| "No agents found".to_string())?;
                if !agents
                    .iter()
                    .any(|agent| agent.get("id").and_then(Value::as_str) == Some(selected.as_str()))
                {
                    agents.insert(0, json!({"id": selected}));
                }
                let id = self.session_id();
                self.cancellations
                    .insert(id.clone(), Arc::new(CancelToken::new()));
                let mut session = Session {
                    agent: selected,
                    agents,
                    history: Vec::new(),
                    tools: HashMap::new(),
                    connections: Vec::new(),
                    always_allowed: HashSet::new(),
                };
                if let Some(mcp) = self.mcp.clone() {
                    for (name, server) in mcp_servers(params.get("mcpServers")) {
                        let connection = match mcp
                            .connect(
                                server,
                                std::env::current_dir()
                                    .unwrap_or_default()
                                    .to_string_lossy()
                                    .to_string(),
                            )
                            .await
                        {
                            Ok(connection) => connection,
                            Err(error) => {
                                eprintln!("MCP server {name} failed to connect: {error}");
                                continue;
                            }
                        };
                        match mcp.list_tools(connection.clone()).await {
                            Ok(tools) => {
                                for tool in tools {
                                    let Some(source_name) = tool
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(str::to_string)
                                    else {
                                        continue;
                                    };
                                    let safe_name = tool_name(
                                        session.tools.keys().map(String::as_str),
                                        &name,
                                        &source_name,
                                    );
                                    if safe_name.is_empty() {
                                        eprintln!("Skipping MCP tool {name}/{source_name}");
                                        continue;
                                    }
                                    let mut definition = tool.clone();
                                    definition["name"] = json!(safe_name);
                                    let definition = responses_tool_definition(definition);
                                    session.tools.insert(
                                        safe_name.clone(),
                                        EditorTool {
                                            connection: connection.clone(),
                                            name: safe_name.clone(),
                                            source_name,
                                            definition,
                                        },
                                    );
                                }
                                session.connections.push(connection);
                            }
                            Err(error) => {
                                eprintln!("MCP server {name} could not list tools: {error}")
                            }
                        }
                    }
                }
                let options = agent_option(&session);
                self.sessions.insert(id.clone(), session);
                Ok((
                    json!({"sessionId": id, "configOptions": [options]}),
                    Vec::new(),
                ))
            }
            "session/set_config_option" => {
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing sessionId".to_string())?;
                if params.get("configId").and_then(Value::as_str) != Some("agent") {
                    return Err("Unknown option".to_string());
                }
                let value = params
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Unknown option".to_string())?;
                let session = self
                    .sessions
                    .get_mut(session_id)
                    .ok_or_else(|| format!("Session not found: {session_id}"))?;
                session.agent = value.to_string();
                Ok((
                    json!({"configOptions": [agent_option(session)]}),
                    Vec::new(),
                ))
            }
            "session/prompt" => self.prompt(params).await,
            "session/cancel" => {
                if let Some(id) = params.get("sessionId").and_then(Value::as_str) {
                    self.cancellations.cancel(id);
                }
                Ok((Value::Null, Vec::new()))
            }
            "session/close" => {
                if let Some(id) = params.get("sessionId").and_then(Value::as_str) {
                    self.cancellations.remove(id);
                    if let Some(session) = self.sessions.remove(id) {
                        if let Some(mcp) = self.mcp.clone() {
                            for connection in session.connections {
                                let _ = mcp.close(connection).await;
                            }
                        }
                    }
                }
                Ok((json!({}), Vec::new()))
            }
            _ => Err(format!("Method not found: {method}")),
        }
    }

    async fn prompt(&mut self, params: Value) -> Result<(Value, Vec<Value>), String> {
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing sessionId".to_string())?
            .to_string();
        let mut session = self
            .sessions
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Session not found: {session_id}"))?;
        let cancel = self.cancellations.get(&session_id);
        let original_history = session.history.clone();
        let mut input = session.history.clone();
        input.push(user_message(params.get("prompt").and_then(Value::as_array)));
        let tools = session
            .tools
            .values()
            .map(|tool| tool.definition.clone())
            .collect::<Vec<_>>();
        let mut notes = Vec::new();
        let mut turn_had_tool_output = false;

        for _round in 0..MAX_ROUNDS {
            if cancel.as_ref().is_some_and(|token| token.is_cancelled()) {
                if let Some(session) = self.sessions.get_mut(&session_id) {
                    session.history = original_history.clone();
                }
                return Ok((json!({"stopReason": "cancelled"}), notes));
            }
            let response = self.backend.respond_stream(
                &session.agent,
                Value::Array(input.clone()),
                tools.clone(),
            );
            let events = match cancel.clone() {
                Some(token) => tokio::select! {
                    result = response => result,
                    _ = token.wait() => {
                        if let Some(session) = self.sessions.get_mut(&session_id) {
                            session.history = original_history.clone();
                        }
                        return Ok((json!({"stopReason": "cancelled"}), notes));
                    }
                },
                None => response.await,
            };
            let events = match events {
                Ok(events) => events,
                Err(error) => {
                    if let Some(session) = self.sessions.get_mut(&session_id) {
                        session.history = if turn_had_tool_output {
                            answered(input)
                        } else {
                            original_history.clone()
                        };
                    }
                    return Err(error);
                }
            };
            let outcome = collect_stream(events, &session_id, &session.tools);
            notes.extend(outcome.notes);
            if let Some(error) = outcome.error {
                self.sessions.get_mut(&session_id).map(|session| {
                    session.history = if turn_had_tool_output {
                        answered(input)
                    } else {
                        original_history.clone()
                    }
                });
                return Err(error);
            }
            if !outcome.refusal.is_empty() || outcome.stop_reason.as_deref() == Some("refusal") {
                self.sessions
                    .get_mut(&session_id)
                    .map(|session| session.history = original_history.clone());
                return Ok((json!({"stopReason": "refusal"}), notes));
            }
            let output = outcome.items;
            let editor_calls = output
                .iter()
                .filter(|item| {
                    item.get("type").and_then(Value::as_str) == Some("function_call")
                        && session.tools.values().any(|tool| {
                            tool.source_name
                                == item.get("name").and_then(Value::as_str).unwrap_or("")
                                || tool.name
                                    == item.get("name").and_then(Value::as_str).unwrap_or("")
                        })
                })
                .cloned()
                .collect::<Vec<_>>();

            if editor_calls.is_empty() {
                input.extend(output);
                let history = answered(input);
                self.sessions
                    .get_mut(&session_id)
                    .ok_or_else(|| format!("Session not found: {session_id}"))?
                    .history = history;
                return Ok((
                    json!({"stopReason": outcome.stop_reason.unwrap_or_else(|| "end_turn".to_string())}),
                    notes,
                ));
            }

            input.extend(output);
            for call in editor_calls {
                let call_id = call
                    .get("call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let source_name = call
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tool = session
                    .tools
                    .values()
                    .find(|tool| tool.source_name == source_name || tool.name == source_name)
                    .cloned()
                    .ok_or_else(|| format!("Unknown editor tool: {source_name}"))?;
                let decision = self
                    .permission_decision(&session_id, &session, &call, &tool)
                    .await?;
                if decision == PermissionDecision::Always {
                    session.always_allowed.insert(tool.name.clone());
                    if let Some(stored) = self.sessions.get_mut(&session_id) {
                        stored.always_allowed.insert(tool.name.clone());
                    }
                }
                if decision == PermissionDecision::Cancelled {
                    self.sessions
                        .get_mut(&session_id)
                        .map(|session| session.history = original_history.clone());
                    return Ok((json!({"stopReason": "cancelled"}), notes));
                }
                let arguments = call
                    .get("arguments")
                    .map(parse_json)
                    .flatten()
                    .unwrap_or_else(|| json!({}));
                if decision != PermissionDecision::Rejected {
                    notes.push(tool_update(&session_id, &call_id, "in_progress", ""));
                }
                let (output_value, status) = if decision == PermissionDecision::Rejected {
                    (tool_error("The user rejected this tool call."), "failed")
                } else if let Some(mcp) = self.mcp.clone() {
                    match mcp
                        .call_tool(tool.connection.clone(), tool.source_name.clone(), arguments)
                        .await
                    {
                        Ok(result) => (
                            sanitize_tool_output(&result),
                            if result.get("isError").and_then(Value::as_bool) == Some(true) {
                                "failed"
                            } else {
                                "completed"
                            },
                        ),
                        Err(error) => (tool_error(&error), "failed"),
                    }
                } else {
                    (tool_error("No editor MCP adapter is configured"), "failed")
                };
                let text = result_text(&output_value);
                notes.push(tool_update(&session_id, &call_id, status, &text));
                let output_json =
                    serde_json::to_string(&output_value).unwrap_or_else(|_| "{}".to_string());
                input.push(json!({"type": "function_call_output", "call_id": call_id, "output": output_json}));
                turn_had_tool_output = true;
            }
            input = answered(input);
            if let Some(session) = self.sessions.get_mut(&session_id) {
                session.history = input.clone();
                for call in &input {
                    if call.get("type").and_then(Value::as_str) == Some("function_call_output") {
                        turn_had_tool_output = true;
                    }
                }
            }
        }
        if let Some(session) = self.sessions.get_mut(&session_id) {
            session.history = answered(input);
        }
        Ok((json!({"stopReason": "max_turn_requests"}), notes))
    }

    async fn permission_decision(
        &self,
        session_id: &str,
        session: &Session,
        call: &Value,
        tool: &EditorTool,
    ) -> Result<PermissionDecision, String> {
        let call_id = call.get("call_id").and_then(Value::as_str).unwrap_or("");
        if session.always_allowed.contains(&tool.name) {
            return Ok(PermissionDecision::Allowed);
        }
        let Some(client) = self.client.clone() else {
            return Ok(PermissionDecision::Rejected);
        };
        let response = client.request("session/request_permission".to_string(), json!({
            "sessionId": session_id,
            "toolCall": {"toolCallId": call_id, "title": tool.source_name, "kind": "other", "status": "pending"},
            "options": [
                {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                {"optionId": "always", "name": "Always allow", "kind": "allow_always"},
                {"optionId": "reject", "name": "Reject", "kind": "reject_once"}
            ]
        })).await?;
        let outcome = response
            .get("outcome")
            .cloned()
            .unwrap_or_else(|| response.clone());
        if outcome.get("outcome").and_then(Value::as_str) == Some("cancelled")
            || response.get("outcome").and_then(Value::as_str) == Some("cancelled")
        {
            return Ok(PermissionDecision::Cancelled);
        }
        let option = outcome
            .get("optionId")
            .and_then(Value::as_str)
            .or_else(|| response.get("optionId").and_then(Value::as_str))
            .unwrap_or("reject");
        match option {
            "allow" | "allow_once" | "allowOnce" => Ok(PermissionDecision::Allowed),
            "always" | "always_allow" | "alwaysAllow" => {
                // The session is updated by the caller on the next round; the
                // current tool is also allowed through this decision.
                Ok(PermissionDecision::Always)
            }
            "cancel" | "cancelled" | "cancelCanceled" => Ok(PermissionDecision::Cancelled),
            _ => Ok(PermissionDecision::Rejected),
        }
    }

    async fn handle(&mut self, message: Value) -> (Option<Value>, Vec<Value>) {
        let id = message.get("id").cloned();
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return (
                id.map(|id| rpc_error(id, -32600, "Invalid Request")),
                Vec::new(),
            );
        };
        let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
        match self.dispatch(method, params).await {
            Ok((result, notes)) => {
                let response = id.map(|id| json!({"jsonrpc": "2.0", "id": id, "result": result}));
                (response, notes)
            }
            Err(message) => (id.map(|id| rpc_error(id, -32603, &message)), Vec::new()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PermissionDecision {
    Allowed,
    Always,
    Rejected,
    Cancelled,
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn agent_option(session: &Session) -> Value {
    json!({
        "id": "agent",
        "name": "Agent",
        "category": "model",
        "type": "select",
        "currentValue": session.agent,
        "options": session.agents.iter().map(|agent| {
            json!({
                "value": agent.get("id").and_then(Value::as_str).unwrap_or(""),
                "name": agent.get("title").and_then(Value::as_str).or_else(|| agent.get("id").and_then(Value::as_str)).unwrap_or(""),
                "description": agent.get("description").and_then(Value::as_str)
            })
        }).collect::<Vec<_>>()
    })
}

pub(crate) fn name_value_pairs(value: Option<&Value>) -> Vec<(String, String)> {
    match value {
        Some(Value::Object(values)) => values
            .iter()
            .filter_map(|(name, value)| {
                value
                    .as_str()
                    .map(|value| (name.clone(), value.to_string()))
            })
            .collect(),
        Some(Value::Array(values)) => values
            .iter()
            .filter_map(|entry| {
                Some((
                    entry.get("name")?.as_str()?.to_string(),
                    entry.get("value")?.as_str()?.to_string(),
                ))
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn mcp_servers(value: Option<&Value>) -> Vec<(String, Value)> {
    match value {
        Some(Value::Array(servers)) => servers
            .iter()
            .enumerate()
            .map(|(index, server)| {
                let name = server
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("server-{index}"));
                (name, server.clone())
            })
            .collect(),
        Some(Value::Object(servers)) => servers
            .iter()
            .map(|(name, server)| (name.clone(), server.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

/// Convert an MCP tool declaration to the Responses function-tool shape.
pub fn responses_tool_definition(tool: Value) -> Value {
    if tool.get("type").and_then(Value::as_str) == Some("function")
        && tool.get("parameters").is_some()
    {
        return tool;
    }
    let parameters = tool
        .get("inputSchema")
        .or_else(|| tool.get("parameters"))
        .cloned()
        .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
    json!({
        "type": "function",
        "name": tool.get("name").and_then(Value::as_str).unwrap_or(""),
        "description": tool.get("description").and_then(Value::as_str),
        "parameters": parameters,
    })
}

/// Make editor tool names unique and safe to put in a Responses tool call.
pub fn tool_name<'a>(taken: impl Iterator<Item = &'a str>, server: &str, tool: &str) -> String {
    let sanitize = |value: &str| {
        value
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                    character
                } else {
                    '_'
                }
            })
            .collect::<String>()
            .chars()
            .take(64)
            .collect::<String>()
    };
    let taken = taken.collect::<HashSet<_>>();
    let tool = sanitize(tool);
    let qualified = format!("{}_{}", sanitize(server), tool);
    for candidate in [tool, qualified] {
        if !candidate.starts_with("mcp__") && !taken.contains(candidate.as_str()) {
            return candidate;
        }
    }
    String::new()
}

/// Turn ACP content blocks into a Responses user message.
pub fn user_message(blocks: Option<&Vec<Value>>) -> Value {
    let mut content = Vec::new();
    for block in blocks.into_iter().flatten() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    content.push(json!({"type": "input_text", "text": text}));
                }
            }
            Some("image") => {
                if let (Some(mime), Some(data)) = (
                    block.get("mimeType").and_then(Value::as_str),
                    block.get("data").and_then(Value::as_str),
                ) {
                    content.push(json!({"type": "input_image", "image_url": format!("data:{mime};base64,{data}")}));
                }
            }
            Some("resource_link") => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                let uri = block.get("uri").and_then(Value::as_str).unwrap_or("");
                content.push(json!({"type": "input_text", "text": format!("{name}: {uri}")}));
            }
            Some("resource") => {
                let resource = block.get("resource").cloned().unwrap_or(Value::Null);
                let uri = resource.get("uri").and_then(Value::as_str).unwrap_or("");
                if let Some(text) = resource.get("text").and_then(Value::as_str) {
                    content.push(
                        json!({"type": "input_text", "text": format!("File {uri}:\n{text}")}),
                    );
                } else if resource
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .is_some_and(|mime| mime.starts_with("image/"))
                {
                    if let Some(blob) = resource.get("blob").and_then(Value::as_str) {
                        let mime = resource
                            .get("mimeType")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        content.push(json!({"type": "input_image", "image_url": format!("data:{mime};base64,{blob}")}));
                    }
                }
            }
            _ => {}
        }
    }
    json!({"role": "user", "content": content})
}

fn response_text(response: &Value) -> String {
    if let Some(text) = response.get("output_text").and_then(Value::as_str) {
        return text.to_string();
    }
    response
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(output_text)
        .collect::<Vec<_>>()
        .join("")
}

pub fn output_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|part| {
            matches!(
                part.get("type").and_then(Value::as_str),
                Some("output_text" | "text")
            )
        })
        .filter_map(|part| part.get("text").and_then(Value::as_str).map(str::to_string))
        .collect::<Vec<_>>()
        .join("")
}

pub fn hosted_result(item: &Value) -> Option<Value> {
    item.get("result")
        .cloned()
        .or_else(|| item.get("output").cloned())
}

fn output_value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| part.get("text").and_then(Value::as_str).unwrap_or(""))
            .collect::<Vec<_>>()
            .join(""),
        Value::Null => String::new(),
        value => value.to_string(),
    }
}

fn hosted_output(output: &Value) -> (String, bool) {
    let text = output_value_text(output);
    let parsed = serde_json::from_str::<Value>(&text).ok();
    if let Some(result) =
        parsed.filter(|result| result.get("content").and_then(Value::as_array).is_some())
    {
        let failed = result.get("isError").and_then(Value::as_bool) == Some(true);
        (result_text(&result), failed)
    } else {
        (text, false)
    }
}

fn tool_error(message: &str) -> Value {
    json!({"isError": true, "content": [{"type": "text", "text": message}]})
}

pub fn result_text(result: &Value) -> String {
    if let Some(text) = result.get("text").and_then(Value::as_str) {
        return text.to_string();
    }
    let parts = result
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|part| part.get("text").and_then(Value::as_str).map(str::to_string))
        .collect::<Vec<_>>();
    if parts.is_empty() {
        serde_json::to_string(result).unwrap_or_default()
    } else {
        parts.join("\n")
    }
}

pub fn parse_json(value: &Value) -> Option<Value> {
    match value {
        Value::String(text) => serde_json::from_str(text).ok(),
        value => Some(value.clone()),
    }
}

fn sanitize_tool_output(result: &Value) -> Value {
    let unwrapped;
    let result = if result.get("content").is_none() {
        unwrapped = hosted_result(result).unwrap_or_else(|| result.clone());
        &unwrapped
    } else {
        result
    };
    let Some(content) = result.get("content").and_then(Value::as_array) else {
        return result.clone();
    };
    let content = content
        .iter()
        .map(|part| {
            let kind = part
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let keep = matches!(kind, "text" | "resource_link")
                || (kind == "resource"
                    && part
                        .get("resource")
                        .and_then(|resource| resource.get("text"))
                        .is_some());
            if keep {
                part.clone()
            } else {
                json!({"type": "text", "text": format!("[{kind} output omitted]")})
            }
        })
        .collect::<Vec<_>>();
    let mut sanitized = result.clone();
    sanitized["content"] = json!(content);
    sanitized
}

fn session_update(session_id: &str, update: Value) -> Value {
    json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session_id, "update": update}})
}

fn agent_chunk(session_id: &str, text: &str) -> Value {
    session_update(
        session_id,
        json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}),
    )
}

fn tool_call(session_id: &str, item: &Value, editor_tools: &HashMap<String, EditorTool>) -> Value {
    let id = item
        .get("call_id")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let name = item.get("name").and_then(Value::as_str).unwrap_or("tool");
    let editor = editor_tools
        .values()
        .any(|tool| tool.source_name == name || tool.name == name);
    session_update(
        session_id,
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": id,
            "title": name,
            "kind": "other",
            "status": if editor { "pending" } else { "in_progress" },
            "rawInput": parse_json(item.get("arguments").unwrap_or(&Value::Null)).unwrap_or(Value::Null)
        }),
    )
}

fn tool_update(session_id: &str, id: &str, status: &str, text: &str) -> Value {
    session_update(
        session_id,
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": id,
            "status": status,
            "content": [{"type": "content", "content": {"type": "text", "text": text}}]
        }),
    )
}

struct StreamOutcome {
    items: Vec<Value>,
    notes: Vec<Value>,
    refusal: String,
    stop_reason: Option<String>,
    error: Option<String>,
    finished: bool,
}

fn collect_stream(
    events: Vec<Value>,
    session_id: &str,
    editor_tools: &HashMap<String, EditorTool>,
) -> StreamOutcome {
    let mut outcome = StreamOutcome {
        items: Vec::new(),
        notes: Vec::new(),
        refusal: String::new(),
        stop_reason: None,
        error: None,
        finished: false,
    };
    for event in events {
        match event.get("type").and_then(Value::as_str) {
            Some("response.output_item.done") => {
                let item = event
                    .get("output_item")
                    .or_else(|| event.get("item"))
                    .cloned()
                    .unwrap_or(Value::Null);
                if item.is_null() {
                    continue;
                }
                match item.get("type").and_then(Value::as_str) {
                    Some("function_call") => {
                        outcome
                            .notes
                            .push(tool_call(session_id, &item, editor_tools))
                    }
                    Some("function_call_output") => {
                        let id = item.get("call_id").and_then(Value::as_str).unwrap_or("");
                        let (text, failed) =
                            hosted_output(item.get("output").unwrap_or(&Value::Null));
                        outcome.notes.push(tool_update(
                            session_id,
                            id,
                            if failed { "failed" } else { "completed" },
                            &text,
                        ));
                    }
                    _ => {}
                }
                outcome.items.push(item);
            }
            Some("response.output_text.delta") => {
                let text = event.get("delta").and_then(Value::as_str).unwrap_or("");
                if !text.is_empty() {
                    outcome.notes.push(agent_chunk(session_id, text));
                }
            }
            Some("response.refusal.delta") => {
                let text = event.get("delta").and_then(Value::as_str).unwrap_or("");
                outcome.refusal.push_str(text);
                if !text.is_empty() {
                    outcome.notes.push(agent_chunk(session_id, text));
                }
            }
            Some("response.completed") => {
                outcome.finished = true;
                outcome.stop_reason = Some("end_turn".to_string());
                if outcome.items.is_empty() {
                    if let Some(items) = event
                        .get("response")
                        .and_then(|response| response.get("output"))
                        .and_then(Value::as_array)
                    {
                        outcome.items.extend(items.clone());
                    }
                }
            }
            Some("response.incomplete") => {
                outcome.finished = true;
                let reason = event
                    .get("response")
                    .and_then(|response| response.get("incomplete_details"))
                    .and_then(|details| details.get("reason"))
                    .and_then(Value::as_str);
                outcome.stop_reason = Some(if reason == Some("content_filter") {
                    "refusal".to_string()
                } else {
                    "max_tokens".to_string()
                });
            }
            Some("response.failed") | Some("error") => {
                outcome.finished = true;
                outcome.error = Some(
                    event
                        .get("error")
                        .and_then(|error| error.get("message"))
                        .and_then(Value::as_str)
                        .or_else(|| {
                            event
                                .get("response")
                                .and_then(|response| response.get("error"))
                                .and_then(|error| error.get("message"))
                                .and_then(Value::as_str)
                        })
                        .or_else(|| event.get("message").and_then(Value::as_str))
                        .unwrap_or("Responses stream failed")
                        .to_string(),
                );
            }
            _ => {}
        }
    }
    if !outcome.finished && outcome.error.is_none() {
        outcome.error = Some("The agent's stream ended early".to_string());
    }
    outcome
}

/// Drop function calls which never received a result before sending history
/// back to the Responses API.
pub fn answered(items: Vec<Value>) -> Vec<Value> {
    let done = items
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("function_call_output"))
        .filter_map(|item| {
            item.get("call_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect::<Vec<_>>();
    items
        .into_iter()
        .filter(|item| {
            item.get("type").and_then(Value::as_str) != Some("function_call")
                || item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| done.iter().any(|done| done == id))
        })
        .collect()
}

type PendingRequests =
    Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<Value, String>>>>>;

struct NdjsonClient<W> {
    writer: Arc<tokio::sync::Mutex<W>>,
    pending: PendingRequests,
    next_id: AtomicU64,
}

impl<W> NdjsonClient<W>
where
    W: AsyncWrite + Unpin,
{
    async fn write(&self, value: Value) -> Result<(), String> {
        let mut writer = self.writer.lock().await;
        let text = serde_json::to_string(&value).map_err(|error| error.to_string())?;
        writer
            .write_all(text.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        writer
            .write_all(b"\n")
            .await
            .map_err(|error| error.to_string())?;
        writer.flush().await.map_err(|error| error.to_string())
    }
}

impl<W> AcpClient for NdjsonClient<W>
where
    W: AsyncWrite + Send + Unpin + 'static,
{
    fn request(&self, method: String, params: Value) -> AcpFuture<'_, Value> {
        Box::pin(async move {
            let id = format!(
                "polli-client-{}",
                self.next_id.fetch_add(1, Ordering::Relaxed)
            );
            let (sender, receiver) = tokio::sync::oneshot::channel();
            self.pending
                .lock()
                .map_err(|error| error.to_string())?
                .insert(id.clone(), sender);
            let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
            if let Err(error) = self.write(message).await {
                self.pending
                    .lock()
                    .map_err(|error| error.to_string())?
                    .remove(&id);
                return Err(error);
            }
            receiver
                .await
                .map_err(|_| "ACP client closed the request channel".to_string())?
        })
    }

    fn notify(&self, message: Value) -> Result<(), String> {
        // Notifications from the engine are returned in the normal NDJSON
        // stream; this method is provided for adapters that need direct I/O.
        let _ = message;
        Ok(())
    }
}

fn id_key(id: &Value) -> String {
    id.as_str()
        .map(str::to_string)
        .unwrap_or_else(|| id.to_string())
}

async fn read_acp<R>(
    reader: R,
    sender: tokio::sync::mpsc::UnboundedSender<Result<Value, String>>,
    pending: PendingRequests,
    cancellations: CancelRegistry,
) where
    R: AsyncBufRead + Unpin,
{
    let mut lines = reader.lines();
    loop {
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) | Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let message = match serde_json::from_str::<Value>(&line) {
            Ok(message) => message,
            Err(error) => {
                let _ = sender.send(Err(error.to_string()));
                continue;
            }
        };
        if message.get("method").and_then(Value::as_str) == Some("session/cancel") {
            if let Some(id) = message
                .get("params")
                .and_then(|params| params.get("sessionId"))
                .and_then(Value::as_str)
            {
                cancellations.cancel(id);
            }
        }
        if message.get("method").is_none() {
            if let Some(id) = message.get("id") {
                let resolved = pending
                    .lock()
                    .ok()
                    .and_then(|mut pending| pending.remove(&id_key(id)));
                if let Some(resolved) = resolved {
                    let result = if let Some(error) = message.get("error") {
                        Err(error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("ACP client request failed")
                            .to_string())
                    } else {
                        Ok(message.get("result").cloned().unwrap_or(Value::Null))
                    };
                    let _ = resolved.send(result);
                    continue;
                }
            }
        }
        if sender.send(Ok(message)).is_err() {
            break;
        }
    }
    if let Ok(mut pending) = pending.lock() {
        for (_, sender) in pending.drain() {
            let _ = sender.send(Err("ACP input closed".to_string()));
        }
    }
}

async fn serve_io<R, W>(reader: R, writer: W, server: &mut AcpServer<'_>) -> CliResult<()>
where
    R: AsyncBufRead + Unpin + Send + 'static,
    W: AsyncWrite + Send + Unpin + 'static,
{
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let pending = PendingRequests::default();
    let client = Arc::new(NdjsonClient {
        writer: writer.clone(),
        pending: pending.clone(),
        next_id: AtomicU64::new(1),
    });
    server.client = Some(client);
    let cancellations = server.cancellations.clone();
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(read_acp(reader, sender, pending, cancellations));
    while let Some(message) = receiver.recv().await {
        let (response, notes) = match message {
            Ok(message) => server.handle(message).await,
            Err(error) => (Some(rpc_error(Value::Null, -32700, &error)), Vec::new()),
        };
        let mut writer = writer.lock().await;
        for note in notes.into_iter().chain(response) {
            let text =
                serde_json::to_string(&note).map_err(|error| CliError::new(error.to_string()))?;
            writer
                .write_all(text.as_bytes())
                .await
                .map_err(|error| CliError::new(error.to_string()))?;
            writer
                .write_all(b"\n")
                .await
                .map_err(|error| CliError::new(error.to_string()))?;
        }
        writer
            .flush()
            .await
            .map_err(|error| CliError::new(error.to_string()))?;
    }
    Ok(())
}

pub(crate) async fn acp(
    args: AcpArgs,
    config: &Config,
    key_override: Option<&str>,
    _mode: OutputMode,
) -> CliResult<()> {
    let backend = HttpAcpBackend::new(config, key_override);
    let mcp: Arc<dyn EditorMcp> = Arc::new(RouterEditorMcp::new());
    let mut server = AcpServer::new(&backend, args.agent);
    server.mcp = Some(mcp);
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    serve_io(tokio::io::BufReader::new(stdin), stdout, &mut server).await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockBackend;

    impl AcpBackend for MockBackend {
        fn authenticated(&self) -> bool {
            true
        }
        fn list_agents(&self) -> AcpFuture<'_, Vec<Value>> {
            Box::pin(async { Ok(vec![json!({"id": "agent-one", "title": "One"})]) })
        }
        fn respond(&self, _model: &str, _input: Value) -> AcpFuture<'_, Value> {
            Box::pin(async {
                Ok(
                    json!({"output": [{"type": "message", "content": [{"type": "output_text", "text": "hello"}]}]}),
                )
            })
        }
    }

    #[test]
    fn acp_content_blocks_become_responses_input() {
        let blocks = vec![
            json!({"type": "text", "text": "hello"}),
            json!({"type": "image", "mimeType": "image/png", "data": "AAAA"}),
            json!({"type": "resource_link", "name": "notes", "uri": "file:///notes"}),
        ];
        let message = user_message(Some(&blocks));
        assert_eq!(message["content"][0]["text"], "hello");
        assert_eq!(
            message["content"][1]["image_url"],
            "data:image/png;base64,AAAA"
        );
        assert_eq!(message["content"][2]["text"], "notes: file:///notes");
    }

    #[tokio::test]
    async fn acp_session_prompt_uses_injected_backend() {
        let backend = MockBackend;
        let mut server = AcpServer::new(&backend, None);
        let (_, _) = server
            .handle(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
            .await;
        let (created, _) = server
            .handle(json!({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {}}))
            .await;
        let id = created.unwrap()["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let (prompt, notes) = server.handle(json!({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": id, "prompt": [{"type": "text", "text": "hi"}]}})).await;
        assert_eq!(prompt.unwrap()["result"]["stopReason"], "end_turn");
        assert_eq!(notes[0]["params"]["update"]["content"]["text"], "hello");
    }

    struct ScriptedBackend {
        streams: Mutex<Vec<Vec<Value>>>,
    }

    impl AcpBackend for ScriptedBackend {
        fn authenticated(&self) -> bool {
            true
        }
        fn list_agents(&self) -> AcpFuture<'_, Vec<Value>> {
            Box::pin(async { Ok(vec![json!({"id": "agent-one"})]) })
        }
        fn respond(&self, _model: &str, _input: Value) -> AcpFuture<'_, Value> {
            Box::pin(async { Ok(json!({})) })
        }
        fn respond_stream(
            &self,
            _model: &str,
            _input: Value,
            _tools: Vec<Value>,
        ) -> AcpFuture<'_, Vec<Value>> {
            Box::pin(async move { Ok(self.streams.lock().unwrap().remove(0)) })
        }
    }

    struct MockMcp {
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl EditorMcp for MockMcp {
        fn connect(&self, _server: Value, _cwd: String) -> AcpFuture<'_, String> {
            Box::pin(async { Ok("mock-connection".to_string()) })
        }
        fn list_tools(&self, _connection: String) -> AcpFuture<'_, Vec<Value>> {
            Box::pin(async {
                Ok(vec![
                    json!({"name": "lookup", "description": "Look up", "inputSchema": {"type": "object"}}),
                ])
            })
        }
        fn call_tool(
            &self,
            _connection: String,
            tool: String,
            arguments: Value,
        ) -> AcpFuture<'_, Value> {
            self.calls.lock().unwrap().push((tool, arguments));
            Box::pin(async { Ok(json!({"content": [{"type": "text", "text": "tool result"}]})) })
        }
    }

    struct MockClient {
        requests: Mutex<Vec<(String, Value)>>,
        option: String,
    }

    impl AcpClient for MockClient {
        fn request(&self, method: String, params: Value) -> AcpFuture<'_, Value> {
            self.requests.lock().unwrap().push((method, params));
            let option = self.option.clone();
            Box::pin(async move { Ok(json!({"outcome": {"optionId": option}})) })
        }
    }

    #[tokio::test]
    async fn acp_streams_editor_tools_and_permission_requests() {
        let backend = ScriptedBackend {
            streams: Mutex::new(vec![
                vec![
                    json!({"type": "response.output_item.done", "output_item": {"type": "function_call", "call_id": "call-1", "name": "lookup", "arguments": {"q": "x"}}}),
                    json!({"type": "response.completed"}),
                ],
                vec![
                    json!({"type": "response.output_text.delta", "delta": "done"}),
                    json!({"type": "response.output_item.done", "output_item": {"type": "message", "content": [{"type": "output_text", "text": "done"}]}}),
                    json!({"type": "response.completed"}),
                ],
            ]),
        };
        let mcp = Arc::new(MockMcp {
            calls: Mutex::new(Vec::new()),
        });
        let client = Arc::new(MockClient {
            requests: Mutex::new(Vec::new()),
            option: "allow".to_string(),
        });
        let mut server = AcpServer::with_adapters(&backend, None, mcp.clone(), client.clone());
        let (created, _) = server.handle(json!({"id": 1, "method": "session/new", "params": {"mcpServers": [{"name": "editor", "url": "http://localhost"}]}})).await;
        let id = created.unwrap()["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let (prompt, notes) = server.handle(json!({"id": 2, "method": "session/prompt", "params": {"sessionId": id, "prompt": [{"type": "text", "text": "find"}]}})).await;
        assert_eq!(prompt.unwrap()["result"]["stopReason"], "end_turn");
        assert!(notes
            .iter()
            .any(|note| note["params"]["update"]["sessionUpdate"] == "tool_call"));
        assert!(notes
            .iter()
            .any(|note| note["params"]["update"]["sessionUpdate"] == "tool_call_update"));
        assert!(notes
            .iter()
            .any(|note| note["params"]["update"]["content"]["text"] == "done"));
        assert_eq!(mcp.calls.lock().unwrap().len(), 1);
        assert_eq!(
            client.requests.lock().unwrap()[0].0,
            "session/request_permission"
        );
        assert!(server.sessions[&id]
            .history
            .iter()
            .any(|item| item["type"] == "function_call_output"));
    }

    #[tokio::test]
    async fn http_mcp_initializes_and_forwards_headers_over_loopback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for request_number in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0_u8; 4096];
                let header_end;
                loop {
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&buffer[..count]);
                    if let Some(position) =
                        bytes.windows(4).position(|window| window == b"\r\n\r\n")
                    {
                        header_end = position + 4;
                        break;
                    }
                }
                let headers = String::from_utf8_lossy(&bytes[..header_end]).to_string();
                assert!(headers
                    .to_ascii_lowercase()
                    .contains("authorization: bearer loopback"));
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                while bytes.len() < header_end + content_length {
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&buffer[..count]);
                }
                let body = String::from_utf8_lossy(&bytes[header_end..header_end + content_length]);
                let (id, result) = if request_number == 0 {
                    assert!(body.contains("initialize"));
                    (1, json!({}))
                } else {
                    assert!(body.contains("tools/list"));
                    (2, json!({"tools": [{"name": "loopback-tool"}]}))
                };
                let response = json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    response.len(), response
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let mcp = HttpEditorMcp::new();
        let url = format!("http://{address}/mcp");
        let connection = mcp
            .connect(
                json!({"url": url, "headers": [{"name": "Authorization", "value": "Bearer loopback"}]}),
                String::new(),
            )
            .await
            .unwrap();
        let tools = mcp.list_tools(connection).await.unwrap();
        assert_eq!(tools[0]["name"], "loopback-tool");
        server.await.unwrap();
    }

    #[test]
    fn sse_and_tool_names_are_normalized() {
        let events = parse_sse("event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\r\n\r\ndata: [DONE]\r\n\r\n").unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["delta"], "hi");
        assert_eq!(
            tool_name(["lookup"].into_iter(), "editor", "lookup"),
            "editor_lookup"
        );
        assert_eq!(
            tool_name(["lookup", "editor_lookup"].into_iter(), "editor", "lookup"),
            ""
        );
    }

    #[test]
    fn unanswered_function_calls_are_not_sent_back() {
        let items = vec![
            json!({"type": "function_call", "call_id": "one"}),
            json!({"type": "function_call_output", "call_id": "one", "output": "ok"}),
            json!({"type": "function_call", "call_id": "two"}),
        ];
        assert_eq!(answered(items).len(), 2);
    }
}
