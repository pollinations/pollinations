use std::time::{Duration, SystemTime};

use reqwest::{header::CONTENT_TYPE, RequestBuilder};
use serde::Deserialize;

use pollinations_types::sdk::{
    AccountPermission, AuthorizeDeviceOptions, AuthorizeOptions, DeviceTokenResponse,
    DEFAULT_TIMEOUT_MS,
};

use super::{
    endpoint_on, make_error, normalize_base_url, transport_error, PollinationsClient,
    DEFAULT_AUTH_BASE_URL,
};
use crate::Result;

const DEVICE_FLOW_CLIENT_ID: &str = "pk_NgBAArhUeGvSRFba";
const DEVICE_FLOW_DEFAULT_SCOPE: &str = "generate keys usage";

/// The result of one device-token request. `poll` hides these states and
/// returns only the final access token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevicePoll {
    Pending,
    SlowDown,
    Authorized(String),
}

/// Native device authorization handle. Unlike the serde-only wire type, this
/// handle owns the transport state needed by `poll` and `poll_once`.
#[derive(Clone)]
pub struct DeviceAuthorizationHandle {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_at: SystemTime,
    http: reqwest::Client,
    auth_base_url: String,
    timeout: Duration,
    device_code: String,
    client_id: String,
    poll_interval: Duration,
    deadline: tokio::time::Instant,
}

/// Build the BYOP authorization URL without performing a request.
pub fn authorize_url(options: &AuthorizeOptions) -> String {
    let base = options
        .auth_base_url
        .as_deref()
        .unwrap_or(DEFAULT_AUTH_BASE_URL);
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("redirect_uri", &options.redirect_url);
    if let Some(app_key) = &options.app_key {
        params.append_pair("client_id", app_key);
    }
    if let Some(state) = &options.state {
        params.append_pair("state", state);
    }
    if let Some(models) = options.models.as_ref().filter(|models| !models.is_empty()) {
        params.append_pair("models", &models.join(","));
    }
    if let Some(budget) = options.budget {
        params.append_pair("budget", &budget.to_string());
    }
    if let Some(expiry) = options.expiry {
        params.append_pair("expiry", &expiry.to_string());
    }
    if let Some(permissions) = options
        .permissions
        .as_ref()
        .filter(|permissions| !permissions.is_empty())
    {
        let permissions = permissions
            .iter()
            .map(|permission| permission_name(*permission))
            .collect::<Vec<_>>()
            .join(" ");
        params.append_pair("scope", &permissions);
    }
    format!(
        "{}/authorize?{}",
        base.trim_end_matches('/'),
        params.finish()
    )
}

/// Start device authorization using the default authentication host. This
/// function does not require an existing Pollinations API key.
pub async fn authorize_device(
    options: AuthorizeDeviceOptions,
) -> Result<DeviceAuthorizationHandle> {
    authorize_device_with_base_url(options, DEFAULT_AUTH_BASE_URL).await
}

/// Start device authorization against an explicit authentication host. This
/// is useful for reverse proxies and loopback tests.
pub async fn authorize_device_with_base_url(
    options: AuthorizeDeviceOptions,
    base_url: impl Into<String>,
) -> Result<DeviceAuthorizationHandle> {
    let http = reqwest::Client::builder()
        .build()
        .map_err(transport_error)?;
    authorize_device_with_transport(
        http,
        normalize_base_url(base_url.into()),
        Duration::from_millis(DEFAULT_TIMEOUT_MS),
        options,
    )
    .await
}

impl PollinationsClient {
    /// Build an authorization URL, using this client's authentication host
    /// unless the options explicitly override it.
    pub fn authorize_url(&self, options: &AuthorizeOptions) -> String {
        let mut options = options.clone();
        if options.auth_base_url.is_none() {
            options.auth_base_url = Some(self.auth_base_url.clone());
        }
        authorize_url(&options)
    }

    /// Start device authorization using this client's authentication host and
    /// transport timeout. No Authorization header is sent by the device flow.
    pub async fn authorize_device(
        &self,
        options: AuthorizeDeviceOptions,
    ) -> Result<DeviceAuthorizationHandle> {
        authorize_device_with_transport(
            self.http.clone(),
            self.auth_base_url.clone(),
            self.text_timeout,
            options,
        )
        .await
    }
}

impl DeviceAuthorizationHandle {
    /// Perform one token request immediately. This is useful for applications
    /// that want to control their own polling schedule.
    pub async fn poll_once(&self) -> Result<DevicePoll> {
        self.ensure_not_expired()?;
        let body = form_body(&[
            (
                "grant_type",
                "urn:ietf:params:oauth:grant-type:device_code".to_string(),
            ),
            ("device_code", self.device_code.clone()),
            ("client_id", self.client_id.clone()),
        ]);
        let request = self
            .http
            .post(endpoint_on(&self.auth_base_url, "/api/oauth/token"))
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body);
        let response = send_raw(request, self.timeout).await?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(transport_error)?;
        let token = serde_json::from_slice::<DeviceTokenResponse>(&bytes).unwrap_or_else(|_| {
            DeviceTokenResponse {
                access_token: None,
                error: None,
                error_description: None,
            }
        });

        if status.is_success() {
            if let Some(access_token) = token.access_token.filter(|token| !token.is_empty()) {
                return Ok(DevicePoll::Authorized(access_token));
            }
        }
        match token.error.as_deref() {
            Some("authorization_pending") => Ok(DevicePoll::Pending),
            Some("slow_down") => Ok(DevicePoll::SlowDown),
            Some(error) => Err(make_error(
                token.error_description.unwrap_or_else(|| error.to_string()),
                error,
                status.as_u16(),
            )),
            None => Err(make_error(
                "Device flow failed",
                "DEVICE_FLOW_ERROR",
                status.as_u16(),
            )),
        }
    }

    /// Poll until the user authorizes the device, the code expires, or the
    /// provider returns a terminal error.
    pub async fn poll(&self) -> Result<String> {
        let mut interval = self.poll_interval;
        loop {
            let remaining = self
                .deadline
                .saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(expired_error());
            }
            tokio::time::sleep(interval.min(remaining)).await;
            self.ensure_not_expired()?;
            match self.poll_once().await? {
                DevicePoll::Authorized(token) => return Ok(token),
                DevicePoll::Pending => {}
                DevicePoll::SlowDown => interval += Duration::from_secs(5),
            }
        }
    }

    fn ensure_not_expired(&self) -> Result<()> {
        if SystemTime::now() >= self.expires_at {
            Err(expired_error())
        } else {
            Ok(())
        }
    }
}

#[derive(Debug, Deserialize)]
struct DeviceCodeWire {
    device_code: String,
    user_code: String,
    verification_uri_complete: String,
    expires_in: Option<u64>,
    interval: Option<u64>,
}

async fn authorize_device_with_transport(
    http: reqwest::Client,
    auth_base_url: String,
    timeout: Duration,
    options: AuthorizeDeviceOptions,
) -> Result<DeviceAuthorizationHandle> {
    let client_id = options
        .client_id
        .unwrap_or_else(|| DEVICE_FLOW_CLIENT_ID.to_string());
    let scope = options
        .scope
        .unwrap_or_else(|| DEVICE_FLOW_DEFAULT_SCOPE.to_string());
    let body = form_body(&[("client_id", client_id.clone()), ("scope", scope)]);
    let request = http
        .post(endpoint_on(&auth_base_url, "/api/device/code"))
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body);
    let response = send_raw(request, timeout).await?;
    let status = response.status();
    let bytes = response.bytes().await.map_err(transport_error)?;
    if !status.is_success() {
        return Err(make_error(
            format!(
                "Failed to start device flow: {} {}",
                status.as_u16(),
                String::from_utf8_lossy(&bytes)
            ),
            "DEVICE_FLOW_START_FAILED",
            status.as_u16(),
        ));
    }
    let code: DeviceCodeWire = serde_json::from_slice(&bytes).map_err(|_| {
        make_error(
            "Invalid device code response",
            "DEVICE_FLOW_INVALID_RESPONSE",
            502,
        )
    })?;
    let expires_in = code
        .expires_in
        .filter(|expires| *expires > 0)
        .ok_or_else(|| {
            make_error(
                "Device code response missing or invalid expires_in",
                "DEVICE_FLOW_INVALID_RESPONSE",
                502,
            )
        })?;
    let interval = code.interval.unwrap_or(5).max(5);
    let duration = Duration::from_secs(expires_in);
    Ok(DeviceAuthorizationHandle {
        user_code: code.user_code,
        verification_uri: code.verification_uri_complete,
        expires_at: SystemTime::now() + duration,
        http,
        auth_base_url,
        timeout,
        device_code: code.device_code,
        client_id,
        poll_interval: Duration::from_secs(interval),
        deadline: tokio::time::Instant::now() + duration,
    })
}

async fn send_raw(request: RequestBuilder, timeout: Duration) -> Result<reqwest::Response> {
    request
        .timeout(timeout)
        .send()
        .await
        .map_err(transport_error)
}

fn form_body(fields: &[(&str, String)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in fields {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

fn permission_name(permission: AccountPermission) -> &'static str {
    match permission {
        AccountPermission::Profile => "profile",
        AccountPermission::Usage => "usage",
        AccountPermission::Keys => "keys",
        AccountPermission::Machines => "machines",
    }
}

fn expired_error() -> pollinations_types::sdk::PollinationsError {
    make_error(
        "Device code expired. Call authorize_device() again.",
        "EXPIRED_TOKEN",
        400,
    )
}
