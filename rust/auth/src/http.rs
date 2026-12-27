//! Framework-neutral HTTP request and response values.

use serde::Serialize;
use url::Url;

use crate::{AuthError, Result};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub url: Url,
    pub headers: Vec<(String, String)>,
}

impl HttpRequest {
    pub fn new(method: impl Into<String>, url: Url) -> Self {
        Self {
            method: method.into(),
            url,
            headers: Vec::new(),
        }
    }

    /// Build an owned request from framework-supplied URL parts.
    ///
    /// `host` is host-only (use brackets for IPv6), and `path_and_query` is
    /// an origin-form request target beginning with `/`.
    pub fn from_parts(
        method: impl Into<String>,
        scheme: &str,
        host: &str,
        port: Option<u16>,
        path_and_query: &str,
        headers: Vec<(String, String)>,
    ) -> Result<Self> {
        let target = if path_and_query.is_empty() {
            "/"
        } else {
            path_and_query
        };
        if !target.starts_with('/') || target.contains('#') {
            return Err(AuthError::Url);
        }

        let mut url = Url::parse(&format!("{scheme}://{host}"))?;
        if url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || url.port().is_some()
        {
            return Err(AuthError::Url);
        }
        if let Some(port) = port {
            url.set_port(Some(port)).map_err(|_| AuthError::Url)?;
        }

        let (path, query) = target
            .split_once('?')
            .map_or((target, None), |(path, query)| (path, Some(query)));
        url.set_path(path);
        url.set_query(query);
        Ok(Self {
            method: method.into(),
            url,
            headers,
        })
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn new(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn with_body(mut self, body: Vec<u8>) -> Self {
        self.body = body;
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn header_values(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .collect()
    }

    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// Destructure into `(status, headers, body)` for framework response
    /// construction. Headers preserve insertion order and duplicates.
    pub fn into_parts(self) -> (u16, Vec<(String, String)>, Vec<u8>) {
        (self.status, self.headers, self.body)
    }
}

pub fn json_response<T: Serialize + ?Sized>(status: u16, value: &T) -> Result<HttpResponse> {
    Ok(HttpResponse::new(status)
        .with_header("Content-Type", "application/json")
        .with_body(serde_json::to_vec(value)?))
}
