use std::{
    collections::HashMap,
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::acp::{AcpFuture, EditorMcp};

type Pending = Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<Value, String>>>>>;

struct ProcessConnection {
    id: String,
    child: tokio::sync::Mutex<tokio::process::Child>,
    stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    pending: Pending,
    next_id: AtomicU64,
}

impl ProcessConnection {
    async fn write(&self, value: Value) -> Result<(), String> {
        let mut stdin = self.stdin.lock().await;
        let text = serde_json::to_string(&value).map_err(|error| error.to_string())?;
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        stdin
            .write_all(b"\n")
            .await
            .map_err(|error| error.to_string())?;
        stdin.flush().await.map_err(|error| error.to_string())
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = format!(
            "polli-stdio-{}",
            self.next_id.fetch_add(1, Ordering::Relaxed)
        );
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.pending
            .lock()
            .map_err(|error| error.to_string())?
            .insert(id.clone(), sender);
        self.write(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        receiver
            .await
            .map_err(|_| "MCP stdio process closed the request channel".to_string())?
    }
}

/// Stdio MCP transport. Each connection owns a child process and routes
/// JSON-RPC responses by id; no shell command string is constructed.
pub struct ProcessEditorMcp {
    connections: Mutex<HashMap<String, Arc<ProcessConnection>>>,
    next_connection: AtomicU64,
}

impl ProcessEditorMcp {
    pub fn new() -> Self {
        Self {
            connections: Mutex::new(HashMap::new()),
            next_connection: AtomicU64::new(1),
        }
    }

    fn connection(&self, id: &str) -> Result<Arc<ProcessConnection>, String> {
        self.connections
            .lock()
            .map_err(|error| error.to_string())?
            .get(id)
            .cloned()
            .ok_or_else(|| format!("MCP stdio connection not found: {id}"))
    }
}

impl EditorMcp for ProcessEditorMcp {
    fn connect(&self, server: Value, cwd: String) -> AcpFuture<'_, String> {
        Box::pin(async move {
            let command = server
                .get("command")
                .and_then(Value::as_str)
                .filter(|command| !command.is_empty())
                .ok_or_else(|| "Stdio MCP server is missing command".to_string())?
                .to_string();
            let args = server
                .get("args")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>();
            let mut process = tokio::process::Command::new(&command);
            process
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if !cwd.is_empty() {
                process.current_dir(cwd);
            }
            // Do not inherit the editor/parent environment, which may contain
            // API keys. Provide only basic process defaults and explicit MCP
            // env entries.
            process.env_clear();
            for name in ["PATH", "HOME", "SYSTEMROOT", "COMSPEC"] {
                if let Some(value) = std::env::var_os(name) {
                    process.env(name, value);
                }
            }
            for (name, value) in crate::acp::name_value_pairs(server.get("env")) {
                process.env(name, value);
            }
            let mut child = process.spawn().map_err(|error| error.to_string())?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "MCP child stdin unavailable".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "MCP child stdout unavailable".to_string())?;
            let pending = Pending::default();
            let reader_pending = pending.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(message) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if message.get("method").is_none() {
                        if let Some(id) = message.get("id") {
                            let key = id
                                .as_str()
                                .map(str::to_string)
                                .unwrap_or_else(|| id.to_string());
                            let resolved = reader_pending
                                .lock()
                                .ok()
                                .and_then(|mut pending| pending.remove(&key));
                            if let Some(resolved) = resolved {
                                let result = if let Some(error) = message.get("error") {
                                    Err(error
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("MCP stdio request failed")
                                        .to_string())
                                } else {
                                    Ok(message.get("result").cloned().unwrap_or(Value::Null))
                                };
                                let _ = resolved.send(result);
                                continue;
                            }
                        }
                    }
                    // Server notifications are intentionally ignored by the
                    // stateless tool adapter; tool calls use request/result.
                }
                if let Ok(mut pending) = reader_pending.lock() {
                    for (_, sender) in pending.drain() {
                        let _ = sender.send(Err("MCP stdio process exited".to_string()));
                    }
                }
            });
            let id = format!(
                "stdio-{}",
                self.next_connection.fetch_add(1, Ordering::Relaxed)
            );
            let connection = Arc::new(ProcessConnection {
                id: id.clone(),
                child: tokio::sync::Mutex::new(child),
                stdin: tokio::sync::Mutex::new(stdin),
                pending,
                next_id: AtomicU64::new(1),
            });
            connection
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {"name": "polli", "version": env!("CARGO_PKG_VERSION")}
                    }),
                )
                .await?;
            connection
                .write(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
                .await?;
            self.connections
                .lock()
                .map_err(|error| error.to_string())?
                .insert(id.clone(), connection);
            Ok(id)
        })
    }

    fn list_tools(&self, connection: String) -> AcpFuture<'_, Vec<Value>> {
        Box::pin(async move {
            let connection = self.connection(&connection)?;
            let result = connection.request("tools/list", json!({})).await?;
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
            let connection = self.connection(&connection)?;
            connection
                .request("tools/call", json!({"name": tool, "arguments": arguments}))
                .await
        })
    }

    fn close(&self, connection: String) -> AcpFuture<'_, ()> {
        Box::pin(async move {
            let connection = self.connection(&connection)?;
            connection
                .child
                .lock()
                .await
                .kill()
                .await
                .map_err(|error| error.to_string())?;
            self.connections
                .lock()
                .map_err(|error| error.to_string())?
                .remove(&connection.id);
            Ok(())
        })
    }
}
