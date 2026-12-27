use std::{collections::VecDeque, sync::Mutex};

use pollinations_auth::{
    cookie_value, AuthConfig, AuthError, EnterSession, EnterSessionError, EnterSessionVerifier,
    HttpRequest, HttpResponse, OAuthFlow, OAuthTransport, PollinationsAuth, Result as AuthResult,
    RevalidationCoalescer, RouteAdapter, SessionTokenCodec, SessionTokenConfig, TokenRequest,
    TokenResponse, Userinfo, AUTHENTICATION_REQUIRED_MESSAGE, FLOW_COOKIE, SESSION_COOKIE,
    SESSION_TOKEN_TTL_SECONDS,
};
use serde_json::Value;
use url::Url;

const SECRET: &str = "test-session-secret-at-least-32-characters";
const TOKEN_SECRET: &str = "test-better-auth-secret";
const CLIENT_ID: &str = "pk_internal_tools";
const ORIGIN: &str = "https://kpi.pollinations.ai";
const CALLBACK: &str = "https://kpi.pollinations.ai/auth/callback";
const ENCRYPTED_TOKEN: &str = "AAECAwQFBgcICQoL.T1S6MFplMmfwyV01cUTqsNMhRHXx-evvA8xi";
const NOW: i64 = 1_700_000_000;

#[derive(Default)]
struct MockTransport {
    token_results: Mutex<VecDeque<AuthResult<TokenResponse>>>,
    userinfo_results: Mutex<VecDeque<AuthResult<Option<Userinfo>>>>,
    forms: Mutex<Vec<String>>,
    access_tokens: Mutex<Vec<String>>,
}

impl MockTransport {
    fn new(
        token_results: Vec<AuthResult<TokenResponse>>,
        userinfo_results: Vec<AuthResult<Option<Userinfo>>>,
    ) -> Self {
        Self {
            token_results: Mutex::new(token_results.into()),
            userinfo_results: Mutex::new(userinfo_results.into()),
            forms: Mutex::new(Vec::new()),
            access_tokens: Mutex::new(Vec::new()),
        }
    }

    fn forms(&self) -> Vec<String> {
        self.forms.lock().unwrap().clone()
    }

    fn access_tokens(&self) -> Vec<String> {
        self.access_tokens.lock().unwrap().clone()
    }
}

impl OAuthTransport for MockTransport {
    fn exchange_code(&self, request: &TokenRequest) -> AuthResult<TokenResponse> {
        self.forms.lock().unwrap().push(request.to_form());
        self.token_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Err(AuthError::AuthUnavailable))
    }

    fn userinfo(&self, access_token: &str) -> AuthResult<Option<Userinfo>> {
        self.access_tokens
            .lock()
            .unwrap()
            .push(access_token.to_owned());
        self.userinfo_results
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(None))
    }
}

struct MockEnterVerifier {
    session_result: Result<Option<EnterSession>, EnterSessionError>,
    ban_error: Option<EnterSessionError>,
    staging_error: Option<EnterSessionError>,
    rate_error: Option<EnterSessionError>,
    calls: Mutex<Vec<&'static str>>,
}

impl MockEnterVerifier {
    fn new(session_result: Result<Option<EnterSession>, EnterSessionError>) -> Self {
        Self {
            session_result,
            ban_error: None,
            staging_error: None,
            rate_error: None,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn with_ban_error(mut self, error: EnterSessionError) -> Self {
        self.ban_error = Some(error);
        self
    }

    fn with_staging_error(mut self, error: EnterSessionError) -> Self {
        self.staging_error = Some(error);
        self
    }

    fn with_rate_error(mut self, error: EnterSessionError) -> Self {
        self.rate_error = Some(error);
        self
    }

    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }
}

impl EnterSessionVerifier for MockEnterVerifier {
    fn get_session(&self, _: &HttpRequest) -> Result<Option<EnterSession>, EnterSessionError> {
        self.calls.lock().unwrap().push("get_session");
        self.session_result.clone()
    }

    fn assert_not_banned(&self, _: &EnterSession, _: i64) -> Result<(), EnterSessionError> {
        self.calls.lock().unwrap().push("assert_not_banned");
        self.ban_error.clone().map_or(Ok(()), Err)
    }

    fn assert_staging_access(&self, _: &EnterSession, _: i64) -> Result<(), EnterSessionError> {
        self.calls.lock().unwrap().push("assert_staging_access");
        self.staging_error.clone().map_or(Ok(()), Err)
    }

    fn check_rate_limit(&self, _: &EnterSession, _: i64) -> Result<(), EnterSessionError> {
        self.calls.lock().unwrap().push("check_rate_limit");
        self.rate_error.clone().map_or(Ok(()), Err)
    }
}

fn auth() -> PollinationsAuth {
    PollinationsAuth::new(AuthConfig::new(CLIENT_ID, SECRET).unwrap()).unwrap()
}

fn session_codec() -> SessionTokenCodec {
    SessionTokenCodec::new(&SessionTokenConfig::new(TOKEN_SECRET, "production").unwrap()).unwrap()
}

fn admin_user() -> Userinfo {
    let mut user = Userinfo::new("user-1", " ALICE@example.com ", "admin");
    user.preferred_username = Some("alice".to_owned());
    user
}

fn updated_user() -> Userinfo {
    let mut user = admin_user();
    user.email = "ALICE@EXAMPLE.COM".to_owned();
    user.name = Some("Alice".to_owned());
    user
}

fn token_response() -> TokenResponse {
    TokenResponse {
        access_token: "oauth_login".to_owned(),
        token_type: Some("bearer".to_owned()),
        expires_in: Some(3600.0),
        scope: None,
    }
}

fn dashboard_session(auth: &PollinationsAuth) -> String {
    auth.create_session_cookie_with_encrypted_token(
        admin_user(),
        ORIGIN,
        ENCRYPTED_TOKEN,
        Some(3600.0),
        NOW,
    )
    .unwrap()
}

fn request(method: &str, url: &str) -> HttpRequest {
    HttpRequest::new(method, Url::parse(url).unwrap())
}

fn location(response: &HttpResponse) -> Url {
    Url::parse(response.header("Location").unwrap()).unwrap()
}

fn query_param(url: &Url, name: &str) -> String {
    url.query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
        .unwrap()
}

fn response_cookie(response: &HttpResponse, name: &str) -> String {
    let header = response
        .header_values("Set-Cookie")
        .into_iter()
        .find(|header| header.starts_with(&format!("{name}=")))
        .unwrap();
    cookie_value(header, name)
}

fn begin_login<T: OAuthTransport>(
    adapter: &RouteAdapter<'_, T>,
    now: i64,
) -> (HttpResponse, String, String) {
    let request = request(
        "GET",
        "https://kpi.pollinations.ai/auth/login?return_to=%2Fweekly%3Fx%3D1",
    );
    let response = adapter.handle(&request, now).unwrap().unwrap();
    let state = query_param(&location(&response), "state");
    let flow = response_cookie(&response, FLOW_COOKIE);
    (response, state, flow)
}

fn callback_request(
    state: &str,
    flow: &str,
    code: Option<&str>,
    error: Option<&str>,
) -> HttpRequest {
    let mut url = Url::parse("https://kpi.pollinations.ai/auth/callback").unwrap();
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("state", state);
        if let Some(code) = code {
            query.append_pair("code", code);
        }
        if let Some(error) = error {
            query.append_pair("error", error);
        }
    }
    request("GET", url.as_str()).with_header("Cookie", format!("{FLOW_COOKIE}={flow}"))
}

fn session_request(cookie: &str) -> HttpRequest {
    request("GET", "https://kpi.pollinations.ai/auth/session")
        .with_header("Cookie", format!("{SESSION_COOKIE}={cookie}"))
}

fn enter_token_request() -> HttpRequest {
    request("POST", "https://kpi.pollinations.ai/api/session-token").with_header("Origin", ORIGIN)
}

fn enter_response_for(verifier: &MockEnterVerifier, request: &HttpRequest) -> HttpResponse {
    let auth = auth();
    let transport = MockTransport::default();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter =
        RouteAdapter::new(&auth, &transport, &codec, &coalescer).with_enter_verifier(verifier);
    adapter.handle(request, NOW + 1).unwrap().unwrap()
}

fn enter_response(verifier: &MockEnterVerifier) -> HttpResponse {
    enter_response_for(verifier, &enter_token_request())
}

fn assert_callback_error(response: &HttpResponse, reason: &str) {
    assert_eq!(response.status, 302);
    assert_eq!(query_param(&location(response), "auth_error"), reason);
    assert!(response
        .header_values("Set-Cookie")
        .iter()
        .any(|cookie| cookie.contains("Max-Age=0")));
}

#[test]
fn login_callback_and_session_round_trip() {
    let auth = auth();
    let transport = MockTransport::new(
        vec![Ok(token_response())],
        vec![Ok(Some(admin_user())), Ok(Some(updated_user()))],
    );
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);

    let (login, state, flow) = begin_login(&adapter, NOW);
    assert_eq!(login.status, 302);
    assert_eq!(login.header("Cache-Control"), Some("no-store"));
    assert_eq!(location(&login).path(), "/api/auth/oauth2/authorize");
    assert!(login.header_values("Set-Cookie")[0].contains("HttpOnly; Secure; SameSite=Lax"));

    let callback = adapter
        .handle(&callback_request(&state, &flow, Some("code-1"), None), NOW)
        .unwrap()
        .unwrap();
    assert_eq!(callback.status, 302);
    assert_eq!(
        callback.header("Location"),
        Some("https://kpi.pollinations.ai/weekly?x=1")
    );
    assert_eq!(callback.header_values("Set-Cookie").len(), 2);
    let session_cookie = response_cookie(&callback, SESSION_COOKIE);
    let flow = OAuthFlow::decode(&flow).unwrap();
    assert_eq!(
        transport.forms(),
        vec![
            TokenRequest::new("code-1", CLIENT_ID, CALLBACK, &flow.verifier)
                .unwrap()
                .to_form()
        ]
    );
    assert_eq!(transport.access_tokens(), vec!["oauth_login"]);

    let request = session_request(&session_cookie);
    let fresh = adapter.handle(&request, NOW + 1).unwrap().unwrap();
    assert_eq!(fresh.status, 200);
    assert_eq!(fresh.header("Cache-Control"), Some("no-store"));
    assert!(fresh.header_values("Set-Cookie").is_empty());
    let body: Value = serde_json::from_slice(&fresh.body).unwrap();
    assert_eq!(body["user"]["email"], "alice@example.com");
    assert_eq!(transport.access_tokens().len(), 1);

    let refreshed = adapter.handle(&request, NOW + 60).unwrap().unwrap();
    assert_eq!(refreshed.status, 200);
    assert_eq!(refreshed.header_values("Set-Cookie").len(), 1);
    assert!(refreshed.header_values("Set-Cookie")[0].contains("Max-Age=3540"));
    let renewed = response_cookie(&refreshed, SESSION_COOKIE);
    let session = auth
        .read_session_cookie(&renewed, ORIGIN, NOW + 60)
        .unwrap();
    assert_eq!(session.exp, NOW + 3600);
    assert_eq!(session.checked_at, NOW + 60);
    assert_eq!(session.email, "alice@example.com");
    assert_eq!(transport.access_tokens().len(), 2);
}

#[test]
fn callback_state_and_consent_errors_are_mapped_before_transport() {
    let auth = auth();
    let transport = MockTransport::default();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);

    let (_, _, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(&callback_request("wrong", &flow, Some("code-1"), None), NOW)
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "invalid_state");

    let (_, state, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(
            &callback_request(&state, &flow, Some("code-1"), Some("access_denied")),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "cancelled");

    let (_, state, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(
            &callback_request(&state, &flow, Some("code-1"), Some("server_error")),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "invalid_state");

    let (_, state, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(&callback_request(&state, &flow, None, None), NOW)
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "invalid_state");
    assert!(transport.forms().is_empty());
    assert!(transport.access_tokens().is_empty());
}

#[test]
fn callback_role_and_upstream_failures_use_distinct_errors() {
    let auth = auth();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let transport = MockTransport::new(
        vec![Ok(token_response())],
        vec![Ok(Some(Userinfo::new(
            "user-1",
            "alice@example.com",
            "user",
        )))],
    );
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);
    let (_, state, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(&callback_request(&state, &flow, Some("code-1"), None), NOW)
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "admin_required");

    let transport = MockTransport::new(vec![Err(AuthError::AuthUnavailable)], vec![]);
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);
    let (_, state, flow) = begin_login(&adapter, NOW);
    let response = adapter
        .handle(&callback_request(&state, &flow, Some("code-1"), None), NOW)
        .unwrap()
        .unwrap();
    assert_callback_error(&response, "unavailable");
}

#[test]
fn session_endpoint_preserves_unauthorized_and_unavailable_responses() {
    let auth = auth();
    let transport = MockTransport::new(vec![], vec![Err(AuthError::AuthUnavailable), Ok(None)]);
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);

    let missing = adapter
        .handle(
            &request("GET", "https://kpi.pollinations.ai/auth/session"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(missing.status, 401);
    assert_eq!(missing.header("Cache-Control"), Some("no-store"));
    let body: Value = serde_json::from_slice(&missing.body).unwrap();
    assert!(body["user"].is_null());

    let cookie = dashboard_session(&auth);
    let request = session_request(&cookie);
    let unavailable = adapter.handle(&request, NOW + 60).unwrap().unwrap();
    assert_eq!(unavailable.status, 503);
    assert_eq!(
        unavailable.header("Cache-Control"),
        Some("private, no-store")
    );
    assert_eq!(unavailable.header("Retry-After"), Some("10"));
    assert!(unavailable.header_values("Set-Cookie").is_empty());
    let body: Value = serde_json::from_slice(&unavailable.body).unwrap();
    assert_eq!(body["error"], AuthError::AuthUnavailable.to_string());

    let revoked = adapter.handle(&request, NOW + 60).unwrap().unwrap();
    assert_eq!(revoked.status, 401);
    assert!(revoked.header_values("Set-Cookie").is_empty());

    let expired = adapter.handle(&request, NOW + 3600).unwrap().unwrap();
    assert_eq!(expired.status, 401);
    let tampered = adapter
        .handle(&session_request(&format!("{cookie}x")), NOW + 1)
        .unwrap()
        .unwrap();
    assert_eq!(tampered.status, 401);
}

#[test]
fn logout_route_preserves_method_origin_and_cookie_headers() {
    let auth = auth();
    let transport = MockTransport::default();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);

    let get = adapter
        .handle(
            &request("GET", "https://kpi.pollinations.ai/auth/logout"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(get.status, 405);
    assert_eq!(get.header("Allow"), Some("POST"));
    assert!(get.header_values("Set-Cookie").is_empty());

    let cross_origin = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/auth/logout")
                .with_header("Origin", "https://economics.pollinations.ai"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(cross_origin.status, 403);
    assert!(cross_origin.header_values("Set-Cookie").is_empty());

    let logout = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/auth/logout")
                .with_header("Origin", ORIGIN),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(logout.status, 204);
    assert_eq!(logout.header("Cache-Control"), Some("no-store"));
    assert_eq!(logout.header_values("Set-Cookie").len(), 2);
    assert!(logout.header_values("Set-Cookie")[0].contains("Max-Age=0"));

    let local = adapter
        .handle(
            &request("POST", "http://127.0.0.1:4280/auth/logout")
                .with_header("Origin", "http://127.0.0.1:4280"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert!(local.header_values("Set-Cookie")[0].starts_with("pollinations_session_4280=;"));
    assert!(!local.header_values("Set-Cookie")[0].contains("Secure"));
}

#[test]
fn session_token_route_mints_jwt_and_rejects_unsafe_requests() {
    let auth = auth();
    let transport = MockTransport::default();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);
    let cookie = dashboard_session(&auth);

    let mint = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/api/session-token")
                .with_header("Cookie", format!("{SESSION_COOKIE}={cookie}"))
                .with_header("Origin", ORIGIN),
            NOW + 1,
        )
        .unwrap()
        .unwrap();
    assert_eq!(mint.status, 200);
    assert_eq!(mint.header("Content-Type"), Some("application/json"));
    let body: Value = serde_json::from_slice(&mint.body).unwrap();
    assert_eq!(body["expiresIn"], SESSION_TOKEN_TTL_SECONDS);
    assert_eq!(
        codec
            .verify(body["token"].as_str().unwrap(), NOW + 1)
            .unwrap(),
        "user-1"
    );

    let missing = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/api/session-token")
                .with_header("Origin", ORIGIN),
            NOW + 1,
        )
        .unwrap()
        .unwrap();
    assert_eq!(missing.status, 401);
    let body: Value = serde_json::from_slice(&missing.body).unwrap();
    assert_eq!(body["message"], AUTHENTICATION_REQUIRED_MESSAGE);

    let cross_site = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/api/session-token")
                .with_header("Cookie", format!("{SESSION_COOKIE}={cookie}"))
                .with_header("Sec-Fetch-Site", "cross-site"),
            NOW + 1,
        )
        .unwrap()
        .unwrap();
    assert_eq!(cross_site.status, 401);

    let cross_origin = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/api/session-token")
                .with_header("Cookie", format!("{SESSION_COOKIE}={cookie}"))
                .with_header("Origin", "https://evil.example"),
            NOW + 1,
        )
        .unwrap()
        .unwrap();
    assert_eq!(cross_origin.status, 401);
    assert!(transport.access_tokens().is_empty());
}

#[test]
fn enter_verifier_runs_policy_pipeline_and_mints_for_enter_user() {
    let verifier = MockEnterVerifier::new(Ok(Some(EnterSession::new(
        "enter-user",
        "alice@example.com",
    ))));
    let response = enter_response(&verifier);
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(
        session_codec()
            .verify(body["token"].as_str().unwrap(), NOW + 1)
            .unwrap(),
        "enter-user"
    );
    assert_eq!(
        verifier.calls(),
        vec![
            "get_session",
            "assert_not_banned",
            "assert_staging_access",
            "check_rate_limit"
        ]
    );
}

#[test]
fn enter_verifier_maps_denials_and_rate_limits() {
    for result in [Ok(None), Err(EnterSessionError::AuthenticationRequired)] {
        let response = enter_response(&MockEnterVerifier::new(result));
        assert_eq!(response.status, 401);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["message"], AUTHENTICATION_REQUIRED_MESSAGE);
    }

    let banned = MockEnterVerifier::new(Ok(Some(EnterSession::new(
        "enter-user",
        "alice@example.com",
    ))))
    .with_ban_error(EnterSessionError::Banned("Account banned: test".to_owned()));
    let response = enter_response(&banned);
    assert_eq!(response.status, 403);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body["message"], "Account banned: test");
    assert_eq!(banned.calls(), vec!["get_session", "assert_not_banned"]);

    let staging = MockEnterVerifier::new(Ok(Some(EnterSession::new(
        "enter-user",
        "alice@example.com",
    ))))
    .with_staging_error(EnterSessionError::StagingAccessDenied);
    let response = enter_response(&staging);
    assert_eq!(response.status, 403);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body["message"], "staging is invite-only");

    let limited = MockEnterVerifier::new(Ok(Some(EnterSession::new(
        "enter-user",
        "alice@example.com",
    ))))
    .with_rate_error(EnterSessionError::RateLimited);
    let response = enter_response(&limited);
    assert_eq!(response.status, 429);
    assert_eq!(response.header("Retry-After"), Some("60"));
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body["message"], "Too many requests. Please slow down.");

    let unavailable = enter_response(&MockEnterVerifier::new(Err(EnterSessionError::Unavailable)));
    assert_eq!(unavailable.status, 503);
    assert_eq!(unavailable.header("Retry-After"), Some("10"));
}

#[test]
fn route_adapter_leaves_unowned_methods_and_checks_logout_origin() {
    let auth = auth();
    let transport = MockTransport::default();
    let codec = session_codec();
    let coalescer = RevalidationCoalescer::new();
    let adapter = RouteAdapter::new(&auth, &transport, &codec, &coalescer);
    for (method, url) in [
        ("POST", "https://kpi.pollinations.ai/auth/login"),
        ("POST", "https://kpi.pollinations.ai/auth/callback"),
        ("POST", "https://kpi.pollinations.ai/auth/session"),
        ("GET", "https://kpi.pollinations.ai/api/session-token"),
        ("GET", "https://kpi.pollinations.ai/not-a-route"),
    ] {
        assert!(adapter
            .handle(&request(method, url), NOW)
            .unwrap()
            .is_none());
    }

    let missing_origin = adapter
        .handle(
            &request("POST", "https://kpi.pollinations.ai/auth/logout"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(missing_origin.status, 403);
    assert!(missing_origin.header_values("Set-Cookie").is_empty());
}

#[test]
fn enter_origin_guard_precedes_lookup_and_fetch_site_takes_precedence() {
    let verifier = MockEnterVerifier::new(Ok(Some(EnterSession::new(
        "enter-user",
        "alice@example.com",
    ))));
    let cross_origin = request("POST", "https://kpi.pollinations.ai/api/session-token")
        .with_header("Origin", "https://evil.example");
    let response = enter_response_for(&verifier, &cross_origin);
    assert_eq!(response.status, 401);
    assert!(verifier.calls().is_empty());

    let same_origin_site = request("POST", "https://kpi.pollinations.ai/api/session-token")
        .with_header("Sec-Fetch-Site", "same-origin")
        .with_header("Origin", "https://evil.example");
    let response = enter_response_for(&verifier, &same_origin_site);
    assert_eq!(response.status, 200);
    let calls = verifier.calls().len();

    let same_site = request("POST", "https://kpi.pollinations.ai/api/session-token")
        .with_header("Sec-Fetch-Site", "same-site")
        .with_header("Origin", ORIGIN);
    let response = enter_response_for(&verifier, &same_site);
    assert_eq!(response.status, 401);
    assert_eq!(verifier.calls().len(), calls);
}
