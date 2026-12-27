//! Short-lived `sess_` HS256 JSON Web Tokens.

use std::env;

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use url::Url;

use crate::{
    oauth::url_origin,
    util::{b64_decode, b64_encode, encode_json},
    AuthError, Result,
};

pub const SESSION_TOKEN_PREFIX: &str = "sess_";
pub const SESSION_TOKEN_TTL_SECONDS: i64 = 900;
pub const SESSION_TOKEN_ISSUER: &str = "enter.pollinations.ai";
pub const MAX_CLOCK_SKEW_SECONDS: i64 = 5;

/// Environment-derived configuration for the separate dashboard bearer token.
#[derive(Clone)]
pub struct SessionTokenConfig {
    pub better_auth_secret: String,
    pub environment: String,
    pub better_auth_url: Option<String>,
}

impl SessionTokenConfig {
    pub fn new(
        better_auth_secret: impl Into<String>,
        environment: impl Into<String>,
    ) -> Result<Self> {
        let config = Self {
            better_auth_secret: better_auth_secret.into(),
            environment: environment.into(),
            better_auth_url: None,
        };
        config.validate()?;
        Ok(config)
    }

    pub fn with_better_auth_url(mut self, url: impl Into<String>) -> Self {
        self.better_auth_url = Some(url.into());
        self
    }

    pub fn from_env() -> Result<Self> {
        let secret = required_env("BETTER_AUTH_SECRET")?;
        let environment = required_env("ENVIRONMENT")?;
        let better_auth_url = match env::var("BETTER_AUTH_URL") {
            Ok(value) => Some(value),
            Err(env::VarError::NotPresent) => None,
            Err(env::VarError::NotUnicode(_)) => {
                return Err(AuthError::InvalidConfig(
                    "BETTER_AUTH_URL must be valid Unicode",
                ));
            }
        };
        let mut config = Self::new(secret, environment)?;
        config.better_auth_url = better_auth_url;
        Ok(config)
    }

    pub fn validate(&self) -> Result<()> {
        if self.better_auth_secret.is_empty() {
            return Err(AuthError::InvalidConfig("BETTER_AUTH_SECRET is required"));
        }
        if self.environment.trim().is_empty() {
            return Err(AuthError::InvalidConfig("ENVIRONMENT is required"));
        }
        Ok(())
    }

    fn audience(&self) -> Result<String> {
        let mut scope = self.environment.clone();
        if scope == "development" {
            scope = "local".to_owned();
        }
        if self.is_isolated_staging()? {
            scope = "isolated-staging".to_owned();
        }
        Ok(format!("pollinations-api:{scope}"))
    }

    fn is_isolated_staging(&self) -> Result<bool> {
        if self.environment != "staging" {
            return Ok(false);
        }
        let Some(value) = self.better_auth_url.as_deref() else {
            return Ok(false);
        };
        if value.is_empty() {
            return Ok(false);
        }
        let parsed = Url::parse(value)
            .map_err(|_| AuthError::InvalidConfig("BETTER_AUTH_URL must be a valid URL"))?;
        Ok(url_origin(&parsed) == "https://enter.pollinations.dev")
    }
}

impl std::fmt::Debug for SessionTokenConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionTokenConfig")
            .field("better_auth_secret", &"[redacted]")
            .field("environment", &self.environment)
            .field("better_auth_url", &self.better_auth_url)
            .finish()
    }
}

fn required_env(name: &'static str) -> Result<String> {
    env::var(name).map_err(|_| AuthError::MissingEnvironment(name))
}

/// Signs and verifies `sess_` tokens using the domain-separated key
/// `pollinations-session-token:v1\0${BETTER_AUTH_SECRET}`.
#[derive(Clone)]
pub struct SessionTokenCodec {
    key: Vec<u8>,
    audience: String,
}

impl SessionTokenCodec {
    pub fn new(config: &SessionTokenConfig) -> Result<Self> {
        config.validate()?;
        let audience = config.audience()?;
        let mut key = b"pollinations-session-token:v1\0".to_vec();
        key.extend_from_slice(config.better_auth_secret.as_bytes());
        Ok(Self { key, audience })
    }

    pub fn from_env() -> Result<Self> {
        Self::new(&SessionTokenConfig::from_env()?)
    }

    pub fn sign(&self, user_id: &str, issued_at: i64) -> Result<String> {
        if user_id.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("subject is required"));
        }
        let header = encode_json(&JwtHeader {
            alg: "HS256".to_owned(),
            typ: "JWT".to_owned(),
        })?;
        let claims = JwtClaims {
            iss: SESSION_TOKEN_ISSUER,
            aud: &self.audience,
            sub: user_id,
            iat: issued_at,
            exp: issued_at.saturating_add(SESSION_TOKEN_TTL_SECONDS),
        };
        let payload = encode_json(&claims)?;
        let signing_input = format!("{header}.{payload}");
        let signature = self.sign_input(&signing_input)?;
        Ok(format!("{SESSION_TOKEN_PREFIX}{signing_input}.{signature}"))
    }

    /// Verify the prefix, HS256 header, signature, issuer, audience, subject,
    /// and time claims. Expiration and not-before use five seconds of skew.
    pub fn verify(&self, token: &str, now: i64) -> Result<String> {
        let jwt = token
            .strip_prefix(SESSION_TOKEN_PREFIX)
            .ok_or(AuthError::InvalidToken)?;
        let mut parts = jwt.split('.');
        let header_segment = parts.next().ok_or(AuthError::InvalidToken)?;
        let payload_segment = parts.next().ok_or(AuthError::InvalidToken)?;
        let signature_segment = parts.next().ok_or(AuthError::InvalidToken)?;
        if header_segment.is_empty()
            || payload_segment.is_empty()
            || signature_segment.is_empty()
            || parts.next().is_some()
        {
            return Err(AuthError::InvalidToken);
        }

        let header_bytes = decode_segment(header_segment)?;
        let header: JwtHeader =
            serde_json::from_slice(&header_bytes).map_err(|_| AuthError::InvalidToken)?;
        if header.alg != "HS256" || header.typ != "JWT" {
            return Err(AuthError::InvalidToken);
        }
        let signature_bytes = decode_segment(signature_segment)?;
        let signing_input = format!("{header_segment}.{payload_segment}");
        let mut mac =
            <Hmac<Sha256> as Mac>::new_from_slice(&self.key).map_err(|_| AuthError::Crypto)?;
        mac.update(signing_input.as_bytes());
        mac.verify_slice(&signature_bytes)
            .map_err(|_| AuthError::InvalidToken)?;

        // Do not trust claims until the signature has been verified.
        let payload_bytes = decode_segment(payload_segment)?;
        let claims: VerifiedClaims =
            serde_json::from_slice(&payload_bytes).map_err(|_| AuthError::InvalidToken)?;
        if claims.iss != SESSION_TOKEN_ISSUER
            || !audience_matches(&claims.aud, &self.audience)
            || claims.sub.is_empty()
            || !claims.exp.is_finite()
        {
            return Err(AuthError::InvalidToken);
        }
        if let Some(nbf) = claims.nbf {
            if !nbf.is_finite() || (now.saturating_add(MAX_CLOCK_SKEW_SECONDS) as f64) < nbf {
                return Err(AuthError::InvalidToken);
            }
        }
        if (now.saturating_sub(MAX_CLOCK_SKEW_SECONDS) as f64) >= claims.exp {
            return Err(AuthError::ExpiredSession);
        }
        Ok(claims.sub)
    }

    fn sign_input(&self, input: &str) -> Result<String> {
        let mut mac =
            <Hmac<Sha256> as Mac>::new_from_slice(&self.key).map_err(|_| AuthError::Crypto)?;
        mac.update(input.as_bytes());
        Ok(b64_encode(&mac.finalize().into_bytes()))
    }
}

#[derive(Serialize, Deserialize)]
struct JwtHeader {
    alg: String,
    typ: String,
}

#[derive(Serialize)]
struct JwtClaims<'a> {
    iss: &'a str,
    aud: &'a str,
    sub: &'a str,
    iat: i64,
    exp: i64,
}

#[derive(Deserialize)]
struct VerifiedClaims {
    iss: String,
    aud: Value,
    sub: String,
    exp: f64,
    #[serde(default)]
    nbf: Option<f64>,
}

fn decode_segment(segment: &str) -> Result<Vec<u8>> {
    b64_decode(segment).map_err(|_| AuthError::InvalidToken)
}

fn audience_matches(value: &Value, expected: &str) -> bool {
    match value {
        Value::String(actual) => actual == expected,
        Value::Array(values) => values.iter().any(|value| value.as_str() == Some(expected)),
        _ => false,
    }
}
