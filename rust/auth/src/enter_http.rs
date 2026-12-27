//! Bounded HTTP adapters for caller-supplied Enter-compatible endpoints.
//!
//! This module does not implement Better Auth or Enter's policy services. The
//! caller chooses the URLs and wire contract. Session lookup is a GET that
//! forwards Cookie, Authorization, and X-API-Key headers. Policy checks are
//! POSTs with `{ "session": ..., "now": ... }` JSON bodies.

use std::time::Duration;

use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    Method, StatusCode,
};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use url::Url;

use crate::{
    enter::{EnterResult, EnterSession, EnterSessionError, EnterSessionVerifier},
    http::HttpRequest,
    transport::DEFAULT_HTTP_TIMEOUT,
    AuthError, Result,
};

#[derive(Clone)]
pub struct HttpEnterConfig {
    pub session_url: Url,
    pub ban_url: Url,
    pub staging_url: Url,
    pub rate_limit_url: Url,
    pub headers: Vec<(String, String)>,
    pub timeout: Duration,
}

impl HttpEnterConfig {
    pub fn new(session_url: Url, ban_url: Url, staging_url: Url, rate_limit_url: Url) -> Self {
        Self {
            session_url,
            ban_url,
            staging_url,
            rate_limit_url,
            headers: Vec::new(),
            timeout: DEFAULT_HTTP_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Result<Self> {
        if timeout.is_zero() {
            return Err(AuthError::InvalidConfig("HTTP timeout must be positive"));
        }
        self.timeout = timeout;
        Ok(self)
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    fn validate(&self) -> Result<()> {
        if self.timeout.is_zero() {
            return Err(AuthError::InvalidConfig("HTTP timeout must be positive"));
        }
        for url in [
            &self.session_url,
            &self.ban_url,
            &self.staging_url,
            &self.rate_limit_url,
        ] {
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return Err(AuthError::InvalidConfig(
                    "Enter HTTP endpoints must be HTTP(S) URLs",
                ));
            }
        }
        Ok(())
    }
}

pub struct HttpEnterSessionVerifier {
    client: Client,
    config: HttpEnterConfig,
}

impl HttpEnterSessionVerifier {
    pub fn new(config: HttpEnterConfig) -> Result<Self> {
        let client = Client::builder()
            .build()
            .map_err(|_| AuthError::AuthUnavailable)?;
        Self::with_client(config, client)
    }

    pub fn with_client(config: HttpEnterConfig, client: Client) -> Result<Self> {
        config.validate()?;
        Ok(Self { client, config })
    }

    fn builder(&self, method: Method, url: &Url, incoming: Option<&HttpRequest>) -> RequestBuilder {
        let mut builder = self
            .client
            .request(method, url.clone())
            .timeout(self.config.timeout);
        for (name, value) in &self.config.headers {
            if incoming.map_or(false, |request| has_header(request, name)) {
                continue;
            }
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(request) = incoming {
            for (name, value) in &request.headers {
                if is_auth_header(name) {
                    builder = builder.header(name.as_str(), value.as_str());
                }
            }
        }
        builder
    }

    fn send(&self, builder: RequestBuilder) -> EnterResult<Response> {
        builder.send().map_err(|_| EnterSessionError::Unavailable)
    }

    fn lookup_session(&self, request: &HttpRequest) -> EnterResult<Option<EnterSession>> {
        let response =
            self.send(self.builder(Method::GET, &self.config.session_url, Some(request)))?;
        let status = response.status();
        match status {
            StatusCode::NOT_FOUND | StatusCode::NO_CONTENT => Ok(None),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                Err(EnterSessionError::AuthenticationRequired)
            }
            StatusCode::TOO_MANY_REQUESTS => Err(EnterSessionError::RateLimited),
            status if status.is_success() => {
                let body = response
                    .bytes()
                    .map_err(|_| EnterSessionError::Unavailable)?;
                parse_session(&body)
            }
            _ => Err(EnterSessionError::Unavailable),
        }
    }

    fn check(
        &self,
        url: &Url,
        session: &EnterSession,
        now: i64,
        kind: PolicyKind,
    ) -> EnterResult<()> {
        let body = serde_json::to_vec(&policy_body(session, now))
            .map_err(|_| EnterSessionError::Unavailable)?;
        let response = self.send(
            self.builder(Method::POST, url, None)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body),
        )?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        match status {
            StatusCode::UNAUTHORIZED => Err(EnterSessionError::AuthenticationRequired),
            StatusCode::TOO_MANY_REQUESTS => Err(EnterSessionError::RateLimited),
            StatusCode::FORBIDDEN => match kind {
                PolicyKind::Ban => Err(EnterSessionError::Banned(
                    response_message(response)
                        .filter(|message| !message.is_empty())
                        .unwrap_or_else(|| "Account banned".to_owned()),
                )),
                PolicyKind::Staging => Err(EnterSessionError::StagingAccessDenied),
                PolicyKind::RateLimit => Err(EnterSessionError::RateLimited),
            },
            _ => Err(EnterSessionError::Unavailable),
        }
    }
}

impl EnterSessionVerifier for HttpEnterSessionVerifier {
    fn get_session(&self, request: &HttpRequest) -> EnterResult<Option<EnterSession>> {
        self.lookup_session(request)
    }

    fn assert_not_banned(&self, session: &EnterSession, now: i64) -> EnterResult<()> {
        self.check(&self.config.ban_url, session, now, PolicyKind::Ban)
    }

    fn assert_staging_access(&self, session: &EnterSession, now: i64) -> EnterResult<()> {
        self.check(&self.config.staging_url, session, now, PolicyKind::Staging)
    }

    fn check_rate_limit(&self, session: &EnterSession, now: i64) -> EnterResult<()> {
        self.check(
            &self.config.rate_limit_url,
            session,
            now,
            PolicyKind::RateLimit,
        )
    }
}

#[derive(Clone, Copy)]
enum PolicyKind {
    Ban,
    Staging,
    RateLimit,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    #[serde(alias = "id", alias = "user_id")]
    user_id: String,
    email: String,
    #[serde(default)]
    github_id: Option<u64>,
    #[serde(default, deserialize_with = "null_default")]
    banned: bool,
    #[serde(default)]
    ban_expires: Option<String>,
    #[serde(default)]
    ban_reason: Option<String>,
}

fn null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn parse_session(body: &[u8]) -> EnterResult<Option<EnterSession>> {
    let value: Value = serde_json::from_slice(body).map_err(|_| EnterSessionError::Unavailable)?;
    if value.is_null() {
        return Ok(None);
    }
    let user = value.get("user").cloned().unwrap_or(value);
    if user.is_null() {
        return Ok(None);
    }
    let session: SessionResponse =
        serde_json::from_value(user).map_err(|_| EnterSessionError::Unavailable)?;
    if session.user_id.is_empty() || session.email.is_empty() {
        return Err(EnterSessionError::Unavailable);
    }
    Ok(Some(EnterSession {
        user_id: session.user_id,
        email: session.email,
        github_id: session.github_id,
        banned: session.banned,
        ban_expires: session.ban_expires,
        ban_reason: session.ban_reason,
    }))
}

fn policy_body(session: &EnterSession, now: i64) -> Value {
    serde_json::json!({
        "session": {
            "userId": session.user_id.as_str(),
            "email": session.email.as_str(),
            "githubId": session.github_id,
            "banned": session.banned,
            "banExpires": session.ban_expires.as_deref(),
            "banReason": session.ban_reason.as_deref(),
        },
        "now": now,
    })
}

fn response_message(response: Response) -> Option<String> {
    let body = response.bytes().ok()?;
    let value: Value = serde_json::from_slice(&body).ok()?;
    value
        .get("message")
        .or_else(|| value.get("error"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn has_header(request: &HttpRequest, name: &str) -> bool {
    request
        .headers
        .iter()
        .any(|(key, _)| key.eq_ignore_ascii_case(name))
}

fn is_auth_header(name: &str) -> bool {
    ["cookie", "authorization", "x-api-key"]
        .iter()
        .any(|expected| name.eq_ignore_ascii_case(expected))
}
