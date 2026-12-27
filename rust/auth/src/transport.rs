//! Blocking OAuth token and userinfo HTTP transport.

use std::time::Duration;

use reqwest::blocking::{Client, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::{
    oauth::{AuthConfig, TokenRequest},
    session::Userinfo,
    AuthError, Result,
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub token_type: Option<String>,
    #[serde(default)]
    pub expires_in: Option<f64>,
    #[serde(default)]
    pub scope: Option<String>,
}

/// Transport boundary used by login and revalidation integrations. Tests and
/// callers can provide local mocks without opening network connections.
pub trait OAuthTransport {
    fn exchange_code(&self, request: &TokenRequest) -> Result<TokenResponse>;
    fn userinfo(&self, access_token: &str) -> Result<Option<Userinfo>>;
}

pub const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

pub struct HttpOAuthTransport {
    client: Client,
    token_url: Url,
    userinfo_url: Url,
    timeout: Option<Duration>,
}

impl HttpOAuthTransport {
    /// Build a transport with the default client and a ten-second timeout for
    /// both token and userinfo requests.
    pub fn new(config: &AuthConfig) -> Result<Self> {
        let client = Client::builder()
            .timeout(DEFAULT_HTTP_TIMEOUT)
            .build()
            .map_err(|_| AuthError::AuthUnavailable)?;
        Self::with_client(config, client)
    }

    /// Use a caller-provided client without overriding its timeout policy.
    pub fn with_client(config: &AuthConfig, client: Client) -> Result<Self> {
        config.validate()?;
        Ok(Self {
            client,
            token_url: config.token_endpoint()?,
            userinfo_url: config.userinfo_endpoint()?,
            timeout: None,
        })
    }

    /// Use a caller-provided client and bound every request by `timeout`.
    pub fn with_client_and_timeout(
        config: &AuthConfig,
        client: Client,
        timeout: Duration,
    ) -> Result<Self> {
        if timeout.is_zero() {
            return Err(AuthError::InvalidConfig("HTTP timeout must be positive"));
        }
        config.validate()?;
        Ok(Self {
            client,
            token_url: config.token_endpoint()?,
            userinfo_url: config.userinfo_endpoint()?,
            timeout: Some(timeout),
        })
    }

    fn bounded(&self, builder: RequestBuilder) -> RequestBuilder {
        match self.timeout {
            Some(timeout) => builder.timeout(timeout),
            None => builder,
        }
    }

    pub fn token_url(&self) -> &Url {
        &self.token_url
    }

    pub fn userinfo_url(&self) -> &Url {
        &self.userinfo_url
    }
}

impl OAuthTransport for HttpOAuthTransport {
    fn exchange_code(&self, request: &TokenRequest) -> Result<TokenResponse> {
        let request = self
            .client
            .post(self.token_url.clone())
            .header(reqwest::header::CONTENT_TYPE, TokenRequest::content_type())
            .body(request.to_form());
        let response = self
            .bounded(request)
            .send()
            .map_err(|_| AuthError::AuthUnavailable)?;
        if !response.status().is_success() {
            return Err(AuthError::AuthUnavailable);
        }
        let body = response.bytes().map_err(|_| AuthError::AuthUnavailable)?;
        let value: Value = serde_json::from_slice(&body).map_err(|_| AuthError::AuthUnavailable)?;
        let access_token = value
            .get("access_token")
            .and_then(Value::as_str)
            .unwrap_or("");
        if access_token.is_empty() {
            return Err(AuthError::AuthUnavailable);
        }
        Ok(TokenResponse {
            access_token: access_token.to_owned(),
            token_type: value
                .get("token_type")
                .and_then(Value::as_str)
                .map(str::to_owned),
            expires_in: value.get("expires_in").and_then(Value::as_f64),
            scope: value
                .get("scope")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    fn userinfo(&self, access_token: &str) -> Result<Option<Userinfo>> {
        let request = self
            .client
            .get(self.userinfo_url.clone())
            .bearer_auth(access_token);
        let response = self
            .bounded(request)
            .send()
            .map_err(|_| AuthError::AuthUnavailable)?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(AuthError::AuthUnavailable);
        }
        let body = response.bytes().map_err(|_| AuthError::AuthUnavailable)?;
        let user: Userinfo =
            serde_json::from_slice(&body).map_err(|_| AuthError::AuthUnavailable)?;
        if user.sub.is_empty() || user.email.is_empty() {
            return Err(AuthError::AuthUnavailable);
        }
        Ok(Some(user))
    }
}
