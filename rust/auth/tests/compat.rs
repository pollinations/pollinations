use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use pollinations_auth::{
    cookie_value, generate_pkce_pair_with_rng, is_valid_challenge, is_valid_verifier,
    pair_from_verifier, pkce_s256_challenge, redirect_uri_matches_allowlist, request_cookie_name,
    revalidation_key, safe_return_to, session_max_age, set_cookie, url_origin, verify_pkce_s256,
    AuthConfig, AuthError, AuthorizationRequest, LogoutError, LogoutRequest, OAuthFlow,
    PollinationsAuth, RevalidationCoalescer, Session, SessionSigner, TokenCipher, TokenRequest,
    Userinfo, CALLBACK_PATH, FLOW_COOKIE, FLOW_MAX_AGE_SECONDS, SESSION_COOKIE,
    SESSION_MAX_AGE_SECONDS,
};
use rand::rngs::mock::StepRng;
use url::Url;

const SECRET: &str = "test-session-secret-at-least-32-characters";
const CLIENT_ID: &str = "pk_internal_tools";
const ORIGIN: &str = "https://kpi.pollinations.ai";
const CALLBACK: &str = "https://kpi.pollinations.ai/auth/callback";
const NOW: i64 = 1_700_000_000;
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const ENCRYPTED_TOKEN: &str = "AAECAwQFBgcICQoL.T1S6MFplMmfwyV01cUTqsNMhRHXx-evvA8xi";

fn auth() -> PollinationsAuth {
    PollinationsAuth::new(AuthConfig::new(CLIENT_ID, SECRET).unwrap()).unwrap()
}

fn admin_user() -> Userinfo {
    let mut user = Userinfo::new("user-1", " ALICE@example.com ", "admin");
    user.preferred_username = Some("alice".to_owned());
    user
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

#[test]
fn pkce_rfc7636_vector_and_validation() {
    assert!(is_valid_verifier(VERIFIER));
    assert!(is_valid_challenge(CHALLENGE));
    assert_eq!(pkce_s256_challenge(VERIFIER).unwrap(), CHALLENGE);
    assert!(verify_pkce_s256(VERIFIER, CHALLENGE));
    assert!(!verify_pkce_s256(VERIFIER, &"A".repeat(43)));
    assert!(!verify_pkce_s256("short", CHALLENGE));
    assert!(!verify_pkce_s256(VERIFIER, "not-a-challenge"));
    assert!(pkce_s256_challenge("short").is_err());

    let pair = pair_from_verifier(VERIFIER).unwrap();
    assert_eq!(pair.verifier, VERIFIER);
    assert_eq!(pair.challenge, CHALLENGE);

    let mut rng = StepRng::new(0, 1);
    let generated = generate_pkce_pair_with_rng(&mut rng);
    assert!(is_valid_verifier(&generated.verifier));
    assert_eq!(
        generated.challenge,
        pkce_s256_challenge(&generated.verifier).unwrap()
    );
}

#[test]
fn authorization_and_token_requests_match_dashboard_contract() {
    let authorization =
        AuthorizationRequest::new(CLIENT_ID, CALLBACK, "state-123", CHALLENGE).unwrap();
    let url = authorization
        .to_url("https://enter.pollinations.ai/api/auth/oauth2/authorize")
        .unwrap();
    let query: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    assert_eq!(
        query,
        vec![
            ("response_type".to_owned(), "code".to_owned()),
            ("client_id".to_owned(), CLIENT_ID.to_owned()),
            ("redirect_uri".to_owned(), CALLBACK.to_owned()),
            ("state".to_owned(), "state-123".to_owned()),
            ("code_challenge".to_owned(), CHALLENGE.to_owned()),
            ("code_challenge_method".to_owned(), "S256".to_owned()),
            ("scope".to_owned(), "openid profile email".to_owned()),
        ]
    );
    assert!(!url.as_str().contains("budget"));
    assert!(!url.as_str().contains("expiry"));
    assert!(!url.as_str().contains("models"));

    let token = TokenRequest::new("code-1", CLIENT_ID, CALLBACK, VERIFIER).unwrap();
    let form = token.to_form();
    let fields: Vec<(String, String)> = url::form_urlencoded::parse(form.as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    assert_eq!(
        fields,
        vec![
            ("grant_type".to_owned(), "authorization_code".to_owned()),
            ("code".to_owned(), "code-1".to_owned()),
            ("client_id".to_owned(), CLIENT_ID.to_owned()),
            ("redirect_uri".to_owned(), CALLBACK.to_owned()),
            ("code_verifier".to_owned(), VERIFIER.to_owned()),
        ]
    );
    assert_eq!(
        TokenRequest::content_type(),
        "application/x-www-form-urlencoded"
    );
    assert!(TokenRequest::new("code-1", CLIENT_ID, CALLBACK, "short").is_err());
}

#[test]
fn return_targets_stay_on_the_application_origin() {
    let origin = Url::parse(ORIGIN).unwrap();
    assert_eq!(
        safe_return_to(Some("/weekly?x=1"), &origin),
        "https://kpi.pollinations.ai/weekly?x=1"
    );
    for value in [
        r"/\evil.example",
        r"/\\evil.example",
        "//evil.example",
        "https://evil.example/",
        "/..//evil.example",
        "/foo/../..//evil.example",
    ] {
        let resolved = safe_return_to(Some(value), &origin);
        let parsed = Url::parse(&resolved).unwrap();
        assert_eq!(url_origin(&parsed), url_origin(&origin), "{value}");
    }
    assert_eq!(
        safe_return_to(Some("https://evil.example/"), &origin),
        "https://kpi.pollinations.ai/"
    );
}

#[test]
fn return_targets_resolve_against_origin_root_like_typescript() {
    // The login request URL is not the origin root; relative, query-only, and
    // empty targets must resolve against the origin root (TypeScript
    // `new URL(value, origin)` parity), never against the request path.
    let login_url = Url::parse("https://kpi.pollinations.ai/auth/login?return_to=").unwrap();
    assert_eq!(
        safe_return_to(Some("weekly"), &login_url),
        "https://kpi.pollinations.ai/weekly"
    );
    assert_eq!(
        safe_return_to(Some("?x=1"), &login_url),
        "https://kpi.pollinations.ai/?x=1"
    );
    assert_eq!(
        safe_return_to(Some(""), &login_url),
        "https://kpi.pollinations.ai/"
    );
    assert_eq!(
        safe_return_to(None, &login_url),
        "https://kpi.pollinations.ai/"
    );
    assert_eq!(
        safe_return_to(Some("https://kpi.pollinations.ai/weekly?x=1"), &login_url),
        "https://kpi.pollinations.ai/weekly?x=1"
    );
    assert_eq!(
        safe_return_to(Some("https://evil.example/"), &login_url),
        "https://kpi.pollinations.ai/"
    );

    // End-to-end through the login start, which passes the full request URL.
    let auth = auth();
    let start = auth.start_login(&login_url, Some("weekly")).unwrap();
    assert_eq!(start.flow.return_to, "https://kpi.pollinations.ai/weekly");
    let start = auth.start_login(&login_url, Some("")).unwrap();
    assert_eq!(start.flow.return_to, "https://kpi.pollinations.ai/");
}

#[test]
fn hmac_session_cookie_matches_independent_vector_and_rejects_tampering() {
    let signer = SessionSigner::new(SECRET).unwrap();
    let payload = r#"{"sub":"user-1"}"#;
    let signature = "GdFyBwH3aJpQ_r6Rsv0UaiknDRbmPtwpUW8jQ1jcCmE";
    assert_eq!(signer.sign_payload(payload), signature);
    let sealed = signer.seal(payload);
    assert_eq!(sealed, format!("{payload}.{signature}"));
    assert_eq!(signer.open(&sealed).unwrap(), payload);
    assert!(signer.verify_payload(payload, signature));
    assert!(!signer.verify_payload(payload, &"A".repeat(43)));
    assert!(signer
        .open(&format!("{payload}.{signature}.extra"))
        .is_err());
    assert!(signer.open(&format!("{payload}x.{signature}")).is_err());
}

#[test]
fn aes_gcm_matches_independent_vector_and_binds_origin() {
    let cipher = TokenCipher::new(SECRET).unwrap();
    let nonce = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    let encrypted = cipher
        .encrypt_with_nonce("oauth_login", ORIGIN, nonce)
        .unwrap();
    assert_eq!(encrypted, ENCRYPTED_TOKEN);
    assert_eq!(cipher.decrypt(&encrypted, ORIGIN).unwrap(), "oauth_login");
    assert!(cipher
        .decrypt(&encrypted, "https://economics.pollinations.ai")
        .is_err());

    let mut tampered = encrypted.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == 'A' { 'B' } else { 'A' });
    assert!(cipher.decrypt(&tampered, ORIGIN).is_err());
    assert!(cipher.decrypt("not-a-token", ORIGIN).is_err());
    assert!(cipher
        .decrypt(&format!("{encrypted}.extra"), ORIGIN)
        .is_err());

    let random = cipher.encrypt("oauth_login", ORIGIN).unwrap();
    assert_eq!(cipher.decrypt(&random, ORIGIN).unwrap(), "oauth_login");
}

#[test]
fn session_expiry_origin_and_revalidation_rules_are_enforced() {
    let session = Session::new(admin_user(), ORIGIN, ENCRYPTED_TOKEN, Some(3600.0), NOW);
    assert_eq!(session.email, "alice@example.com");
    assert_eq!(session.exp, NOW + 3600);
    assert_eq!(session.checked_at, NOW);
    assert!(!session.is_revalidation_due(NOW + 59));
    assert!(session.is_revalidation_due(NOW + 60));
    assert_eq!(session.remaining_lifetime(NOW + 100), 3500);

    let signer = SessionSigner::new(SECRET).unwrap();
    let cookie = signer.seal_session(&session).unwrap();
    assert_eq!(
        signer.open_session(&cookie, ORIGIN, NOW + 10).unwrap(),
        session
    );

    // Fixed TypeScript wire names, independently of Rust's serializer.
    let wire_payload = URL_SAFE_NO_PAD.encode(
        br#"{"sub":"user-1","email":"alice@example.com","preferred_username":"alice","role":"admin","aud":"https://kpi.pollinations.ai","exp":1700003600,"checkedAt":1700000000,"accessToken":"AAECAwQFBgcICQoL.T1S6MFplMmfwyV01cUTqsNMhRHXx-evvA8xi"}"#,
    );
    let wire_cookie = signer.seal(&wire_payload);
    assert_eq!(
        signer.open_session(&wire_cookie, ORIGIN, NOW + 10).unwrap(),
        session
    );
    assert!(matches!(
        signer.open_session(&cookie, "https://economics.pollinations.ai", NOW + 10),
        Err(AuthError::OriginMismatch)
    ));
    assert!(matches!(
        signer.open_session(&cookie, ORIGIN, NOW + 3600),
        Err(AuthError::ExpiredSession)
    ));

    let mut future = session.clone();
    future.checked_at = NOW + 1;
    let future_cookie = signer.seal_session(&future).unwrap();
    assert!(matches!(
        signer.open_session(&future_cookie, ORIGIN, NOW),
        Err(AuthError::InvalidCookie)
    ));

    assert_eq!(session_max_age(None), SESSION_MAX_AGE_SECONDS);
    assert_eq!(session_max_age(Some(10.0)), 10);
    assert_eq!(session_max_age(Some(-5.0)), 0);
    assert_eq!(session_max_age(Some(999_999.0)), SESSION_MAX_AGE_SECONDS);
    assert_eq!(session_max_age(Some(f64::NAN)), SESSION_MAX_AGE_SECONDS);
}

#[test]
fn login_start_uses_pkce_state_and_port_specific_cookies() {
    let request_url = Url::parse("https://kpi.pollinations.ai/auth/login").unwrap();
    let start = auth()
        .start_login(&request_url, Some("/weekly?x=1"))
        .unwrap();
    assert_eq!(start.authorization_url.path(), "/api/auth/oauth2/authorize");
    let query: std::collections::HashMap<String, String> = start
        .authorization_url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    assert_eq!(query.get("state"), Some(&start.flow.state));
    assert_eq!(
        query.get("code_challenge"),
        Some(&pkce_s256_challenge(&start.flow.verifier).unwrap())
    );
    assert_eq!(
        start.flow.return_to,
        "https://kpi.pollinations.ai/weekly?x=1"
    );
    let header = start.flow_cookie_header(&request_url);
    assert!(header.starts_with("pollinations_oauth_flow="));
    assert!(header.contains("HttpOnly; Secure; SameSite=Lax"));
    assert!(header.contains("Path=/auth/callback; Max-Age=600"));

    let local_url = Url::parse("http://127.0.0.1:4280/auth/login").unwrap();
    let local = auth().start_login(&local_url, None).unwrap();
    let local_header = local.flow_cookie_header(&local_url);
    assert!(local_header.starts_with("pollinations_oauth_flow_4280="));
    assert!(!local_header.contains("Secure"));
    assert_eq!(
        request_cookie_name(SESSION_COOKIE, Some(3456)),
        "pollinations_session_3456"
    );
    assert_eq!(
        set_cookie(SESSION_COOKIE, "", false, 0, "/"),
        "pollinations_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
    );
    assert_eq!(FLOW_MAX_AGE_SECONDS, 600);
    assert_eq!(CALLBACK_PATH, "/auth/callback");
    assert_eq!(FLOW_COOKIE, "pollinations_oauth_flow");
}

struct MockOAuth;

impl MockOAuth {
    fn exchange(&self, request: &TokenRequest) -> (&'static str, Option<f64>) {
        let fields: Vec<(String, String)> =
            url::form_urlencoded::parse(request.to_form().as_bytes())
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
        assert_eq!(
            fields,
            vec![
                ("grant_type".to_owned(), "authorization_code".to_owned()),
                ("code".to_owned(), "code-1".to_owned()),
                ("client_id".to_owned(), CLIENT_ID.to_owned()),
                ("redirect_uri".to_owned(), CALLBACK.to_owned()),
                ("code_verifier".to_owned(), VERIFIER.to_owned()),
            ]
        );
        ("oauth_login", Some(3600.0))
    }

    fn userinfo(&self, access_token: &str) -> Userinfo {
        assert_eq!(access_token, "oauth_login");
        admin_user()
    }
}

#[test]
fn local_mock_exchange_feeds_a_deterministic_session() {
    let request = TokenRequest::new("code-1", CLIENT_ID, CALLBACK, VERIFIER).unwrap();
    let mock = MockOAuth;
    let (access_token, expires_in) = mock.exchange(&request);
    let user = mock.userinfo(access_token);
    let auth = auth();
    let encrypted = auth
        .token_cipher()
        .encrypt_with_nonce(access_token, ORIGIN, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
        .unwrap();
    let cookie = auth
        .create_session_cookie_with_encrypted_token(user, ORIGIN, &encrypted, expires_in, NOW)
        .unwrap();
    let session = auth.read_session_cookie(&cookie, ORIGIN, NOW + 1).unwrap();
    assert_eq!(session.sub, "user-1");
    assert_eq!(session.email, "alice@example.com");
    assert_eq!(session.access_token, ENCRYPTED_TOKEN);
    assert_eq!(session.exp, NOW + 3600);
    assert!(auth
        .create_session_cookie_with_encrypted_token(
            Userinfo::new("user-2", "user@example.com", "user"),
            ORIGIN,
            &encrypted,
            None,
            NOW,
        )
        .is_err());
}

#[test]
fn flow_codec_and_configuration_do_not_expose_secrets() {
    let flow = OAuthFlow::new("state", VERIFIER, "https://kpi.pollinations.ai/");
    let encoded = flow.encode().unwrap();
    assert_eq!(OAuthFlow::decode(&encoded).unwrap(), flow);
    let wire_flow = URL_SAFE_NO_PAD.encode(
        br#"{"state":"state","verifier":"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk","returnTo":"https://kpi.pollinations.ai/"}"#,
    );
    assert_eq!(OAuthFlow::decode(&wire_flow).unwrap(), flow);
    assert_eq!(flow.encode().unwrap(), wire_flow);
    assert!(flow.state_matches("state"));
    assert!(!flow.state_matches("wrong"));

    let config = AuthConfig::new(CLIENT_ID, SECRET).unwrap();
    let debug = format!("{config:?}");
    assert!(!debug.contains(SECRET));
    assert!(AuthConfig::new("sk_not_a_client", SECRET).is_err());
    assert!(AuthConfig::new(CLIENT_ID, "short").is_err());
    assert!(config.with_base_url("not a URL").is_err());
}

#[test]
fn cookie_header_parsing_matches_typescript_semantics() {
    let name = "pollinations_session";
    assert_eq!(
        cookie_value(
            "other=1; pollinations_session=abc%2Edef%3Dghi; pollinations_session=later",
            name,
        ),
        "abc.def=ghi"
    );
    assert_eq!(cookie_value("pollinations_session=a+b%20c", name), "a+b c");
    assert_eq!(cookie_value("pollinations_session=%E2%9C%93", name), "✓");
    assert_eq!(cookie_value("pollinations_session=bad%ZZ", name), "");
    assert_eq!(cookie_value("pollinations_session=%C0%80", name), "");
    assert_eq!(
        cookie_value(
            "pollinations_session=bad%ZZ; pollinations_session=good",
            name
        ),
        ""
    );
    assert_eq!(cookie_value("pollinations_session", name), "");
    assert_eq!(cookie_value("other=1", name), "");
    assert_eq!(
        cookie_value(
            "pollinations_session_4280=local",
            "pollinations_session_4280"
        ),
        "local"
    );
}

#[test]
fn redirect_allowlist_enforces_shared_matching_rules() {
    let registered = ["https://app.example/cb"];
    assert!(redirect_uri_matches_allowlist(
        "https://APP.EXAMPLE./cb/",
        &registered,
        false
    ));
    assert!(redirect_uri_matches_allowlist(
        "https://app.example/cb?prompt=1",
        &registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb?prompt=1",
        &registered,
        true
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb//",
        &registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb#fragment",
        &registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/other",
        &registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "http://app.example/cb",
        &registered,
        false
    ));

    let query_registered = ["https://app.example/cb?foo=bar"];
    assert!(redirect_uri_matches_allowlist(
        "https://app.example/cb?foo=bar",
        &query_registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb?foo=other",
        &query_registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb",
        &query_registered,
        false
    ));
    assert!(redirect_uri_matches_allowlist(
        "https://app.example/cb?foo=bar",
        &query_registered,
        true
    ));

    let loopback = ["http://127.0.0.1:8000/cb"];
    assert!(redirect_uri_matches_allowlist(
        "http://127.0.0.1:9000/cb",
        &loopback,
        false
    ));
    let localhost = ["http://localhost:8000/cb"];
    assert!(redirect_uri_matches_allowlist(
        "http://localhost:9000/cb",
        &localhost,
        false
    ));
    let ipv6 = ["http://[::1]:8000/cb"];
    assert!(redirect_uri_matches_allowlist(
        "http://[::1]:9000/cb",
        &ipv6,
        false
    ));
    let non_loopback = ["https://app.example:444/cb"];
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example:443/cb",
        &non_loopback,
        false
    ));
    let default_port = ["https://app.example:443/cb"];
    assert!(redirect_uri_matches_allowlist(
        "https://app.example/cb",
        &default_port,
        false
    ));

    let empty: [&str; 0] = [];
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb",
        &empty,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "not a URL",
        &registered,
        false
    ));
    assert!(!redirect_uri_matches_allowlist(
        "https://app.example/cb",
        &["https://app.example/cb#fragment"],
        false
    ));
}

#[test]
fn logout_validation_and_clearing_match_dashboard() {
    let auth = auth();
    let url = Url::parse("https://kpi.pollinations.ai/auth/logout").unwrap();
    let get = LogoutRequest::new("GET", &url, Some(ORIGIN));
    assert!(matches!(get.validate(), Err(LogoutError::MethodNotAllowed)));
    let response = auth.logout_response(&get);
    assert_eq!(response.status, 405);
    assert_eq!(response.allow, Some("POST"));
    assert_eq!(response.cache_control, None);
    assert!(response.set_cookie.is_empty());

    for origin in [None, Some("https://economics.pollinations.ai")] {
        let request = LogoutRequest::new("POST", &url, origin);
        assert!(matches!(
            request.validate(),
            Err(LogoutError::OriginMismatch)
        ));
        let response = auth.logout_response(&request);
        assert_eq!(response.status, 403);
        assert_eq!(response.allow, None);
        assert_eq!(response.cache_control, None);
        assert!(response.set_cookie.is_empty());
    }

    let post = LogoutRequest::new("POST", &url, Some(ORIGIN));
    assert!(post.validate().is_ok());
    let response = auth.logout_response(&post);
    assert_eq!(response.status, 204);
    assert_eq!(response.allow, None);
    assert_eq!(response.cache_control, Some("no-store"));
    assert_eq!(
        response.set_cookie,
        vec![
            "pollinations_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
                .to_owned(),
            "pollinations_oauth_flow=; HttpOnly; Secure; SameSite=Lax; Path=/auth/callback; Max-Age=0"
                .to_owned(),
        ]
    );

    let local_url = Url::parse("http://127.0.0.1:4280/auth/logout").unwrap();
    let local = LogoutRequest::new("POST", &local_url, Some("http://127.0.0.1:4280"));
    let response = auth.logout_response(&local);
    assert_eq!(response.status, 204);
    assert!(response.set_cookie[0].starts_with("pollinations_session_4280=;"));
    assert!(response.set_cookie[1].starts_with("pollinations_oauth_flow_4280=;"));
    assert!(!response
        .set_cookie
        .iter()
        .any(|cookie| cookie.contains("Secure")));
}

#[test]
fn cookie_header_feeds_session_and_flow_parsers() {
    let auth = auth();
    let session_cookie = dashboard_session(&auth);
    let request_url = Url::parse("https://kpi.pollinations.ai/api/private").unwrap();
    let header = format!("other=x; pollinations_session={session_cookie}");
    let session = auth
        .session_from_cookie_header(&header, &request_url, NOW + 1)
        .unwrap();
    assert_eq!(session.sub, "user-1");

    let flow = OAuthFlow::new("state", VERIFIER, "https://kpi.pollinations.ai/");
    let encoded = flow.encode().unwrap();
    let callback_url = Url::parse("https://kpi.pollinations.ai/auth/callback").unwrap();
    let header = format!("pollinations_oauth_flow={encoded}");
    assert_eq!(
        auth.flow_from_cookie_header(&header, &callback_url)
            .unwrap(),
        flow
    );
}

#[test]
fn revalidation_refreshes_profile_without_extending_expiry() {
    let auth = auth();
    let cookie = dashboard_session(&auth);
    let mut calls = 0;
    let fresh = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 59, |_| {
            calls += 1;
            Ok(Some(admin_user()))
        })
        .unwrap()
        .unwrap();
    assert_eq!(calls, 0);
    assert!(fresh.renewed_cookie.is_none());
    assert_eq!(fresh.session.exp, NOW + 3600);

    let mut updated = admin_user();
    updated.email = "ALICE@EXAMPLE.COM".to_owned();
    updated.name = Some("Alice".to_owned());
    updated.preferred_username = None;
    let renewed = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |token| {
            calls += 1;
            assert_eq!(token, "oauth_login");
            Ok(Some(updated))
        })
        .unwrap()
        .unwrap();
    assert_eq!(calls, 1);
    assert_eq!(renewed.max_age, 3540);
    let renewed_cookie = renewed.renewed_cookie.unwrap();
    let decoded = auth
        .read_session_cookie(&renewed_cookie, ORIGIN, NOW + 60)
        .unwrap();
    assert_eq!(decoded.exp, NOW + 3600);
    assert_eq!(decoded.checked_at, NOW + 60);
    assert_eq!(decoded.email, "alice@example.com");
    assert_eq!(decoded.name, Some("Alice".to_owned()));
    assert_eq!(decoded.preferred_username, None);
    assert_eq!(decoded.access_token, ENCRYPTED_TOKEN);
}

#[test]
fn revalidation_distinguishes_revoked_and_unavailable_results() {
    let auth = auth();
    let cookie = dashboard_session(&auth);
    let revoked = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| Ok(None))
        .unwrap();
    assert!(revoked.is_none());

    let non_admin = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| {
            Ok(Some(Userinfo::new("user-1", "alice@example.com", "user")))
        })
        .unwrap();
    assert!(non_admin.is_none());

    let empty_role = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| {
            Ok(Some(Userinfo::new("user-1", "alice@example.com", "")))
        })
        .unwrap();
    assert!(empty_role.is_none());

    let wrong_subject = auth
        .revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| {
            Ok(Some(Userinfo::new("user-2", "alice@example.com", "admin")))
        })
        .unwrap();
    assert!(wrong_subject.is_none());

    let unavailable = auth.revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| {
        Err(AuthError::AuthUnavailable)
    });
    assert!(matches!(unavailable, Err(AuthError::AuthUnavailable)));

    let invalid_userinfo = auth.revalidate_session_cookie(&cookie, ORIGIN, NOW + 60, |_| {
        Ok(Some(Userinfo::new("", "alice@example.com", "admin")))
    });
    assert!(matches!(invalid_userinfo, Err(AuthError::AuthUnavailable)));
}

#[test]
fn coalesced_revalidation_uses_mock_lookup_and_stable_key() {
    let auth = auth();
    let cookie = dashboard_session(&auth);
    let coalescer = RevalidationCoalescer::new();
    let mut calls = 0;
    let result = auth
        .revalidate_session_cookie_coalesced(&coalescer, &cookie, ORIGIN, NOW + 60, |token| {
            calls += 1;
            assert_eq!(token, "oauth_login");
            Ok(Some(admin_user()))
        })
        .unwrap()
        .unwrap();
    assert_eq!(calls, 1);
    assert!(result.renewed_cookie.is_some());
    assert_eq!(
        revalidation_key("https://enter.pollinations.ai/userinfo", "cookie-value"),
        "https://enter.pollinations.ai/userinfo:cookie-value"
    );
}

#[test]
fn future_checked_at_is_revalidated_instead_of_accepted_as_fresh() {
    let auth = auth();
    let cookie = dashboard_session(&auth);
    let mut future = auth.read_session_cookie(&cookie, ORIGIN, NOW).unwrap();
    future.checked_at = NOW + 100;
    let future_cookie = auth.session_signer().seal_session(&future).unwrap();
    assert!(matches!(
        auth.read_session_cookie(&future_cookie, ORIGIN, NOW),
        Err(AuthError::InvalidCookie)
    ));

    let result = auth
        .revalidate_session_cookie(&future_cookie, ORIGIN, NOW, |_| Ok(Some(admin_user())))
        .unwrap()
        .unwrap();
    assert_eq!(result.session.checked_at, NOW);
    assert!(result.renewed_cookie.is_some());
}
