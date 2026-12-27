//! Framework-neutral adapters for the dashboard and session-token routes.

use serde::Serialize;
use serde_json::json;
use url::Url;

use crate::{
    enter::{EnterSessionError, EnterSessionVerifier},
    http::{json_response, HttpRequest, HttpResponse},
    oauth::{callback_uri, safe_return_to, url_origin, CALLBACK_PATH},
    revalidation::{RevalidationCoalescer, RevalidationResult},
    session::{
        cookie_value, request_cookie_name, session_max_age, set_cookie, FLOW_COOKIE, SESSION_COOKIE,
    },
    session_token::{SessionTokenCodec, SESSION_TOKEN_TTL_SECONDS},
    transport::OAuthTransport,
    AuthError, PollinationsAuth, Result,
};

pub const LOGIN_PATH: &str = "/auth/login";
pub const SESSION_PATH: &str = "/auth/session";
pub const LOGOUT_PATH: &str = "/auth/logout";
pub const SESSION_TOKEN_PATH: &str = "/api/session-token";
pub const AUTHENTICATION_REQUIRED_MESSAGE: &str = "A valid API key is required. Get one at https://enter.pollinations.ai/keys, or buy one with USDC (x402) at https://enter.pollinations.ai/api/x402/keys. From a terminal, run `npx @pollinations/cli auth login --no-browser` and have the user approve the link it prints";

/// Routes compose the existing auth primitives without depending on Axum,
/// Hyper, Worker, or another HTTP framework. `now` is Unix time in seconds.
pub struct RouteAdapter<'a, T: OAuthTransport> {
    auth: &'a PollinationsAuth,
    transport: &'a T,
    session_tokens: &'a SessionTokenCodec,
    coalescer: &'a RevalidationCoalescer,
    enter_verifier: Option<&'a dyn EnterSessionVerifier>,
}

impl<'a, T: OAuthTransport> RouteAdapter<'a, T> {
    pub fn new(
        auth: &'a PollinationsAuth,
        transport: &'a T,
        session_tokens: &'a SessionTokenCodec,
        coalescer: &'a RevalidationCoalescer,
    ) -> Self {
        Self {
            auth,
            transport,
            session_tokens,
            coalescer,
            enter_verifier: None,
        }
    }

    pub fn with_enter_verifier(mut self, verifier: &'a dyn EnterSessionVerifier) -> Self {
        self.enter_verifier = Some(verifier);
        self
    }

    /// Handle a route, returning `None` when the path/method is not owned by
    /// this adapter so a framework can continue to its next route.
    pub fn handle(&self, request: &HttpRequest, now: i64) -> Result<Option<HttpResponse>> {
        let path = request.url.path();
        let method = request.method.as_str();
        if path == LOGIN_PATH && method == "GET" {
            return self.login(request).map(Some);
        }
        if path == CALLBACK_PATH && method == "GET" {
            return self.callback(request, now).map(Some);
        }
        if path == SESSION_PATH && method == "GET" {
            return self.session(request, now).map(Some);
        }
        if path == LOGOUT_PATH {
            return self.logout(request).map(Some);
        }
        if path == SESSION_TOKEN_PATH && method == "POST" {
            if self.enter_verifier.is_some() {
                return self.enter_session_token(request, now).map(Some);
            }
            return self.session_token(request, now).map(Some);
        }
        Ok(None)
    }

    fn login(&self, request: &HttpRequest) -> Result<HttpResponse> {
        let return_to = query_param(&request.url, "return_to");
        let start = self.auth.start_login(&request.url, return_to.as_deref())?;
        Ok(redirect(
            start.authorization_url.to_string(),
            vec![start.flow_cookie_header(&request.url)],
        ))
    }

    fn callback(&self, request: &HttpRequest, now: i64) -> Result<HttpResponse> {
        let flow = match self
            .auth
            .flow_from_cookie_header(request.header("cookie").unwrap_or(""), &request.url)
        {
            Ok(flow) => flow,
            Err(_) => return self.callback_error(request, "invalid_state"),
        };
        let state = query_param(&request.url, "state");
        if !state
            .as_deref()
            .map_or(false, |state| flow.state_matches(state))
            || flow.verifier.is_empty()
        {
            return self.callback_error(request, "invalid_state");
        }
        if let Some(error) = query_param(&request.url, "error").filter(|error| !error.is_empty()) {
            return self.callback_error(
                request,
                if error == "access_denied" {
                    "cancelled"
                } else {
                    "invalid_state"
                },
            );
        }
        let Some(code) = query_param(&request.url, "code").filter(|code| !code.is_empty()) else {
            return self.callback_error(request, "invalid_state");
        };

        let origin = url_origin(&request.url);
        let redirect_uri = callback_uri(&origin);
        let token_request = match self
            .auth
            .token_request(&code, &redirect_uri, &flow.verifier)
        {
            Ok(request) => request,
            Err(_) => return self.callback_error(request, "unavailable"),
        };
        let token = match self.transport.exchange_code(&token_request) {
            Ok(token) => token,
            Err(_) => return self.callback_error(request, "unavailable"),
        };
        let user = match self.transport.userinfo(&token.access_token) {
            Ok(user) => user,
            Err(_) => return self.callback_error(request, "unavailable"),
        };
        let Some(user) = user else {
            return self.callback_error(request, "admin_required");
        };
        if user.validate_upstream().is_err() {
            return self.callback_error(request, "unavailable");
        }
        if user.role != "admin" {
            return self.callback_error(request, "admin_required");
        }
        let session_cookie = match self.auth.create_session_cookie(
            user,
            &origin,
            &token.access_token,
            token.expires_in,
            now,
        ) {
            Ok(cookie) => cookie,
            Err(_) => return self.callback_error(request, "unavailable"),
        };
        let max_age = session_max_age(token.expires_in);
        let location = safe_return_to(Some(&flow.return_to), &request.url);
        Ok(redirect(
            location,
            vec![
                clear_flow_cookie(request),
                session_cookie_header(request, &session_cookie, max_age),
            ],
        ))
    }

    fn session(&self, request: &HttpRequest, now: i64) -> Result<HttpResponse> {
        match self.current_user(request, now) {
            Ok(Some(result)) => {
                let RevalidationResult {
                    session,
                    renewed_cookie,
                    max_age,
                } = result;
                let user = session.public_user();
                let mut response = json_response(200, &json!({ "user": user }))?
                    .with_header("Cache-Control", "no-store");
                if let Some(cookie) = renewed_cookie {
                    response = response.with_header(
                        "Set-Cookie",
                        session_cookie_header(request, &cookie, max_age),
                    );
                }
                Ok(response)
            }
            Ok(None) => session_unauthorized_response(),
            Err(AuthError::AuthUnavailable) => unavailable_response(),
            Err(_) => session_unauthorized_response(),
        }
    }

    fn logout(&self, request: &HttpRequest) -> Result<HttpResponse> {
        let logout = crate::session::LogoutRequest::new(
            &request.method,
            &request.url,
            request.header("origin"),
        );
        let response = self.auth.logout_response(&logout);
        let mut http = HttpResponse::new(response.status);
        if let Some(allow) = response.allow {
            http = http.with_header("Allow", allow);
        }
        if let Some(cache_control) = response.cache_control {
            http = http.with_header("Cache-Control", cache_control);
        }
        for cookie in response.set_cookie {
            http = http.with_header("Set-Cookie", cookie);
        }
        Ok(http)
    }

    fn session_token(&self, request: &HttpRequest, now: i64) -> Result<HttpResponse> {
        if sent_by_another_origin(request) {
            return authentication_required_response();
        }
        match self.current_user(request, now) {
            Ok(Some(result)) => {
                let token = self.session_tokens.sign(&result.session.sub, now)?;
                let response = SessionTokenResponse {
                    token,
                    expires_in: SESSION_TOKEN_TTL_SECONDS,
                };
                json_response(200, &response)
            }
            Ok(None) => authentication_required_response(),
            Err(AuthError::AuthUnavailable) => unavailable_response(),
            Err(_) => authentication_required_response(),
        }
    }

    fn enter_session_token(&self, request: &HttpRequest, now: i64) -> Result<HttpResponse> {
        if sent_by_another_origin(request) {
            return authentication_required_response();
        }
        let Some(verifier) = self.enter_verifier else {
            return self.session_token(request, now);
        };
        let session = match verifier.get_session(request) {
            Ok(Some(session)) => session,
            Ok(None) => return authentication_required_response(),
            Err(error) => return enter_error_response(error),
        };
        if let Err(error) = verifier.assert_not_banned(&session, now) {
            return enter_error_response(error);
        }
        if let Err(error) = verifier.assert_staging_access(&session, now) {
            return enter_error_response(error);
        }
        if let Err(error) = verifier.check_rate_limit(&session, now) {
            return enter_error_response(error);
        }
        let token = self.session_tokens.sign(&session.user_id, now)?;
        let response = SessionTokenResponse {
            token,
            expires_in: SESSION_TOKEN_TTL_SECONDS,
        };
        json_response(200, &response)
    }

    fn current_user(&self, request: &HttpRequest, now: i64) -> Result<Option<RevalidationResult>> {
        let cookie_name = request_cookie_name(SESSION_COOKIE, request.url.port());
        let value = cookie_value(request.header("cookie").unwrap_or(""), &cookie_name);
        self.auth
            .revalidate_session_cookie_with_transport_coalesced(
                self.coalescer,
                self.transport,
                &value,
                &url_origin(&request.url),
                now,
            )
    }

    fn callback_error(&self, request: &HttpRequest, reason: &str) -> Result<HttpResponse> {
        let mut target = request.url.join("/").map_err(|_| AuthError::Url)?;
        target.set_query(None);
        target.query_pairs_mut().append_pair("auth_error", reason);
        Ok(redirect(
            target.to_string(),
            vec![clear_flow_cookie(request)],
        ))
    }
}

#[derive(Serialize)]
struct SessionTokenResponse {
    token: String,
    #[serde(rename = "expiresIn")]
    expires_in: i64,
}

fn query_param(url: &Url, name: &str) -> Option<String> {
    url.query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

fn redirect(location: String, cookies: Vec<String>) -> HttpResponse {
    let mut response = HttpResponse::new(302)
        .with_header("Location", location)
        .with_header("Cache-Control", "no-store");
    for cookie in cookies {
        response = response.with_header("Set-Cookie", cookie);
    }
    response
}

fn clear_flow_cookie(request: &HttpRequest) -> String {
    set_cookie(
        &request_cookie_name(FLOW_COOKIE, request.url.port()),
        "",
        request.url.scheme() == "https",
        0,
        CALLBACK_PATH,
    )
}

fn session_cookie_header(request: &HttpRequest, value: &str, max_age: i64) -> String {
    set_cookie(
        &request_cookie_name(SESSION_COOKIE, request.url.port()),
        value,
        request.url.scheme() == "https",
        max_age,
        "/",
    )
}

fn session_unauthorized_response() -> Result<HttpResponse> {
    Ok(json_response(401, &json!({ "user": null }))?.with_header("Cache-Control", "no-store"))
}

fn unavailable_response() -> Result<HttpResponse> {
    Ok(json_response(
        503,
        &json!({ "error": AuthError::AuthUnavailable.to_string() }),
    )?
    .with_header("Cache-Control", "private, no-store")
    .with_header("Retry-After", "10"))
}

fn authentication_required_response() -> Result<HttpResponse> {
    json_response(401, &json!({ "message": AUTHENTICATION_REQUIRED_MESSAGE }))
}

fn enter_error_response(error: EnterSessionError) -> Result<HttpResponse> {
    match error {
        EnterSessionError::AuthenticationRequired => authentication_required_response(),
        EnterSessionError::Banned(message) => json_response(403, &json!({ "message": message })),
        EnterSessionError::StagingAccessDenied => {
            json_response(403, &json!({ "message": "staging is invite-only" }))
        }
        EnterSessionError::RateLimited => Ok(json_response(
            429,
            &json!({ "message": "Too many requests. Please slow down." }),
        )?
        .with_header("Retry-After", "60")),
        EnterSessionError::Unavailable => unavailable_response(),
    }
}

fn sent_by_another_origin(request: &HttpRequest) -> bool {
    if matches!(request.method.as_str(), "GET" | "HEAD" | "OPTIONS") {
        return false;
    }
    if let Some(site) = request
        .header("sec-fetch-site")
        .filter(|site| !site.is_empty())
    {
        return site != "same-origin" && site != "none";
    }
    let expected = url_origin(&request.url);
    request
        .header("origin")
        .map_or(false, |origin| origin != expected.as_str())
}
