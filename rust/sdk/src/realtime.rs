use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use pollinations_types::sdk::{PollinationsError, DEFAULT_BASE_URL};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::Message;

use crate::{JsonObject, Result};

pub const DEFAULT_REALTIME_MODEL: &str = "openai/gpt-realtime-2.1";

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RealtimeOptions {
    /// Secret key sent in the WebSocket query string. No environment fallback
    /// is performed by the native crate.
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    /// Initial session configuration, sent as the first `session.update` event.
    pub session: Option<JsonObject>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RealtimeEvent {
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl RealtimeEvent {
    pub fn new(event_type: impl Into<String>) -> Self {
        Self {
            r#type: event_type.into(),
            extra: JsonObject::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeClose {
    pub code: u16,
    pub reason: String,
}

/// A native realtime WebSocket session. `subscribe` provides independent
/// event listeners; `next_event` is a convenience for sequential consumers.
pub struct RealtimeSession {
    command_tx: mpsc::Sender<RealtimeCommand>,
    events: broadcast::Sender<RealtimeEvent>,
    event_rx: tokio::sync::Mutex<broadcast::Receiver<RealtimeEvent>>,
    closed_rx: watch::Receiver<Option<RealtimeClose>>,
    open: Arc<AtomicBool>,
}

enum RealtimeCommand {
    Send(String),
    Close,
}

/// Build the realtime WebSocket URL, preserving reverse-proxy path prefixes.
pub fn realtime_url(options: &RealtimeOptions) -> Result<String> {
    let api_key = options
        .api_key
        .as_deref()
        .filter(|key| !key.is_empty())
        .ok_or_else(|| {
            realtime_error(
                "API key is required. Get one for free at https://enter.pollinations.ai/keys",
                "API_KEY",
                401,
            )
        })?;
    if api_key.starts_with("pk_") || api_key.starts_with("sess_") || api_key.starts_with("ag_") {
        return Err(realtime_error(
            "A realtime session needs a secret key (sk_), not an app key or a session token",
            "API_KEY",
            401,
        ));
    }
    let base = options
        .base_url
        .as_deref()
        .unwrap_or(DEFAULT_BASE_URL)
        .trim_end_matches('/');
    let mut url = url::Url::parse(&format!("{base}/v1/realtime"))
        .map_err(|error| realtime_error(error.to_string(), "REALTIME_URL", 400))?;
    let scheme = match url.scheme() {
        "http" | "ws" => "ws",
        _ => "wss",
    };
    url.set_scheme(scheme)
        .map_err(|_| realtime_error("Invalid realtime base URL", "REALTIME_URL", 400))?;
    set_query_param(
        &mut url,
        "model",
        options.model.as_deref().unwrap_or(DEFAULT_REALTIME_MODEL),
    );
    set_query_param(&mut url, "key", api_key);
    Ok(url.to_string())
}

/// Open a realtime socket and send the optional initial session configuration.
pub async fn connect_realtime(options: RealtimeOptions) -> Result<RealtimeSession> {
    let url = realtime_url(&options)?;
    let (socket, _) = tokio_tungstenite::connect_async(url.as_str())
        .await
        .map_err(|error| realtime_error(error.to_string(), "REALTIME_CONNECT_FAILED", 0))?;
    let (mut sink, mut stream) = socket.split();
    if let Some(session) = options.session {
        let update = serde_json::json!({ "type": "session.update", "session": session });
        let text = serde_json::to_string(&update)
            .map_err(|error| realtime_error(error.to_string(), "REALTIME_CONNECT_FAILED", 0))?;
        sink.send(Message::Text(text))
            .await
            .map_err(|error| realtime_error(error.to_string(), "REALTIME_CONNECT_FAILED", 0))?;
    }

    let (command_tx, mut command_rx) = mpsc::channel(32);
    let (event_tx, event_rx) = broadcast::channel(64);
    let (closed_tx, closed_rx) = watch::channel(None);
    let open = Arc::new(AtomicBool::new(true));
    let task_open = Arc::clone(&open);
    let task_events = event_tx.clone();
    tokio::spawn(async move {
        let mut close = RealtimeClose {
            code: 1006,
            reason: "realtime connection closed".to_string(),
        };
        loop {
            tokio::select! {
                command = command_rx.recv() => {
                    match command {
                        Some(RealtimeCommand::Send(text)) => {
                            if let Err(error) = sink.send(Message::Text(text)).await {
                                close = RealtimeClose {
                                    code: 1006,
                                    reason: error.to_string(),
                                };
                                break;
                            }
                        }
                        Some(RealtimeCommand::Close) | None => {
                            let _ = sink.close().await;
                            close = RealtimeClose {
                                code: 1000,
                                reason: String::new(),
                            };
                            break;
                        }
                    }
                }
                message = stream.next() => {
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            if let Some(event) = parse_realtime_event(&text.to_string()) {
                                let _ = task_events.send(event);
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            close = frame
                                .map(|frame| RealtimeClose {
                                    code: frame.code.into(),
                                    reason: frame.reason.to_string(),
                                })
                                .unwrap_or(RealtimeClose {
                                    code: 1005,
                                    reason: String::new(),
                                });
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(error)) => {
                            close = RealtimeClose {
                                code: 1006,
                                reason: error.to_string(),
                            };
                            break;
                        }
                        None => break,
                    }
                }
            }
        }
        task_open.store(false, Ordering::SeqCst);
        let _ = closed_tx.send(Some(close));
    });

    Ok(RealtimeSession {
        command_tx,
        events: event_tx,
        event_rx: tokio::sync::Mutex::new(event_rx),
        closed_rx,
        open,
    })
}

impl RealtimeSession {
    /// Queue one client event for sending. Serialization happens before the
    /// event enters the background transport task.
    pub async fn send(&self, event: RealtimeEvent) -> Result<()> {
        if !self.open.load(Ordering::SeqCst) {
            return Err(realtime_error(
                "The realtime session is not open.",
                "REALTIME_CLOSED",
                0,
            ));
        }
        let text = serde_json::to_string(&event)
            .map_err(|error| realtime_error(error.to_string(), "REALTIME_SEND_FAILED", 0))?;
        self.command_tx
            .send(RealtimeCommand::Send(text))
            .await
            .map_err(|_| realtime_error("The realtime session is not open.", "REALTIME_CLOSED", 0))
    }

    /// Subscribe to all valid JSON realtime events, including events of any
    /// type. Filter on `RealtimeEvent::r#type` for type-specific listeners.
    pub fn subscribe(&self) -> broadcast::Receiver<RealtimeEvent> {
        self.events.subscribe()
    }

    /// Receive the next event for sequential consumers.
    pub async fn next_event(&self) -> Result<RealtimeEvent> {
        let mut receiver = self.event_rx.lock().await;
        receiver.recv().await.map_err(|error| {
            realtime_error(
                format!("Realtime event stream closed: {error}"),
                "REALTIME_STREAM_CLOSED",
                0,
            )
        })
    }

    /// Close the socket. The close frame/background task records the close
    /// reason for `closed()`.
    pub async fn close(&self) {
        self.open.store(false, Ordering::SeqCst);
        let _ = self.command_tx.send(RealtimeCommand::Close).await;
    }

    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    /// Wait for the socket to close and return its code and reason.
    pub async fn closed(&self) -> RealtimeClose {
        let mut receiver = self.closed_rx.clone();
        if let Some(close) = receiver.borrow().clone() {
            return close;
        }
        while receiver.changed().await.is_ok() {
            if let Some(close) = receiver.borrow().clone() {
                return close;
            }
        }
        RealtimeClose {
            code: 1006,
            reason: "realtime connection closed".to_string(),
        }
    }
}

fn parse_realtime_event(text: &str) -> Option<RealtimeEvent> {
    let value: Value = serde_json::from_str(text).ok()?;
    let mut object = value.as_object()?.clone();
    let event_type = object.remove("type")?.as_str()?.to_string();
    Some(RealtimeEvent {
        r#type: event_type,
        extra: object,
    })
}

fn set_query_param(url: &mut url::Url, key: &str, value: &str) {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .into_owned()
        .filter(|(name, _)| name != key)
        .collect();
    pairs.push((key.to_string(), value.to_string()));
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in pairs {
        serializer.append_pair(&name, &value);
    }
    url.set_query(Some(&serializer.finish()));
}

/// Convert float samples in [-1, 1] to little-endian PCM16 base64.
pub fn pcm16_to_base64(samples: &[f32]) -> String {
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for sample in samples {
        let sample = if sample.is_nan() {
            0.0
        } else {
            sample.clamp(-1.0, 1.0)
        };
        let value = if sample < 0.0 {
            sample * 32_768.0
        } else {
            sample * 32_767.0
        };
        bytes.extend_from_slice(&(value as i16).to_le_bytes());
    }
    BASE64.encode(bytes)
}

/// Decode base64 PCM16 into float samples in [-1, 1]. A trailing odd byte is
/// ignored, matching the TypeScript helper's floor(length / 2) behavior.
pub fn base64_to_pcm16(base64: &str) -> Result<Vec<f32>> {
    let compact: String = base64
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = BASE64
        .decode(compact)
        .map_err(|_| realtime_error("Invalid base64 PCM16 data", "INVALID_INPUT", 400))?;
    Ok(bytes
        .chunks_exact(2)
        .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]) as f32 / 32_768.0)
        .collect())
}

fn realtime_error(
    message: impl Into<String>,
    code: impl Into<String>,
    status: u16,
) -> PollinationsError {
    PollinationsError {
        message: message.into(),
        code: code.into(),
        status,
        details: None,
        request_id: None,
        retry_after: None,
    }
}
