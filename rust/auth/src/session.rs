//! Dashboard-compatible flow and signed session cookies.

use std::fmt;

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use url::Url;

use crate::{
    oauth::{url_origin, CALLBACK_PATH},
    util::{
        b64_decode, b64_encode, constant_time_eq, decode_cookie_value, decode_json,
        encode_cookie_value, encode_json, validate_secret,
    },
    AuthError, Result,
};

pub const FLOW_COOKIE: &str = "pollinations_oauth_flow";
pub const SESSION_COOKIE: &str = "pollinations_session";
pub const FLOW_MAX_AGE_SECONDS: i64 = 600;
pub const SESSION_MAX_AGE_SECONDS: i64 = 43_200;
pub const REVALIDATE_SECONDS: i64 = 60;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Userinfo {
    pub sub: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_username: Option<String>,
    pub role: String,
}

impl Userinfo {
    pub fn new(sub: impl Into<String>, email: impl Into<String>, role: impl Into<String>) -> Self {
        Self {
            sub: sub.into(),
            email: email.into(),
            name: None,
            picture: None,
            preferred_username: None,
            role: role.into(),
        }
    }

    pub fn validate_upstream(&self) -> Result<()> {
        if self.sub.is_empty() || self.email.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("invalid userinfo"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollinationsUser {
    pub sub: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_username: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub sub: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_username: Option<String>,
    pub role: String,
    pub aud: String,
    pub exp: i64,
    #[serde(rename = "checkedAt")]
    pub checked_at: i64,
    #[serde(rename = "accessToken")]
    pub access_token: String,
}

impl Session {
    pub fn new(
        user: Userinfo,
        aud: impl Into<String>,
        access_token: impl Into<String>,
        expires_in: Option<f64>,
        now: i64,
    ) -> Self {
        let max_age = session_max_age(expires_in);
        Self {
            sub: user.sub,
            email: normalize_email(&user.email),
            name: user.name,
            picture: user.picture,
            preferred_username: user.preferred_username,
            role: user.role,
            aud: aud.into(),
            exp: now.saturating_add(max_age),
            checked_at: now,
            access_token: access_token.into(),
        }
    }

    /// Validate the same trust boundary as `getUser`: identity, origin,
    /// expiry, admin role, and a not-future revalidation timestamp.
    pub fn validate(&self, origin: &str, now: i64) -> Result<()> {
        self.validate_identity(origin, now)?;
        if self.checked_at > now {
            return Err(AuthError::InvalidCookie);
        }
        Ok(())
    }

    /// A future timestamp is revalidation-due in the TypeScript flow, so the
    /// revalidation path validates identity without rejecting that timestamp.
    pub(crate) fn validate_for_revalidation(&self, origin: &str, now: i64) -> Result<()> {
        self.validate_identity(origin, now)
    }

    fn validate_identity(&self, origin: &str, now: i64) -> Result<()> {
        if self.sub.is_empty() || self.email.is_empty() || self.access_token.is_empty() {
            return Err(AuthError::InvalidCookie);
        }
        if self.aud != origin {
            return Err(AuthError::OriginMismatch);
        }
        if self.exp <= now {
            return Err(AuthError::ExpiredSession);
        }
        if self.role != "admin" {
            return Err(AuthError::AdminRequired);
        }
        Ok(())
    }

    /// Revalidation is due at 60 seconds and never extends `exp`.
    pub fn is_revalidation_due(&self, now: i64) -> bool {
        self.checked_at > now || now.saturating_sub(self.checked_at) >= REVALIDATE_SECONDS
    }

    pub fn remaining_lifetime(&self, now: i64) -> i64 {
        self.exp.saturating_sub(now).max(0)
    }

    pub fn public_user(&self) -> PollinationsUser {
        PollinationsUser {
            sub: self.sub.clone(),
            email: normalize_email(&self.email),
            name: self.name.clone(),
            picture: self.picture.clone(),
            preferred_username: self.preferred_username.clone(),
        }
    }
}

pub fn normalize_email(value: &str) -> String {
    value.trim().to_lowercase()
}

/// Cap provider expiry at the dashboard's 12-hour session lifetime. Invalid
/// or missing provider values use the default, as in the TypeScript flow.
pub fn session_max_age(expires_in: Option<f64>) -> i64 {
    match expires_in {
        Some(value) if value.is_finite() => {
            value.max(0.0).min(SESSION_MAX_AGE_SECONDS as f64).trunc() as i64
        }
        _ => SESSION_MAX_AGE_SECONDS,
    }
}

/// The flow cookie is deliberately the legacy unsigned base64url JSON format
/// so existing login cookies remain readable during migration.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthFlow {
    pub state: String,
    pub verifier: String,
    #[serde(rename = "returnTo")]
    pub return_to: String,
}

impl OAuthFlow {
    pub fn new(
        state: impl Into<String>,
        verifier: impl Into<String>,
        return_to: impl Into<String>,
    ) -> Self {
        Self {
            state: state.into(),
            verifier: verifier.into(),
            return_to: return_to.into(),
        }
    }

    pub fn encode(&self) -> Result<String> {
        encode_json(self)
    }

    pub fn decode(value: &str) -> Result<Self> {
        let flow: Self = decode_json(value)?;
        if flow.state.is_empty() || flow.verifier.is_empty() {
            return Err(AuthError::InvalidCookie);
        }
        Ok(flow)
    }

    pub fn state_matches(&self, state: &str) -> bool {
        !state.is_empty() && constant_time_eq(self.state.as_bytes(), state.as_bytes())
    }
}

impl fmt::Debug for OAuthFlow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthFlow")
            .field("state", &"[redacted]")
            .field("verifier", &"[redacted]")
            .field("return_to", &self.return_to)
            .finish()
    }
}

/// HMAC-SHA256 signer for the `payload.signature` session cookie format.
#[derive(Clone)]
pub struct SessionSigner {
    mac: Hmac<Sha256>,
}

impl SessionSigner {
    pub fn new(session_secret: &str) -> Result<Self> {
        validate_secret(session_secret)?;
        let mac = <Hmac<Sha256> as Mac>::new_from_slice(session_secret.as_bytes())
            .map_err(|_| AuthError::Crypto)?;
        Ok(Self { mac })
    }

    pub fn sign_payload(&self, payload: &str) -> String {
        let mut mac = self.mac.clone();
        mac.update(payload.as_bytes());
        b64_encode(&mac.finalize().into_bytes())
    }

    /// HMAC verification uses the constant-time `verify_slice` operation.
    pub fn verify_payload(&self, payload: &str, signature: &str) -> bool {
        let Ok(signature) = b64_decode(signature) else {
            return false;
        };
        let mut mac = self.mac.clone();
        mac.update(payload.as_bytes());
        mac.verify_slice(&signature).is_ok()
    }

    pub fn seal(&self, payload: &str) -> String {
        format!("{payload}.{}", self.sign_payload(payload))
    }

    /// Verify before decoding any session JSON.
    pub fn open(&self, value: &str) -> Result<String> {
        let mut parts = value.split('.');
        let payload = parts.next().ok_or(AuthError::InvalidCookie)?;
        let signature = parts.next().ok_or(AuthError::InvalidCookie)?;
        if payload.is_empty()
            || signature.is_empty()
            || parts.next().is_some()
            || !self.verify_payload(payload, signature)
        {
            return Err(AuthError::InvalidSignature);
        }
        Ok(payload.to_owned())
    }

    pub fn seal_session(&self, session: &Session) -> Result<String> {
        Ok(self.seal(&encode_json(session)?))
    }

    pub fn open_session(&self, value: &str, origin: &str, now: i64) -> Result<Session> {
        let payload = self.open(value)?;
        let session: Session = decode_json(&payload)?;
        session.validate(origin, now)?;
        Ok(session)
    }

    pub(crate) fn open_session_for_revalidation(
        &self,
        value: &str,
        origin: &str,
        now: i64,
    ) -> Result<Session> {
        let payload = self.open(value)?;
        let session: Session = decode_json(&payload)?;
        session.validate_for_revalidation(origin, now)?;
        Ok(session)
    }
}

pub fn request_cookie_name(base: &str, port: Option<u16>) -> String {
    match port {
        Some(port) => format!("{base}_{port}"),
        None => base.to_owned(),
    }
}

/// Read the first matching cookie from a `Cookie` header. Missing names and
/// malformed percent escapes produce an empty value, matching `server.ts`.
pub fn cookie_value(header: &str, name: &str) -> String {
    for part in header.split(';') {
        let part = part.trim();
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        if key == name {
            return decode_cookie_value(value).unwrap_or_default();
        }
    }
    String::new()
}

/// Construct the exact cookie attributes used by the dashboard. Values are
/// encoded with `encodeURIComponent` semantics.
pub fn set_cookie(name: &str, value: &str, secure: bool, max_age: i64, path: &str) -> String {
    format!(
        "{}={}; HttpOnly{}; SameSite=Lax; Path={}; Max-Age={}",
        name,
        encode_cookie_value(value),
        if secure { "; Secure" } else { "" },
        path,
        max_age
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogoutError {
    MethodNotAllowed,
    OriginMismatch,
}

impl fmt::Display for LogoutError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MethodNotAllowed => "logout requires POST",
            Self::OriginMismatch => "logout origin does not match",
        })
    }
}

impl std::error::Error for LogoutError {}

/// Framework-neutral logout request input. The origin header is compared
/// exactly with the request URL's normalized origin.
#[derive(Clone, Copy, Debug)]
pub struct LogoutRequest<'a> {
    pub method: &'a str,
    pub request_url: &'a Url,
    pub origin_header: Option<&'a str>,
}

impl<'a> LogoutRequest<'a> {
    pub fn new(method: &'a str, request_url: &'a Url, origin_header: Option<&'a str>) -> Self {
        Self {
            method,
            request_url,
            origin_header,
        }
    }

    pub fn validate(&self) -> std::result::Result<(), LogoutError> {
        if self.method != "POST" {
            return Err(LogoutError::MethodNotAllowed);
        }
        let expected_origin = url_origin(self.request_url);
        if self.origin_header != Some(expected_origin.as_str()) {
            return Err(LogoutError::OriginMismatch);
        }
        Ok(())
    }

    /// Build the same status and clearing cookies as the dashboard logout
    /// route without depending on an HTTP framework.
    pub fn response(&self, session_cookie_name: &str, flow_cookie_name: &str) -> LogoutResponse {
        let (status, allow, cache_control, set_cookie) = match self.validate() {
            Ok(()) => {
                let secure = self.request_url.scheme() == "https";
                (
                    204,
                    None,
                    Some("no-store"),
                    vec![
                        set_cookie(session_cookie_name, "", secure, 0, "/"),
                        set_cookie(flow_cookie_name, "", secure, 0, CALLBACK_PATH),
                    ],
                )
            }
            Err(LogoutError::MethodNotAllowed) => (405, Some("POST"), None, Vec::new()),
            Err(LogoutError::OriginMismatch) => (403, None, None, Vec::new()),
        };
        LogoutResponse {
            status,
            allow,
            cache_control,
            set_cookie,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogoutResponse {
    pub status: u16,
    pub allow: Option<&'static str>,
    pub cache_control: Option<&'static str>,
    pub set_cookie: Vec<String>,
}
