use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use url::Url;

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{
    build_url, fetch_media_link, fetch_response_with_auth, GatewayAdapter, GatewayRequest,
};
use crate::handler_utils::{arguments_object, required_string, text_result};
use crate::http_transport::LoopbackGatewayAdapter;
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

const AUDIO_MAX_BYTES: usize = 50 * 1024 * 1024;
const BOUNDARY: &str = "----pollinations-mcp-audio-boundary";

pub struct TranscribeAudioHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl TranscribeAudioHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for TranscribeAudioHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        let arguments = arguments_object(arguments)?;
        let source = prepare_source(
            self.gateway.as_ref(),
            &self.api_base_url,
            arguments,
            context,
        )?;
        let fields = arguments
            .iter()
            .filter(|(name, _)| name.as_str() != "source")
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect::<Map<_, _>>();
        let (content_type, body) = multipart(fields, &source);
        let url = build_url(&self.api_base_url, "/v1/audio/transcriptions", &[])?;
        let response = fetch_response_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "POST")
                .with_header("Content-Type", content_type)
                .with_body(body),
            Some(context),
        )?;
        let response_format = arguments.get("response_format").and_then(Value::as_str);
        if response_format.is_some_and(|format| format != "json") {
            return Ok(text_result(response.body_text()));
        }
        let result: Value = serde_json::from_slice(&response.body)
            .map_err(|error| ToolError::new(error.to_string()))?;
        let text = result
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::new("Transcription returned no text"))?;
        let mut usage = Map::new();
        if let Some(value) = result.get("usage").filter(|value| !value.is_null()) {
            usage.insert("usage".to_owned(), value.clone());
        }
        Ok(ToolResult::success(vec![
            ContentBlock::text(text),
            ContentBlock::text(pretty(&Value::Object(usage))),
        ]))
    }
}

macro_rules! speech_handler {
    ($handler:ident, $definition:ident, $tool:literal, $endpoint:literal, $label:literal) => {
        pub struct $handler {
            gateway: Arc<dyn GatewayAdapter>,
            api_base_url: String,
        }

        impl $handler {
            pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
                Self {
                    gateway,
                    api_base_url: api_base_url.into(),
                }
            }
        }

        impl ToolHandler for $handler {
            fn handle(
                &self,
                arguments: &Value,
                context: &RequestContext,
            ) -> Result<ToolResult, ToolError> {
                let arguments = arguments_object(arguments)?;
                let source = prepare_source(
                    self.gateway.as_ref(),
                    &self.api_base_url,
                    arguments,
                    context,
                )?;
                let fields = arguments
                    .iter()
                    .filter(|(name, _)| name.as_str() != "source")
                    .map(|(name, value)| (name.clone(), value.clone()))
                    .collect::<Map<_, _>>();
                let (content_type, body) = multipart(fields, &source);
                let url = build_url(&self.api_base_url, $endpoint, &[])?;
                let link = fetch_media_link(
                    self.gateway.as_ref(),
                    GatewayRequest::new(url, "POST")
                        .with_header("Content-Type", content_type)
                        .with_body(body),
                    Some(context),
                )?;
                let metadata = json!({ "url": link.media_url, "mimeType": link.content_type });
                Ok(ToolResult::success(vec![
                    ContentBlock::resource_link(
                        link.media_url,
                        $label,
                        link.content_type,
                    ),
                    ContentBlock::text(pretty(&metadata)),
                ]))
            }
        }

        pub fn $definition() -> ToolDefinition {
            ToolDefinition::new(
                $tool,
                concat!($label, " from a loopback audio source in the safe local transport."),
                json!({
                    "type": "object",
                    "properties": {
                        "source": { "type": "string" },
                        "model": { "type": "string" },
                        "voice": { "type": "string" }
                    },
                    "required": ["source"]
                }),
            )
        }
    };
}

speech_handler!(
    IsolateSpeechHandler,
    isolate_speech_definition,
    "isolateSpeech",
    "/v1/audio/voice-isolator",
    "Isolated speech"
);
speech_handler!(
    ChangeVoiceHandler,
    change_voice_definition,
    "changeVoice",
    "/v1/audio/voice-changer",
    "Voice-changed audio"
);
speech_handler!(
    SeparateStemsHandler,
    separate_stems_definition,
    "separateStems",
    "/alpha/audio/stem-separation",
    "Separated stems"
);

pub fn transcribe_audio_definition() -> ToolDefinition {
    ToolDefinition::new(
        "transcribeAudio",
        "Transcribe spoken audio from a loopback HTTP source in the safe local transport.",
        json!({
            "type": "object",
            "properties": {
                "source": { "type": "string" },
                "model": { "type": "string" },
                "language": { "type": "string" },
                "response_format": { "type": "string" }
            },
            "required": ["source"]
        }),
    )
}

struct SourceAudio {
    bytes: Vec<u8>,
    content_type: String,
    filename: String,
}

fn prepare_source(
    gateway: &dyn GatewayAdapter,
    api_base_url: &str,
    arguments: &Map<String, Value>,
    context: &RequestContext,
) -> Result<SourceAudio, ToolError> {
    context.require_api_key()?;
    let source = required_string(arguments, "source")?;
    let url = Url::parse(source).map_err(|_| invalid_source())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid_source());
    }
    let address = loopback_address(&url).ok_or_else(invalid_source)?;
    if url.scheme() != "http" {
        return Err(ToolError::new(
            "Loopback audio sources must use plain HTTP in the safe local transport",
        ));
    }
    let key_check = build_url(api_base_url, "/account/key", &[])?;
    fetch_response_with_auth(
        gateway,
        GatewayRequest::new(key_check, "GET"),
        Some(context),
    )?;
    let adapter = LoopbackGatewayAdapter::new(address)?;
    let response = adapter.send(GatewayRequest::new(url.as_str(), "GET"))?;
    if (300..400).contains(&response.status) {
        return Err(ToolError::new(
            "Source audio URL redirects. Use the final, directly accessible URL.",
        ));
    }
    if !(200..300).contains(&response.status) {
        return Err(ToolError::new(format!(
            "Source returned HTTP {}",
            response.status
        )));
    }
    if response.body.len() > AUDIO_MAX_BYTES {
        return Err(ToolError::new("Source audio must be 50 MB or smaller."));
    }
    let content_type = response
        .header("content-type")
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_owned();
    let filename = url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|segment| !segment.is_empty())
        .unwrap_or("audio")
        .to_owned();
    Ok(SourceAudio {
        bytes: response.body,
        content_type,
        filename,
    })
}

fn invalid_source() -> ToolError {
    ToolError::new(
        "source must be a loopback HTTP URL without credentials in the safe local transport",
    )
}

fn loopback_address(url: &Url) -> Option<SocketAddr> {
    let host = url.host_str()?;
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let ip = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::from([127, 0, 0, 1])
    } else {
        host.parse::<IpAddr>().ok()?
    };
    if !ip.is_loopback() {
        return None;
    }
    Some(SocketAddr::new(ip, url.port_or_known_default()?))
}

fn multipart(fields: Map<String, Value>, source: &SourceAudio) -> (String, Vec<u8>) {
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
            escape_multipart(&source.filename),
            escape_multipart(&source.content_type)
        )
        .as_bytes(),
    );
    body.extend_from_slice(&source.bytes);
    body.extend_from_slice(b"\r\n");
    for (name, value) in fields {
        if value.is_null() {
            continue;
        }
        let value = match value {
            Value::String(value) => value,
            other => other.to_string(),
        };
        body.extend_from_slice(
            format!(
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{}\"\r\n\r\n{}\r\n",
                escape_multipart(&name),
                field_text(&value)
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={BOUNDARY}"), body)
}

fn escape_multipart(value: &str) -> String {
    value.replace(['\r', '\n', '"'], " ").replace('\\', "\\\\")
}

fn field_text(value: &str) -> String {
    value.replace(['\r', '\n'], "")
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_owned())
}
