//! Minimal HTTP types mirroring the Fetch API surface the `agent.ts` handlers
//! use: a request with a JSON body, a response, and the `pollinations` fetch
//! callback the handlers call upstream through.

use serde_json::Value;

/// The incoming request. Only the JSON body is needed by the ported handlers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub body: String,
}

impl Request {
    pub fn new(body: &str) -> Self {
        Self {
            body: body.to_string(),
        }
    }

    /// `await request.json()`.
    pub fn json(&self) -> Result<Value, String> {
        serde_json::from_str(&self.body).map_err(|error| error.to_string())
    }
}

/// An outgoing response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: String,
    pub headers: Vec<(String, String)>,
}

impl Response {
    /// `Response.json(value, { status })`.
    pub fn json(status: u16, value: &Value) -> Self {
        Self {
            status,
            body: value.to_string(),
            headers: vec![("content-type".to_string(), "application/json".to_string())],
        }
    }

    /// `Response.json(value, { status, headers })`: JSON body with the given
    /// status and headers, adding `content-type: application/json` when the
    /// headers do not already carry one.
    pub fn json_with_headers(
        status: u16,
        value: &Value,
        mut headers: Vec<(String, String)>,
    ) -> Self {
        if !headers
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("content-type"))
        {
            headers.push(("content-type".to_string(), "application/json".to_string()));
        }
        Self {
            status,
            body: value.to_string(),
            headers,
        }
    }

    /// `new Response(body, { status })`.
    pub fn text(status: u16, body: &str) -> Self {
        Self {
            status,
            body: body.to_string(),
            headers: Vec::new(),
        }
    }

    /// `res.ok`.
    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// `await res.json()`.
    pub fn json_body(&self) -> Result<Value, String> {
        serde_json::from_str(&self.body).map_err(|error| error.to_string())
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// The init object passed to the `pollinations` callback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestInit {
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

impl RequestInit {
    pub fn post_json(body: &Value) -> Self {
        Self {
            method: "POST".to_string(),
            headers: vec![("Content-Type".to_string(), "application/json".to_string())],
            body: Some(body.to_string()),
        }
    }

    pub fn get() -> Self {
        Self {
            method: "GET".to_string(),
            headers: Vec::new(),
            body: None,
        }
    }

    pub fn body_json(&self) -> Result<Value, String> {
        let body = self.body.as_deref().unwrap_or("");
        serde_json::from_str(body).map_err(|error| error.to_string())
    }
}

/// A POST init with the given headers and a JSON body, as the handlers build
/// their upstream requests (header case matters to the recorded calls).
pub fn post_json(headers: &[(&str, &str)], body: &Value) -> RequestInit {
    RequestInit {
        method: "POST".to_string(),
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        body: Some(body.to_string()),
    }
}

/// The `pollinations(path, init)` callback: upstream calls go through this
/// trait so tests can mock them and no real network is ever touched.
pub trait Pollinations {
    fn call(&self, path: &str, init: Option<RequestInit>) -> Result<Response, String>;
}

/// JavaScript truthiness of a parsed JSON value (`if (value)`).
pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(boolean) => *boolean,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(string) => !string.is_empty(),
        // Arrays and objects are always truthy in JavaScript.
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JavaScript `String(number)` for JSON numbers, as used in template literals.
pub fn js_number_to_string(value: &Value) -> String {
    match value {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else if let Some(integer) = number.as_u64() {
                integer.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.is_finite() && float.fract() == 0.0 {
                    format!("{float:.0}")
                } else {
                    float.to_string()
                }
            } else {
                number.to_string()
            }
        }
        _ => value.to_string(),
    }
}

/// JavaScript `String(value)` for template-literal interpolation.
pub fn js_template_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(_) => js_number_to_string(value),
        Value::String(string) => string.clone(),
        Value::Array(items) => items
            .iter()
            .map(js_template_string)
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// `Number(value ?? 0)` for fields like catalog pricing.
pub fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(string)) => {
            let trimmed = string.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Bool(boolean)) => {
            if *boolean {
                1.0
            } else {
                0.0
            }
        }
        Some(_) => f64::NAN,
    }
}

/// `headers.set(name, value)`: replace case-insensitively or append.
pub fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    if let Some(existing) = headers
        .iter_mut()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
    {
        existing.1 = value.to_string();
    } else {
        headers.push((name.to_string(), value.to_string()));
    }
}

/// `headers.delete(name)`.
pub fn remove_header(headers: &mut Vec<(String, String)>, name: &str) {
    headers.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
}

/// `outputText`: concatenate the `output_text` parts of a responses payload.
pub fn output_text(response: &Value) -> String {
    let Some(output) = response.get("output").and_then(Value::as_array) else {
        return String::new();
    };
    let mut text = String::new();
    for item in output {
        let Some(parts) = item.get("content").and_then(Value::as_array) else {
            continue;
        };
        for part in parts {
            if part.get("type").and_then(Value::as_str) == Some("output_text") {
                if let Some(part_text) = part.get("text").and_then(Value::as_str) {
                    text.push_str(part_text);
                }
            }
        }
    }
    text
}
