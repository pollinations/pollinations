use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::dispatch::ToolError;

/// Cooperative cancellation shared by a response and its producer/consumer.
/// Clones refer to the same cancellation state.
#[derive(Clone, Debug, Default)]
pub struct CancellationToken {
    cancelled: Arc<AtomicBool>,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
    pub retry: Option<u64>,
}

impl SseEvent {
    pub fn new(data: impl Into<String>) -> Self {
        Self {
            event: None,
            data: data.into(),
            id: None,
            retry: None,
        }
    }

    pub fn data(data: impl Into<String>) -> Self {
        Self::new(data)
    }

    pub fn with_event(mut self, event: impl Into<String>) -> Self {
        self.event = Some(event.into());
        self
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    pub fn with_retry(mut self, retry: u64) -> Self {
        self.retry = Some(retry);
        self
    }

    /// Encode one standards-compliant SSE event, including its blank line.
    pub fn to_bytes(&self) -> Vec<u8> {
        self.encode().into_bytes()
    }

    pub fn encode(&self) -> String {
        let mut output = String::new();
        if let Some(event) = &self.event {
            output.push_str("event: ");
            output.push_str(&field_value(event));
            output.push('\n');
        }
        if let Some(id) = &self.id {
            output.push_str("id: ");
            output.push_str(&field_value(id));
            output.push('\n');
        }
        if let Some(retry) = self.retry {
            output.push_str(&format!("retry: {retry}\n"));
        }
        let data = self.data.replace("\r\n", "\n").replace('\r', "\n");
        for line in data.split('\n') {
            output.push_str("data: ");
            output.push_str(line);
            output.push('\n');
        }
        output.push('\n');
        output
    }
}

fn field_value(value: &str) -> String {
    value.replace(['\r', '\n'], " ")
}

/// Incremental SSE parser. It accepts CR, LF, and CRLF input and leaves an
/// incomplete event buffered until a later chunk arrives.
#[derive(Default)]
pub struct SseDecoder {
    buffer: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    has_data: bool,
    id: Option<String>,
    retry: Option<u64>,
    skip_lf: bool,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<SseEvent>, ToolError> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        loop {
            if self.skip_lf && !self.buffer.is_empty() {
                if self.buffer.first() == Some(&b'\n') {
                    self.buffer.drain(..1);
                }
                self.skip_lf = false;
            }
            let Some(index) = self
                .buffer
                .iter()
                .position(|byte| matches!(byte, b'\r' | b'\n'))
            else {
                break;
            };
            let delimiter = self.buffer[index];
            let line = self.buffer.drain(..index).collect::<Vec<_>>();
            self.buffer.drain(..1);
            if delimiter == b'\r' {
                self.skip_lf = true;
            }
            if let Some(event) = self.consume_line(&line)? {
                events.push(event);
            }
        }
        Ok(events)
    }

    pub fn push_data(&mut self, chunk: &[u8]) -> Result<Vec<String>, ToolError> {
        Ok(self
            .push(chunk)?
            .into_iter()
            .map(|event| event.data)
            .collect())
    }

    fn consume_line(&mut self, line: &[u8]) -> Result<Option<SseEvent>, ToolError> {
        let line = std::str::from_utf8(line)
            .map_err(|_| ToolError::new("SSE stream is not valid UTF-8"))?;
        if line.is_empty() {
            if !self.has_data {
                self.reset_event();
                return Ok(None);
            }
            let event = SseEvent {
                event: self.event.take(),
                data: self.data.join("\n"),
                id: self.id.clone(),
                retry: self.retry,
            };
            self.data.clear();
            self.has_data = false;
            return Ok(Some(event));
        }
        if line.starts_with(':') {
            return Ok(None);
        }
        let (field, value) = line
            .split_once(':')
            .map(|(field, value)| (field, value.strip_prefix(' ').unwrap_or(value)))
            .unwrap_or((line, ""));
        match field {
            "data" => {
                self.data.push(value.to_owned());
                self.has_data = true;
            }
            "event" => self.event = Some(value.to_owned()),
            "id" if !value.contains('\0') => self.id = Some(value.to_owned()),
            "retry" => {
                if let Ok(retry) = value.parse::<u64>() {
                    self.retry = Some(retry);
                }
            }
            _ => {}
        }
        Ok(None)
    }

    fn reset_event(&mut self) {
        self.event = None;
        self.data.clear();
        self.has_data = false;
    }
}

pub type SseStreamItem = Result<SseEvent, ToolError>;

/// A response whose body is yielded as SSE events instead of being buffered.
/// Dropping the response drops its reader; cancelling the token stops iteration.
pub struct SseResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    stream: Box<dyn Iterator<Item = SseStreamItem> + Send>,
    cancellation: CancellationToken,
}

impl fmt::Debug for SseResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SseResponse")
            .field("status", &self.status)
            .field("headers", &self.headers)
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl SseResponse {
    pub fn new<I>(status: u16, events: I) -> Self
    where
        I: IntoIterator<Item = SseEvent> + Send + 'static,
        I::IntoIter: Send + 'static,
    {
        Self::with_headers(status, BTreeMap::new(), events)
    }

    pub fn from_events<I>(status: u16, events: I) -> Self
    where
        I: IntoIterator<Item = SseEvent> + Send + 'static,
        I::IntoIter: Send + 'static,
    {
        Self::new(status, events)
    }

    pub fn with_headers<I>(status: u16, headers: BTreeMap<String, String>, events: I) -> Self
    where
        I: IntoIterator<Item = SseEvent> + Send + 'static,
        I::IntoIter: Send + 'static,
    {
        let stream = events.into_iter().map(Ok);
        Self::from_results(status, headers, stream, CancellationToken::new())
    }

    pub fn from_results<I>(
        status: u16,
        mut headers: BTreeMap<String, String>,
        events: I,
        cancellation: CancellationToken,
    ) -> Self
    where
        I: Iterator<Item = SseStreamItem> + Send + 'static,
    {
        set_default_header(&mut headers, "Content-Type", "text/event-stream");
        set_default_header(&mut headers, "Cache-Control", "no-cache");
        Self {
            status,
            headers,
            stream: Box::new(events),
            cancellation,
        }
    }

    pub fn from_reader<R>(
        status: u16,
        mut headers: BTreeMap<String, String>,
        reader: R,
        cancellation: CancellationToken,
    ) -> Self
    where
        R: Read + Send + 'static,
    {
        set_default_header(&mut headers, "Content-Type", "text/event-stream");
        set_default_header(&mut headers, "Cache-Control", "no-cache");
        let stream = ReaderSseStream::new(reader, cancellation.clone());
        Self {
            status,
            headers,
            stream: Box::new(stream),
            cancellation,
        }
    }

    /// Decode an already buffered SSE body. Network adapters should use
    /// `from_reader` so body bytes are not collected before the first event.
    pub fn from_bytes(
        status: u16,
        headers: BTreeMap<String, String>,
        body: &[u8],
        cancellation: CancellationToken,
    ) -> Result<Self, ToolError> {
        let mut decoder = SseDecoder::new();
        let events = decoder.push(body)?;
        Ok(Self::from_results(
            status,
            headers,
            events.into_iter().map(Ok).collect::<Vec<_>>().into_iter(),
            cancellation,
        ))
    }

    pub fn next_event(&mut self) -> Option<SseStreamItem> {
        self.next()
    }

    pub fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancellation.is_cancelled()
    }

    pub fn cancellation_token(&self) -> CancellationToken {
        self.cancellation.clone()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// Collect only for tests or callers that explicitly want a buffered body.
    pub fn into_bytes(mut self) -> Result<Vec<u8>, ToolError> {
        let mut output = Vec::new();
        for event in self.by_ref() {
            output.extend_from_slice(&event?.to_bytes());
        }
        Ok(output)
    }
}

impl Iterator for SseResponse {
    type Item = SseStreamItem;

    fn next(&mut self) -> Option<Self::Item> {
        if self.cancellation.is_cancelled() {
            return None;
        }
        self.stream.next()
    }
}

struct ReaderSseStream<R> {
    reader: R,
    decoder: SseDecoder,
    pending: VecDeque<SseStreamItem>,
    cancellation: CancellationToken,
    eof: bool,
    failed: bool,
}

impl<R: Read> ReaderSseStream<R> {
    fn new(reader: R, cancellation: CancellationToken) -> Self {
        Self {
            reader,
            decoder: SseDecoder::new(),
            pending: VecDeque::new(),
            cancellation,
            eof: false,
            failed: false,
        }
    }
}

impl<R: Read> Iterator for ReaderSseStream<R> {
    type Item = SseStreamItem;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(event) = self.pending.pop_front() {
                return Some(event);
            }
            if self.cancellation.is_cancelled() || self.eof || self.failed {
                return None;
            }
            let mut buffer = [0u8; 8192];
            match self.reader.read(&mut buffer) {
                Ok(0) => self.eof = true,
                Ok(count) => match self.decoder.push(&buffer[..count]) {
                    Ok(events) => self.pending.extend(events.into_iter().map(Ok)),
                    Err(error) => {
                        self.failed = true;
                        return Some(Err(error));
                    }
                },
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(error) => {
                    self.failed = true;
                    return Some(Err(ToolError::new(error.to_string())));
                }
            }
        }
    }
}

fn set_default_header(headers: &mut BTreeMap<String, String>, name: &str, value: &str) {
    if !headers
        .keys()
        .any(|existing| existing.eq_ignore_ascii_case(name))
    {
        headers.insert(name.to_owned(), value.to_owned());
    }
}
