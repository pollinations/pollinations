//! OAuth configuration and request construction compatible with the dashboard flow.

use std::{env, fmt};

use url::Url;

use crate::{pkce, util::validate_secret, AuthError, Result};

pub const DEFAULT_AUTH_BASE_URL: &str = "https://enter.pollinations.ai";
pub const CALLBACK_PATH: &str = "/auth/callback";
pub const IDENTITY_SCOPE: &str = "openid profile email";
pub const AUTHORIZATION_PATH: &str = "/api/auth/oauth2/authorize";
pub const TOKEN_PATH: &str = "/api/auth/oauth2/token";
pub const USERINFO_PATH: &str = "/api/auth/oauth2/userinfo";

/// Configuration is supplied by the caller or environment, never embedded in
/// the crate. The secret is redacted from `Debug` output.
#[derive(Clone)]
pub struct AuthConfig {
    pub client_id: String,
    pub session_secret: String,
    pub base_url: String,
}

impl AuthConfig {
    pub fn new(client_id: impl Into<String>, session_secret: impl Into<String>) -> Result<Self> {
        let config = Self {
            client_id: client_id.into(),
            session_secret: session_secret.into(),
            base_url: DEFAULT_AUTH_BASE_URL.to_owned(),
        };
        config.validate()?;
        Ok(config)
    }

    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Result<Self> {
        self.base_url = base_url.into();
        self.validate()?;
        Ok(self)
    }

    /// Read the same dashboard settings as the TypeScript implementation.
    /// `POLLINATIONS_AUTH_BASE_URL` is optional and defaults to Enter.
    pub fn from_env() -> Result<Self> {
        let client_id = required_env("POLLINATIONS_OAUTH_CLIENT_ID")?;
        let session_secret = required_env("POLLINATIONS_AUTH_SESSION_SECRET")?;
        let base_url = match env::var("POLLINATIONS_AUTH_BASE_URL") {
            Ok(value) => value,
            Err(env::VarError::NotPresent) => DEFAULT_AUTH_BASE_URL.to_owned(),
            Err(env::VarError::NotUnicode(_)) => {
                return Err(AuthError::InvalidConfig(
                    "POLLINATIONS_AUTH_BASE_URL must be valid Unicode",
                ));
            }
        };
        Self::new(client_id, session_secret)?.with_base_url(base_url)
    }

    pub fn validate(&self) -> Result<()> {
        if !self.client_id.starts_with("pk_") {
            return Err(AuthError::InvalidConfig(
                "OAuth client ID must be a pk_ client",
            ));
        }
        validate_secret(&self.session_secret)?;
        let base = Url::parse(&self.base_url)?;
        if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
            return Err(AuthError::InvalidConfig(
                "OAuth base URL must be an HTTP(S) URL",
            ));
        }
        Ok(())
    }

    pub fn authorize_endpoint(&self) -> Result<Url> {
        self.endpoint(AUTHORIZATION_PATH)
    }

    pub fn token_endpoint(&self) -> Result<Url> {
        self.endpoint(TOKEN_PATH)
    }

    pub fn userinfo_endpoint(&self) -> Result<Url> {
        self.endpoint(USERINFO_PATH)
    }

    fn endpoint(&self, path: &str) -> Result<Url> {
        Ok(Url::parse(&self.base_url)?.join(path)?)
    }
}

impl fmt::Debug for AuthConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthConfig")
            .field("client_id", &self.client_id)
            .field("session_secret", &"[redacted]")
            .field("base_url", &self.base_url)
            .finish()
    }
}

fn required_env(name: &'static str) -> Result<String> {
    env::var(name).map_err(|_| AuthError::MissingEnvironment(name))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthorizationRequest {
    pub client_id: String,
    pub redirect_uri: String,
    pub state: String,
    pub code_challenge: String,
}

impl AuthorizationRequest {
    pub fn new(
        client_id: impl Into<String>,
        redirect_uri: impl Into<String>,
        state: impl Into<String>,
        code_challenge: impl Into<String>,
    ) -> Result<Self> {
        let request = Self {
            client_id: client_id.into(),
            redirect_uri: redirect_uri.into(),
            state: state.into(),
            code_challenge: code_challenge.into(),
        };
        if request.client_id.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("client_id is required"));
        }
        if request.redirect_uri.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("redirect_uri is required"));
        }
        if request.state.is_empty() {
            return Err(AuthError::InvalidState);
        }
        if !pkce::is_valid_challenge(&request.code_challenge) {
            return Err(AuthError::InvalidPkce);
        }
        Ok(request)
    }

    /// Build the authorization redirect with the dashboard's identity-only
    /// scope and S256 method. No budget, expiry, or model parameters are added.
    pub fn to_url(&self, authorize_endpoint: &str) -> Result<Url> {
        let mut url = Url::parse(authorize_endpoint)?;
        url.set_query(None);
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("state", &self.state)
            .append_pair("code_challenge", &self.code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("scope", IDENTITY_SCOPE);
        Ok(url)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenRequest {
    pub code: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub code_verifier: String,
}

impl TokenRequest {
    pub fn new(
        code: impl Into<String>,
        client_id: impl Into<String>,
        redirect_uri: impl Into<String>,
        code_verifier: impl Into<String>,
    ) -> Result<Self> {
        let request = Self {
            code: code.into(),
            client_id: client_id.into(),
            redirect_uri: redirect_uri.into(),
            code_verifier: code_verifier.into(),
        };
        if request.code.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("code is required"));
        }
        if request.client_id.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("client_id is required"));
        }
        if request.redirect_uri.is_empty() {
            return Err(AuthError::InvalidOAuthRequest("redirect_uri is required"));
        }
        if !pkce::is_valid_verifier(&request.code_verifier) {
            return Err(AuthError::InvalidPkce);
        }
        Ok(request)
    }

    /// Form field order matches `URLSearchParams` in `server.ts`.
    pub fn to_form(&self) -> String {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("grant_type", "authorization_code")
            .append_pair("code", &self.code)
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("code_verifier", &self.code_verifier);
        form.finish()
    }

    pub const fn content_type() -> &'static str {
        "application/x-www-form-urlencoded"
    }
}

pub fn url_origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

pub fn callback_uri(origin: &str) -> String {
    format!("{origin}{CALLBACK_PATH}")
}

/// Resolve a return target against the app origin, falling back to `/` for
/// cross-origin, malformed, or otherwise unsafe targets.
///
/// Relative targets resolve against the origin root, matching the
/// TypeScript `new URL(value, origin)` behavior at both call sites; the
/// request path must not leak into the stored return target.
pub fn safe_return_to(value: Option<&str>, origin: &Url) -> String {
    let root = origin.join("/").unwrap_or_else(|_| origin.clone());
    let fallback = root.to_string();
    let Some(value) = value else {
        return fallback;
    };
    let Ok(target) = root.join(value) else {
        return fallback;
    };
    if url_origin(&target) == url_origin(origin) {
        target.to_string()
    } else {
        fallback
    }
}

/// Match an incoming redirect URI against registered entries. Set
/// `exact_query` for authorization-code flows; the legacy fragment flow may
/// ignore extra query parameters when the registered entry has none.
pub fn redirect_uri_matches_allowlist<S: AsRef<str>>(
    uri: &str,
    allowlist: &[S],
    exact_query: bool,
) -> bool {
    if allowlist.is_empty() {
        return false;
    }
    let Ok(incoming) = Url::parse(uri) else {
        return false;
    };
    allowlist
        .iter()
        .any(|entry| matches_redirect_entry(&incoming, entry.as_ref(), exact_query))
}

fn matches_redirect_entry(incoming: &Url, entry: &str, exact_query: bool) -> bool {
    let Ok(entry) = Url::parse(entry) else {
        return false;
    };
    if has_fragment(incoming) || has_fragment(&entry) {
        return false;
    }
    if incoming.scheme() != entry.scheme() {
        return false;
    }
    let incoming_host = normalize_hostname(incoming.host_str().unwrap_or(""));
    let entry_host = normalize_hostname(entry.host_str().unwrap_or(""));
    if incoming_host != entry_host {
        return false;
    }
    if normalize_pathname(incoming.path()) != normalize_pathname(entry.path()) {
        return false;
    }

    let incoming_query = incoming.query().unwrap_or("");
    let entry_query = entry.query().unwrap_or("");
    if exact_query {
        if incoming_query != entry_query {
            return false;
        }
    } else if !entry_query.is_empty() && incoming_query != entry_query {
        return false;
    }

    // RFC 8252 loopback clients use ephemeral ports. Other clients must
    // match the normalized port, including default-port normalization.
    is_loopback_hostname(&entry_host)
        || incoming.port_or_known_default() == entry.port_or_known_default()
}

fn has_fragment(url: &Url) -> bool {
    matches!(url.fragment(), Some(fragment) if !fragment.is_empty())
}

fn normalize_hostname(hostname: &str) -> String {
    let mut normalized = hostname.to_lowercase();
    if normalized.starts_with('[') && normalized.ends_with(']') {
        normalized = normalized[1..normalized.len() - 1].to_owned();
    }
    if normalized.ends_with('.') {
        normalized.pop();
    }
    normalized
}

fn normalize_pathname(pathname: &str) -> &str {
    if pathname.len() > 1 && pathname.ends_with('/') {
        &pathname[..pathname.len() - 1]
    } else {
        pathname
    }
}

fn is_loopback_hostname(hostname: &str) -> bool {
    if matches!(hostname, "localhost" | "0.0.0.0" | "::1") {
        return true;
    }
    let mut parts = hostname.split('.');
    matches!(parts.next(), Some("127"))
        && parts.count() == 3
        && hostname
            .split('.')
            .skip(1)
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Parse a consent-screen redirect target, rejecting browser-executable
/// schemes while retaining native application schemes.
pub fn parse_authorize_redirect_url(value: &str) -> Option<Url> {
    let parsed = Url::parse(value).ok()?;
    if matches!(
        parsed.scheme(),
        "javascript" | "data" | "vbscript" | "file" | "blob" | "about" | "filesystem"
    ) {
        None
    } else {
        Some(parsed)
    }
}

/// Registration-time scheme policy: HTTPS everywhere, or HTTP only for a
/// loopback host. This is intentionally separate from allowlist matching.
pub fn is_allowed_redirect_url(url: &Url) -> bool {
    if url.scheme() == "https" {
        return true;
    }
    url.scheme() == "http"
        && url
            .host_str()
            .map(|host| is_loopback_hostname(&normalize_hostname(host)))
            .unwrap_or(false)
}

/// Validate a redirect URI at registration time. The initial shape check
/// intentionally requires a lowercase scheme and `://`, matching the
/// TypeScript registration boundary.
pub fn validate_redirect_uri_format(redirect_uri: &str) -> Result<()> {
    if !has_registration_scheme_shape(redirect_uri) {
        return Err(AuthError::InvalidConfig(
            "Must be a valid URL with a scheme (e.g. https://...)",
        ));
    }
    let parsed = Url::parse(redirect_uri).map_err(|_| {
        AuthError::InvalidConfig("Must be a valid URL with a scheme (e.g. https://...)")
    })?;
    if has_fragment(&parsed) {
        return Err(AuthError::InvalidConfig(
            "Redirect URI must not include a fragment",
        ));
    }
    if parsed.path().contains("://") {
        return Err(AuthError::InvalidConfig(
            "Redirect URI must be a single URL",
        ));
    }
    if !is_allowed_redirect_url(&parsed) {
        return Err(AuthError::InvalidConfig(
            "Redirect URI must use https://, except http:// is allowed for loopback hosts",
        ));
    }
    Ok(())
}

fn has_registration_scheme_shape(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    !rest.is_empty()
        && scheme
            .bytes()
            .next()
            .map_or(false, |byte| byte.is_ascii_lowercase())
        && scheme.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'+' | b'-' | b'.')
        })
}
