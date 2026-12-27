//! Native Rust primitives for the Pollinations dashboard authentication flow.
//!
//! HTTP transport is blocking and uses caller-configured endpoints; no
//! production configuration is embedded. The outer adapter moves owned
//! requests through an injected blocking pool without embedding a runtime.

mod error;
mod util;

pub mod enter;
pub mod enter_http;
pub mod http;
pub mod oauth;
pub mod outer;
pub mod pkce;
pub mod revalidation;
pub mod routes;
pub mod session;
pub mod session_token;
pub mod token;
pub mod transport;

pub use enter::*;
pub use enter_http::*;
pub use error::{AuthError, Result};
pub use http::*;
pub use oauth::*;
pub use outer::{BlockingPool, OuterRouteAdapter, OuterRouteAdapterBuilder, ThreadBlockingPool};
pub use pkce::*;
pub use revalidation::*;
pub use routes::*;
pub use session::*;
pub use session_token::*;
pub use token::TokenCipher;
pub use transport::*;

use url::Url;

/// Convenience facade combining configuration, request construction, and the
/// dashboard cookie/crypto codecs.
pub struct PollinationsAuth {
    config: AuthConfig,
    signer: SessionSigner,
    cipher: TokenCipher,
}

impl PollinationsAuth {
    pub fn new(config: AuthConfig) -> Result<Self> {
        config.validate()?;
        let signer = SessionSigner::new(&config.session_secret)?;
        let cipher = TokenCipher::new(&config.session_secret)?;
        Ok(Self {
            config,
            signer,
            cipher,
        })
    }

    pub fn from_env() -> Result<Self> {
        Self::new(AuthConfig::from_env()?)
    }

    pub fn config(&self) -> &AuthConfig {
        &self.config
    }

    pub fn session_signer(&self) -> &SessionSigner {
        &self.signer
    }

    pub fn token_cipher(&self) -> &TokenCipher {
        &self.cipher
    }

    pub fn authorization_url(
        &self,
        redirect_uri: &str,
        state: &str,
        code_challenge: &str,
    ) -> Result<Url> {
        AuthorizationRequest::new(
            self.config.client_id.clone(),
            redirect_uri,
            state,
            code_challenge,
        )?
        .to_url(self.config.authorize_endpoint()?.as_str())
    }

    pub fn token_request(
        &self,
        code: &str,
        redirect_uri: &str,
        code_verifier: &str,
    ) -> Result<TokenRequest> {
        TokenRequest::new(
            code,
            self.config.client_id.clone(),
            redirect_uri,
            code_verifier,
        )
    }

    /// Start the dashboard login flow without performing network I/O.
    pub fn start_login(&self, request_url: &Url, return_to: Option<&str>) -> Result<LoginStart> {
        let pair = generate_pkce_pair()?;
        let flow = OAuthFlow::new(
            random_value()?,
            pair.verifier.clone(),
            safe_return_to(return_to, request_url),
        );
        let origin = url_origin(request_url);
        let authorization_url =
            self.authorization_url(&callback_uri(&origin), &flow.state, &pair.challenge)?;
        let flow_cookie = flow.encode()?;
        Ok(LoginStart {
            authorization_url,
            flow,
            flow_cookie,
        })
    }

    /// Encrypt an access token and create a signed admin session cookie.
    pub fn create_session_cookie(
        &self,
        user: Userinfo,
        origin: &str,
        access_token: &str,
        expires_in: Option<f64>,
        now: i64,
    ) -> Result<String> {
        let encrypted = self.cipher.encrypt(access_token, origin)?;
        self.create_session_cookie_with_encrypted_token(user, origin, &encrypted, expires_in, now)
    }

    /// Create a session from an already encrypted token. This is useful when
    /// the caller owns nonce generation or a deterministic test vector.
    pub fn create_session_cookie_with_encrypted_token(
        &self,
        user: Userinfo,
        origin: &str,
        encrypted_token: &str,
        expires_in: Option<f64>,
        now: i64,
    ) -> Result<String> {
        user.validate_upstream()?;
        if user.role != "admin" {
            return Err(AuthError::AdminRequired);
        }
        let session = Session::new(user, origin, encrypted_token, expires_in, now);
        self.signer.seal_session(&session)
    }

    pub fn read_session_cookie(&self, value: &str, origin: &str, now: i64) -> Result<Session> {
        self.signer.open_session(value, origin, now)
    }

    pub fn session_from_cookie_header(
        &self,
        header: &str,
        request_url: &Url,
        now: i64,
    ) -> Result<Session> {
        let name = request_cookie_name(SESSION_COOKIE, request_url.port());
        let value = cookie_value(header, &name);
        self.read_session_cookie(&value, &url_origin(request_url), now)
    }

    pub fn flow_from_cookie_header(&self, header: &str, request_url: &Url) -> Result<OAuthFlow> {
        let name = request_cookie_name(FLOW_COOKIE, request_url.port());
        Ok(OAuthFlow::decode(&cookie_value(header, &name))?)
    }

    pub fn logout_response(&self, request: &LogoutRequest<'_>) -> LogoutResponse {
        let port = request.request_url.port();
        request.response(
            &request_cookie_name(SESSION_COOKIE, port),
            &request_cookie_name(FLOW_COOKIE, port),
        )
    }

    /// Revalidate a stale session with a caller-supplied userinfo function.
    /// `Ok(None)` means revoked access; `AuthUnavailable` is retryable.
    pub fn revalidate_session_cookie<F>(
        &self,
        value: &str,
        origin: &str,
        now: i64,
        userinfo: F,
    ) -> Result<Option<RevalidationResult>>
    where
        F: FnOnce(&str) -> Result<Option<Userinfo>>,
    {
        let session = self
            .signer
            .open_session_for_revalidation(value, origin, now)?;
        if !session.is_revalidation_due(now) {
            return Ok(Some(revalidation::RevalidationResult::fresh(session, now)));
        }
        let current = self.current_userinfo(&session, userinfo)?;
        revalidation::apply_userinfo(&self.signer, session, current, now)
    }

    /// Revalidate through the blocking HTTP transport or another
    /// `OAuthTransport` implementation.
    pub fn revalidate_session_cookie_with_transport<T: OAuthTransport>(
        &self,
        transport: &T,
        value: &str,
        origin: &str,
        now: i64,
    ) -> Result<Option<RevalidationResult>> {
        self.revalidate_session_cookie(value, origin, now, |token| transport.userinfo(token))
    }

    /// Coalesce only the upstream userinfo lookup. Each caller renews its own
    /// session after receiving the shared result.
    pub fn revalidate_session_cookie_coalesced<F>(
        &self,
        coalescer: &RevalidationCoalescer,
        value: &str,
        origin: &str,
        now: i64,
        userinfo: F,
    ) -> Result<Option<RevalidationResult>>
    where
        F: FnOnce(&str) -> Result<Option<Userinfo>>,
    {
        let session = self
            .signer
            .open_session_for_revalidation(value, origin, now)?;
        if !session.is_revalidation_due(now) {
            return Ok(Some(revalidation::RevalidationResult::fresh(session, now)));
        }
        let key = revalidation::revalidation_key(self.config.userinfo_endpoint()?.as_str(), value);
        let current = coalescer.run(key, || self.current_userinfo(&session, userinfo))?;
        revalidation::apply_userinfo(&self.signer, session, current, now)
    }

    /// Coalesced revalidation through an `OAuthTransport` implementation.
    pub fn revalidate_session_cookie_with_transport_coalesced<T: OAuthTransport>(
        &self,
        coalescer: &RevalidationCoalescer,
        transport: &T,
        value: &str,
        origin: &str,
        now: i64,
    ) -> Result<Option<RevalidationResult>> {
        self.revalidate_session_cookie_coalesced(coalescer, value, origin, now, |token| {
            transport.userinfo(token)
        })
    }

    fn current_userinfo<F>(&self, session: &Session, userinfo: F) -> Result<Option<Userinfo>>
    where
        F: FnOnce(&str) -> Result<Option<Userinfo>>,
    {
        let access_token = self.cipher.decrypt(&session.access_token, &session.aud)?;
        let current = userinfo(&access_token)?;
        if let Some(user) = &current {
            user.validate_upstream()
                .map_err(|_| AuthError::AuthUnavailable)?;
        }
        Ok(current)
    }

    pub fn encrypt_token(&self, token: &str, origin: &str) -> Result<String> {
        self.cipher.encrypt(token, origin)
    }

    pub fn decrypt_token(&self, token: &str, origin: &str) -> Result<String> {
        self.cipher.decrypt(token, origin)
    }
}

#[derive(Clone, Debug)]
pub struct LoginStart {
    pub authorization_url: Url,
    pub flow: OAuthFlow,
    pub flow_cookie: String,
}

impl LoginStart {
    pub fn flow_cookie_header(&self, request_url: &Url) -> String {
        set_cookie(
            &request_cookie_name(FLOW_COOKIE, request_url.port()),
            &self.flow_cookie,
            request_url.scheme() == "https",
            FLOW_MAX_AGE_SECONDS,
            CALLBACK_PATH,
        )
    }
}
