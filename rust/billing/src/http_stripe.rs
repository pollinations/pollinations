//! Loopback-only HTTP Stripe adapter implemented with `std::net`.
//!
//! Endpoint URLs must use plain HTTP on a loopback host. The adapter never
//! contacts Stripe's real API and never reads credentials from the environment.

use crate::stripe::StripeBilling;
use crate::types::*;
use rust_decimal::Decimal;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpStream};
use std::time::Duration;

#[derive(Clone)]
struct HttpUrl {
    host: String,
    port: u16,
    path: String,
    host_header: String,
}

impl HttpUrl {
    fn parse(input: &str) -> Result<Self> {
        if input.chars().any(|character| character.is_control()) {
            return Err(error("Loopback URL contains control characters"));
        }
        let rest = input
            .strip_prefix("http://")
            .ok_or_else(|| error("Loopback URLs must use http://"))?;
        let (authority, path) = match rest.split_once('/') {
            Some((authority, path)) => (authority, format!("/{path}")),
            None => (rest, "/".to_owned()),
        };
        if authority.is_empty() || authority.contains('@') || rest.contains('#') {
            return Err(error("Invalid loopback URL authority"));
        }
        let (host, port) = parse_authority(authority)?;
        let is_loopback = host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<IpAddr>()
                .map(|address| address.is_loopback())
                .unwrap_or(false);
        if !is_loopback {
            return Err(error("Stripe HTTP endpoints must be loopback-only"));
        }
        let bracketed_host = if host.contains(':') {
            format!("[{host}]")
        } else {
            host.clone()
        };
        let host_header = if port == 80 {
            bracketed_host
        } else {
            format!("{bracketed_host}:{port}")
        };
        Ok(Self {
            host,
            port,
            path,
            host_header,
        })
    }

    fn with_path(&self, path: String) -> Self {
        let mut url = self.clone();
        url.path = path;
        url
    }
}

fn parse_authority(authority: &str) -> Result<(String, u16)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let Some((host, suffix)) = rest.split_once(']') else {
            return Err(error("Invalid bracketed loopback host"));
        };
        let port = match suffix {
            "" => 80,
            suffix => suffix
                .strip_prefix(':')
                .ok_or_else(|| error("Invalid loopback port"))?
                .parse::<u16>()
                .map_err(error)?,
        };
        if port == 0 {
            return Err(error("Loopback port must be nonzero"));
        }
        return Ok((host.to_owned(), port));
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, port.parse::<u16>().map_err(error)?),
        None => (authority, 80),
    };
    if host.is_empty() || port == 0 || host.contains(':') {
        return Err(error("Invalid loopback host or port"));
    }
    Ok((host.to_owned(), port))
}

fn join_path(base: &str, suffix: &str) -> String {
    let base = base.split('?').next().unwrap_or("").trim_end_matches('/');
    format!("{base}{suffix}")
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn endpoint_with_id(template: &HttpUrl, placeholder: &str, id: &str) -> HttpUrl {
    let encoded = percent_encode(id);
    let (path, query) = match template.path.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (template.path.as_str(), None),
    };
    let base = path.trim_end_matches('/');
    let mut path = if path.contains(placeholder) {
        path.replace(placeholder, &encoded)
    } else if base.is_empty() {
        format!("/{encoded}")
    } else {
        format!("{base}/{encoded}")
    };
    if let Some(query) = query {
        path.push('?');
        path.push_str(query);
    }
    template.with_path(path)
}

struct HttpResponse {
    status: u16,
    body: String,
}

fn read_chunked<R: BufRead>(reader: &mut R) -> Result<String> {
    let mut body = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).map_err(error)?;
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
            .map_err(error)?;
        if size == 0 {
            loop {
                line.clear();
                reader.read_line(&mut line).map_err(error)?;
                if line.trim().is_empty() {
                    break;
                }
            }
            break;
        }
        let mut bytes = vec![0; size];
        reader.read_exact(&mut bytes).map_err(error)?;
        body.extend_from_slice(&bytes);
        let mut ending = [0_u8; 2];
        reader.read_exact(&mut ending).map_err(error)?;
        if ending != *b"\r\n" {
            return Err(error("Invalid chunked HTTP response"));
        }
    }
    String::from_utf8(body).map_err(error)
}

fn read_http_response(stream: TcpStream) -> Result<HttpResponse> {
    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).map_err(error)?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| error("Invalid HTTP status line"))?;
    let mut content_length = None;
    let mut chunked = false;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).map_err(error)?;
        if line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                content_length = Some(value.trim().parse::<usize>().map_err(error)?);
            } else if name.eq_ignore_ascii_case("transfer-encoding")
                && value.trim().eq_ignore_ascii_case("chunked")
            {
                chunked = true;
            }
        }
    }
    let body = if chunked {
        read_chunked(&mut reader)?
    } else if let Some(length) = content_length {
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).map_err(error)?;
        String::from_utf8(bytes).map_err(error)?
    } else {
        let mut body = String::new();
        reader.read_to_string(&mut body).map_err(error)?;
        body
    };
    Ok(HttpResponse { status, body })
}

fn error(error: impl std::fmt::Display) -> BillingError {
    BillingError::Persistence(error.to_string())
}

#[derive(Debug)]
enum JsonValue {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    #[allow(dead_code)]
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

struct JsonParser<'a> {
    input: &'a str,
    position: usize,
}

impl<'a> JsonParser<'a> {
    fn parse(input: &'a str) -> Result<JsonValue> {
        let mut parser = Self { input, position: 0 };
        let value = parser.value()?;
        parser.whitespace();
        if parser.position != input.len() {
            return Err(error("Trailing data in loopback JSON response"));
        }
        Ok(value)
    }

    fn peek(&self) -> Option<u8> {
        self.input.as_bytes().get(self.position).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.position += 1;
        Some(byte)
    }

    fn whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.position += 1;
        }
    }

    fn value(&mut self) -> Result<JsonValue> {
        self.whitespace();
        match self.peek() {
            Some(b'{') => self.object(),
            Some(b'[') => self.array(),
            Some(b'"') => self.string().map(JsonValue::String),
            Some(b't') => {
                self.literal("true")?;
                Ok(JsonValue::Bool(true))
            }
            Some(b'f') => {
                self.literal("false")?;
                Ok(JsonValue::Bool(false))
            }
            Some(b'n') => {
                self.literal("null")?;
                Ok(JsonValue::Null)
            }
            Some(b'-') | Some(b'0'..=b'9') => self.number().map(JsonValue::Number),
            _ => Err(error("Invalid JSON value in loopback response")),
        }
    }

    fn object(&mut self) -> Result<JsonValue> {
        self.bump();
        self.whitespace();
        let mut values = BTreeMap::new();
        if self.peek() == Some(b'}') {
            self.bump();
            return Ok(JsonValue::Object(values));
        }
        loop {
            self.whitespace();
            let key = self.string()?;
            self.whitespace();
            if self.bump() != Some(b':') {
                return Err(error("Invalid JSON object separator"));
            }
            let value = self.value()?;
            values.insert(key, value);
            self.whitespace();
            match self.bump() {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err(error("Unterminated JSON object")),
            }
        }
        Ok(JsonValue::Object(values))
    }

    fn array(&mut self) -> Result<JsonValue> {
        self.bump();
        self.whitespace();
        let mut values = Vec::new();
        if self.peek() == Some(b']') {
            self.bump();
            return Ok(JsonValue::Array(values));
        }
        loop {
            values.push(self.value()?);
            self.whitespace();
            match self.bump() {
                Some(b',') => continue,
                Some(b']') => break,
                _ => return Err(error("Unterminated JSON array")),
            }
        }
        Ok(JsonValue::Array(values))
    }

    fn string(&mut self) -> Result<String> {
        if self.bump() != Some(b'"') {
            return Err(error("Expected JSON string"));
        }
        let mut output = String::new();
        loop {
            match self.peek() {
                Some(b'"') => {
                    self.bump();
                    return Ok(output);
                }
                Some(b'\\') => {
                    self.bump();
                    output.push(self.escape()?);
                }
                Some(0..=31) | None => {
                    return Err(error("Unterminated JSON string"));
                }
                Some(_) => {
                    let character = self.input[self.position..]
                        .chars()
                        .next()
                        .ok_or_else(|| error("Invalid JSON string"))?;
                    output.push(character);
                    self.position += character.len_utf8();
                }
            }
        }
    }

    fn escape(&mut self) -> Result<char> {
        match self.bump() {
            Some(b'"') => Ok('"'),
            Some(b'\\') => Ok('\\'),
            Some(b'/') => Ok('/'),
            Some(b'b') => Ok('\u{0008}'),
            Some(b'f') => Ok('\u{000c}'),
            Some(b'n') => Ok('\n'),
            Some(b'r') => Ok('\r'),
            Some(b't') => Ok('\t'),
            Some(b'u') => {
                let first = self.hex4()?;
                let code = if (0xd800..=0xdbff).contains(&first) {
                    if self.bump() != Some(b'\\') || self.bump() != Some(b'u') {
                        return Err(error("Missing low surrogate in JSON string"));
                    }
                    let second = self.hex4()?;
                    if !(0xdc00..=0xdfff).contains(&second) {
                        return Err(error("Invalid low surrogate in JSON string"));
                    }
                    0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00)
                } else if (0xdc00..=0xdfff).contains(&first) {
                    return Err(error("Unexpected low surrogate in JSON string"));
                } else {
                    first
                };
                char::from_u32(code).ok_or_else(|| error("Invalid Unicode escape in JSON"))
            }
            _ => Err(error("Invalid JSON escape")),
        }
    }

    fn hex4(&mut self) -> Result<u32> {
        let mut value = 0_u32;
        for _ in 0..4 {
            let digit = self
                .bump()
                .and_then(|byte| (byte as char).to_digit(16))
                .ok_or_else(|| error("Invalid Unicode escape in JSON"))?;
            value = value * 16 + digit;
        }
        Ok(value)
    }

    fn number(&mut self) -> Result<String> {
        let start = self.position;
        if self.peek() == Some(b'-') {
            self.bump();
        }
        let integer_start = self.position;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.bump();
        }
        if self.position == integer_start {
            return Err(error("Invalid JSON number"));
        }
        if self.peek() == Some(b'.') {
            self.bump();
            let fraction_start = self.position;
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.bump();
            }
            if self.position == fraction_start {
                return Err(error("Invalid JSON fraction"));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.bump();
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.bump();
            }
            let exponent_start = self.position;
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.bump();
            }
            if self.position == exponent_start {
                return Err(error("Invalid JSON exponent"));
            }
        }
        Ok(self.input[start..self.position].to_owned())
    }

    fn literal(&mut self, literal: &str) -> Result<()> {
        if !self.input[self.position..].starts_with(literal) {
            return Err(error("Invalid JSON literal"));
        }
        self.position += literal.len();
        Ok(())
    }
}

fn field<'a>(value: &'a JsonValue, key: &str) -> Option<&'a JsonValue> {
    match value {
        JsonValue::Object(values) => values.get(key),
        _ => None,
    }
}

fn field_text(value: &JsonValue, key: &str) -> Option<String> {
    match field(value, key) {
        Some(JsonValue::String(value)) | Some(JsonValue::Number(value)) => Some(value.clone()),
        _ => None,
    }
}

fn field_bool(value: &JsonValue, key: &str) -> Option<bool> {
    match field(value, key) {
        Some(JsonValue::Bool(value)) => Some(*value),
        Some(JsonValue::String(value)) if value == "true" => Some(true),
        Some(JsonValue::String(value)) if value == "false" => Some(false),
        _ => None,
    }
}

fn field_decimal(value: &JsonValue, key: &str) -> Option<Decimal> {
    field_text(value, key).and_then(|value| value.parse().ok())
}

fn field_i64(value: &JsonValue, key: &str) -> Option<i64> {
    field_text(value, key).and_then(|value| value.parse().ok())
}

fn metadata_text(value: &JsonValue, key: &str) -> Option<String> {
    field(value, "metadata").and_then(|metadata| field_text(metadata, key))
}

fn metadata_decimal(value: &JsonValue, key: &str) -> Option<Decimal> {
    field(value, "metadata").and_then(|metadata| field_decimal(metadata, key))
}

fn response_object<'a>(root: &'a JsonValue, kind: &str) -> &'a JsonValue {
    if let Some(value) = field(root, kind) {
        return value;
    }
    if let Some(data) = field(root, "data") {
        if let Some(value) = field(data, "object") {
            return value;
        }
        if let Some(value) = field(data, kind) {
            return value;
        }
    }
    root
}

fn event_text(root: &JsonValue, key: &str) -> Option<String> {
    field_text(root, key).or_else(|| field(root, "event").and_then(|event| field_text(event, key)))
}

fn required_text(value: Option<String>, name: &str) -> Result<String> {
    value.ok_or_else(|| error(format!("Missing {name} in loopback Stripe response")))
}

fn required_decimal(value: Option<Decimal>, name: &str) -> Result<Decimal> {
    value.ok_or_else(|| error(format!("Missing {name} in loopback Stripe response")))
}

fn required_i64(value: Option<i64>, name: &str) -> Result<i64> {
    value.ok_or_else(|| error(format!("Missing {name} in loopback Stripe response")))
}

fn json_string(value: &str) -> String {
    let mut escaped = String::new();
    for character in value.chars() {
        match character {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            character if character.is_control() => {
                escaped.push_str(&format!("\\u{:04x}", character as u32));
            }
            character => escaped.push(character),
        }
    }
    format!("\"{escaped}\"")
}

fn parse_created_invoice(body: &str) -> Result<String> {
    let root = JsonParser::parse(body)?;
    let object = response_object(&root, "invoice");
    required_text(
        field_text(object, "id").or_else(|| field_text(object, "invoice_id")),
        "invoice id",
    )
}

fn parse_verified_invoice(body: &str, requested_id: &str) -> Result<VerifiedAutoTopUpInvoice> {
    let root = JsonParser::parse(body)?;
    let object = response_object(&root, "invoice");
    let invoice_id = field_text(object, "id")
        .or_else(|| field_text(object, "invoice_id"))
        .unwrap_or_else(|| requested_id.to_owned());
    let attempt_id = required_text(
        field_text(object, "attempt_id").or_else(|| metadata_text(object, "attempt_id")),
        "attempt_id",
    )?;
    let user_id = required_text(
        field_text(object, "user_id").or_else(|| metadata_text(object, "user_id")),
        "user_id",
    )?;
    let amount_usd = required_decimal(
        field_decimal(object, "amount_usd").or_else(|| metadata_decimal(object, "amount_usd")),
        "amount_usd",
    )?;
    let total_cents = required_i64(
        field_i64(object, "total_cents")
            .or_else(|| field_i64(object, "amount_total"))
            .or_else(|| field_i64(object, "amount_paid"))
            .or_else(|| field_i64(object, "amount_due")),
        "total_cents",
    )?;
    let paid = if field(object, "paid").is_some() {
        field_bool(object, "paid").unwrap_or(false)
    } else {
        field_text(object, "status")
            .map(|status| status == "paid")
            .unwrap_or(false)
    };
    Ok(VerifiedAutoTopUpInvoice {
        invoice_id,
        attempt_id,
        user_id,
        amount_usd,
        total_cents,
        paid,
    })
}

fn parse_verified_checkout(body: &str, requested_id: &str) -> Result<VerifiedCheckoutSession> {
    let root = JsonParser::parse(body)?;
    let object = response_object(&root, "session");
    let session_id = field_text(object, "id")
        .or_else(|| field_text(object, "session_id"))
        .unwrap_or_else(|| requested_id.to_owned());
    let event_id = event_text(&root, "event_id")
        .or_else(|| event_text(&root, "id"))
        .unwrap_or_else(|| session_id.clone());
    let event_type = event_text(&root, "event_type")
        .or_else(|| event_text(&root, "type"))
        .unwrap_or_else(|| CHECKOUT_SESSION_COMPLETED_EVENT.to_owned());
    let user_id = required_text(
        field_text(object, "user_id")
            .or_else(|| metadata_text(object, "user_id"))
            .or_else(|| field_text(object, "client_reference_id")),
        "user_id",
    )?;
    let pollen_credited = required_decimal(
        field_decimal(object, "pollen_credited")
            .or_else(|| metadata_decimal(object, "pollen_credited")),
        "pollen_credited",
    )?;
    let paid = if field(object, "paid").is_some() {
        field_bool(object, "paid").unwrap_or(false)
    } else if field(object, "payment_status").is_some() {
        field_text(object, "payment_status")
            .map(|status| status == "paid")
            .unwrap_or(false)
    } else {
        field_text(object, "status")
            .map(|status| status == "complete" || status == "paid")
            .unwrap_or(false)
    };
    Ok(VerifiedCheckoutSession {
        session_id,
        event_id,
        event_type,
        user_id,
        pollen_credited,
        paid,
    })
}

/// HTTP implementation of `StripeBilling` for a local loopback mock server.
pub struct LoopbackHttpStripe {
    create_invoice_url: HttpUrl,
    verify_invoice_url: HttpUrl,
    verify_checkout_url: HttpUrl,
    mock_api_key: String,
}

impl LoopbackHttpStripe {
    /// Use a loopback base URL and conventional `/v1` endpoint paths.
    pub fn new(base_url: impl AsRef<str>, mock_api_key: impl Into<String>) -> Result<Self> {
        let base = HttpUrl::parse(base_url.as_ref())?;
        let create_invoice_url = base.with_path(join_path(&base.path, "/v1/invoices"));
        let verify_invoice_url = base.with_path(join_path(&base.path, "/v1/invoices/{invoice_id}"));
        let verify_checkout_url =
            base.with_path(join_path(&base.path, "/v1/checkout/sessions/{session_id}"));
        Self::from_urls(
            create_invoice_url,
            verify_invoice_url,
            verify_checkout_url,
            mock_api_key,
        )
    }

    /// Use caller-supplied loopback endpoint URLs. Verification URLs may contain
    /// `{invoice_id}` or `{session_id}` placeholders; otherwise the id is appended.
    pub fn with_endpoints(
        create_invoice_url: impl AsRef<str>,
        verify_invoice_url: impl AsRef<str>,
        verify_checkout_url: impl AsRef<str>,
        mock_api_key: impl Into<String>,
    ) -> Result<Self> {
        Self::from_urls(
            HttpUrl::parse(create_invoice_url.as_ref())?,
            HttpUrl::parse(verify_invoice_url.as_ref())?,
            HttpUrl::parse(verify_checkout_url.as_ref())?,
            mock_api_key,
        )
    }

    fn from_urls(
        create_invoice_url: HttpUrl,
        verify_invoice_url: HttpUrl,
        verify_checkout_url: HttpUrl,
        mock_api_key: impl Into<String>,
    ) -> Result<Self> {
        let mock_api_key = mock_api_key.into();
        if mock_api_key.is_empty() || mock_api_key.chars().any(|character| character.is_control()) {
            return Err(error(
                "Mock Stripe credentials must be nonempty and header-safe",
            ));
        }
        Ok(Self {
            create_invoice_url,
            verify_invoice_url,
            verify_checkout_url,
            mock_api_key,
        })
    }

    fn request(&self, method: &str, url: &HttpUrl, body: Option<String>) -> Result<HttpResponse> {
        let mut stream = TcpStream::connect((url.host.as_str(), url.port)).map_err(error)?;
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .map_err(error)?;
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(error)?;
        let body = body.unwrap_or_default();
        let mut request = format!(
            "{method} {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nAccept: application/json\r\nConnection: close\r\n",
            url.path, url.host_header, self.mock_api_key
        );
        if !body.is_empty() {
            request.push_str("Content-Type: application/json\r\n");
        }
        request.push_str(&format!("Content-Length: {}\r\n\r\n{body}", body.len()));
        stream.write_all(request.as_bytes()).map_err(error)?;
        read_http_response(stream)
    }

    fn ensure_success(response: &HttpResponse) -> Result<()> {
        if (200..300).contains(&response.status) {
            Ok(())
        } else {
            Err(error(format!(
                "Loopback Stripe returned HTTP {}",
                response.status
            )))
        }
    }
}

impl StripeBilling for LoopbackHttpStripe {
    fn create_auto_top_up_invoice(&mut self, request: &CreateAutoTopUpInvoice) -> Result<String> {
        let amount = request.amount_usd.to_string();
        let body = format!(
            "{{\"attempt_id\":{},\"user_id\":{},\"amount_usd\":{},\"total_cents\":{},\"metadata\":{{\"attempt_id\":{},\"user_id\":{},\"amount_usd\":{}}}}}",
            json_string(&request.attempt_id),
            json_string(&request.user_id),
            json_string(&amount),
            request.total_cents,
            json_string(&request.attempt_id),
            json_string(&request.user_id),
            json_string(&amount),
        );
        let response = self.request("POST", &self.create_invoice_url, Some(body))?;
        Self::ensure_success(&response)?;
        parse_created_invoice(&response.body)
    }

    fn verify_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<VerifiedAutoTopUpInvoice>> {
        let url = endpoint_with_id(&self.verify_invoice_url, "{invoice_id}", invoice_id);
        let response = self.request("GET", &url, None)?;
        if response.status == 404 || response.body.trim() == "null" {
            return Ok(None);
        }
        Self::ensure_success(&response)?;
        parse_verified_invoice(&response.body, invoice_id).map(Some)
    }

    fn verify_checkout_session(
        &mut self,
        session_id: &str,
    ) -> Result<Option<VerifiedCheckoutSession>> {
        let url = endpoint_with_id(&self.verify_checkout_url, "{session_id}", session_id);
        let response = self.request("GET", &url, None)?;
        if response.status == 404 || response.body.trim() == "null" {
            return Ok(None);
        }
        Self::ensure_success(&response)?;
        parse_verified_checkout(&response.body, session_id).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn chunked_body_is_decoded_after_reassembly() {
        let body = "{\"x\":\"é\"}";
        let bytes = body.as_bytes();
        let split = bytes.iter().position(|byte| *byte == 0xc3).unwrap() + 1;
        let mut wire = Vec::new();
        for chunk in [&bytes[..split], &bytes[split..]] {
            wire.extend_from_slice(format!("{:X}\r\n", chunk.len()).as_bytes());
            wire.extend_from_slice(chunk);
            wire.extend_from_slice(b"\r\n");
        }
        wire.extend_from_slice(b"0\r\n\r\n");
        let mut cursor = Cursor::new(wire);
        assert_eq!(read_chunked(&mut cursor).unwrap(), body);
    }
}
