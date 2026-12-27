use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};

use pollinations_auth::{
    AuthConfig, AuthError, EnterSession, EnterSessionError, EnterSessionVerifier, HttpEnterConfig,
    HttpEnterSessionVerifier, HttpOAuthTransport, HttpRequest, OAuthTransport, PollinationsAuth,
    RevalidationCoalescer, TokenRequest, Userinfo,
};
use reqwest::blocking::Client;
use url::Url;

const SECRET: &str = "test-session-secret-at-least-32-characters";
const CLIENT_ID: &str = "pk_internal_tools";
const ORIGIN: &str = "https://kpi.pollinations.ai";
const CALLBACK: &str = "https://kpi.pollinations.ai/auth/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const ENCRYPTED_TOKEN: &str = "AAECAwQFBgcICQoL.T1S6MFplMmfwyV01cUTqsNMhRHXx-evvA8xi";
const NOW: i64 = 1_700_000_000;

#[derive(Clone)]
struct RecordedRequest {
    head: String,
    body: String,
}

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    handle: JoinHandle<()>,
}

impl MockServer {
    fn start(responses: Vec<(u16, String)>) -> Self {
        Self::start_with_delay(responses, Duration::ZERO)
    }

    fn start_with_delay(responses: Vec<(u16, String)>, delay: Duration) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let server_requests = requests.clone();
        let handle = thread::spawn(move || {
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_request(&mut stream);
                server_requests.lock().unwrap().push(request);
                if !delay.is_zero() {
                    thread::sleep(delay);
                }
                let _ = write_response(&mut stream, status, &body);
            }
        });
        Self {
            base_url: format!("http://{address}"),
            requests,
            handle,
        }
    }

    fn finish(self) {
        self.handle.join().unwrap();
    }
}

fn read_request(stream: &mut TcpStream) -> RecordedRequest {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut data = Vec::new();
    let mut buffer = [0_u8; 1024];
    let header_end = loop {
        if let Some(position) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            break position + 4;
        }
        let count = stream.read(&mut buffer).unwrap();
        assert!(count > 0, "client closed before sending headers");
        data.extend_from_slice(&buffer[..count]);
    };
    let head = String::from_utf8_lossy(&data[..header_end]).to_string();
    let content_length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0);
    while data.len() < header_end + content_length {
        let count = stream.read(&mut buffer).unwrap();
        assert!(count > 0, "client closed before sending body");
        data.extend_from_slice(&buffer[..count]);
    }
    RecordedRequest {
        head: head.to_lowercase(),
        body: String::from_utf8_lossy(&data[header_end..header_end + content_length]).to_string(),
    }
}

fn write_response(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        500 => "Internal Server Error",
        _ => "Test",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()?;
    Ok(())
}

fn transport(base_url: &str) -> HttpOAuthTransport {
    let config = AuthConfig::new(CLIENT_ID, SECRET)
        .unwrap()
        .with_base_url(base_url)
        .unwrap();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    HttpOAuthTransport::with_client(&config, client).unwrap()
}

fn transport_with_timeout(base_url: &str, timeout: Duration) -> HttpOAuthTransport {
    let config = AuthConfig::new(CLIENT_ID, SECRET)
        .unwrap()
        .with_base_url(base_url)
        .unwrap();
    let client = Client::builder().no_proxy().build().unwrap();
    HttpOAuthTransport::with_client_and_timeout(&config, client, timeout).unwrap()
}

fn enter_verifier(base_url: &str, timeout: Duration) -> HttpEnterSessionVerifier {
    let config = HttpEnterConfig::new(
        Url::parse(&format!("{base_url}/session")).unwrap(),
        Url::parse(&format!("{base_url}/ban")).unwrap(),
        Url::parse(&format!("{base_url}/staging")).unwrap(),
        Url::parse(&format!("{base_url}/rate-limit")).unwrap(),
    )
    .with_header("Authorization", "Bearer test-service-token")
    .with_timeout(timeout)
    .unwrap();
    let client = Client::builder().no_proxy().build().unwrap();
    HttpEnterSessionVerifier::with_client(config, client).unwrap()
}

fn enter_request() -> HttpRequest {
    HttpRequest::new(
        "POST",
        Url::parse("https://kpi.pollinations.ai/api/session-token").unwrap(),
    )
    .with_header("Cookie", "better-auth.session_token=test-cookie")
    .with_header("Authorization", "Bearer incoming-token")
    .with_header("X-API-Key", "incoming-key")
}

fn enter_session() -> EnterSession {
    EnterSession::new("user-1", "alice@example.com")
}

fn token_request() -> TokenRequest {
    TokenRequest::new("code-1", CLIENT_ID, CALLBACK, VERIFIER).unwrap()
}

fn admin_user() -> Userinfo {
    Userinfo::new("user-1", " ALICE@example.com ", "admin")
}

#[test]
fn http_transport_exchanges_code_and_fetches_userinfo() {
    let server = MockServer::start(vec![
        (
            200,
            r#"{"access_token":"oauth_login","token_type":"bearer","expires_in":3600,"scope":"openid"}"#.to_owned(),
        ),
        (
            200,
            r#"{"sub":"user-1","email":"alice@example.com","role":"admin","preferred_username":"alice"}"#.to_owned(),
        ),
    ]);
    let transport = transport(&server.base_url);
    let request = token_request();
    let token = transport.exchange_code(&request).unwrap();
    assert_eq!(token.access_token, "oauth_login");
    assert_eq!(token.token_type.as_deref(), Some("bearer"));
    assert_eq!(token.expires_in, Some(3600.0));
    assert_eq!(token.scope.as_deref(), Some("openid"));

    let user = transport.userinfo(&token.access_token).unwrap().unwrap();
    assert_eq!(user.sub, "user-1");
    assert_eq!(user.email, "alice@example.com");
    assert_eq!(user.role, "admin");

    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert!(requests[0]
        .head
        .starts_with("post /api/auth/oauth2/token http/1.1\r\n"));
    assert!(requests[0]
        .head
        .contains("content-type: application/x-www-form-urlencoded\r\n"));
    assert_eq!(requests[0].body, request.to_form());
    assert!(requests[1]
        .head
        .starts_with("get /api/auth/oauth2/userinfo http/1.1\r\n"));
    assert!(requests[1]
        .head
        .contains("authorization: bearer oauth_login\r\n"));
    server.finish();
}

#[test]
fn http_transport_maps_failures_and_revocation() {
    let server = MockServer::start(vec![
        (400, r#"{"error":"invalid_grant"}"#.to_owned()),
        (401, String::new()),
        (403, String::new()),
        (500, String::new()),
        (200, "not-json".to_owned()),
        (200, r#"{"access_token":""}"#.to_owned()),
        (
            200,
            r#"{"access_token":"oauth_login","expires_in":"not-a-number","token_type":123}"#
                .to_owned(),
        ),
    ]);
    let transport = transport(&server.base_url);
    let request = token_request();
    assert!(matches!(
        transport.exchange_code(&request),
        Err(AuthError::AuthUnavailable)
    ));
    assert!(transport.userinfo("token").unwrap().is_none());
    assert!(transport.userinfo("token").unwrap().is_none());
    assert!(matches!(
        transport.userinfo("token"),
        Err(AuthError::AuthUnavailable)
    ));
    assert!(matches!(
        transport.userinfo("token"),
        Err(AuthError::AuthUnavailable)
    ));
    assert!(matches!(
        transport.exchange_code(&request),
        Err(AuthError::AuthUnavailable)
    ));
    let token = transport.exchange_code(&request).unwrap();
    assert_eq!(token.access_token, "oauth_login");
    assert_eq!(token.expires_in, None);
    assert_eq!(token.token_type, None);
    server.finish();
}

#[test]
fn revalidation_uses_http_transport_with_bearer_token() {
    let server = MockServer::start(vec![(
        200,
        r#"{"sub":"user-1","email":"ALICE@example.com","role":"admin"}"#.to_owned(),
    )]);
    let config = AuthConfig::new(CLIENT_ID, SECRET)
        .unwrap()
        .with_base_url(&server.base_url)
        .unwrap();
    let auth = PollinationsAuth::new(config).unwrap();
    let cookie = auth
        .create_session_cookie_with_encrypted_token(
            admin_user(),
            ORIGIN,
            ENCRYPTED_TOKEN,
            Some(3600.0),
            NOW,
        )
        .unwrap();
    let transport = transport(&server.base_url);
    let fresh = auth
        .revalidate_session_cookie_with_transport(&transport, &cookie, ORIGIN, NOW + 59)
        .unwrap()
        .unwrap();
    assert!(fresh.renewed_cookie.is_none());
    let coalescer = RevalidationCoalescer::new();
    let result = auth
        .revalidate_session_cookie_with_transport_coalesced(
            &coalescer,
            &transport,
            &cookie,
            ORIGIN,
            NOW + 60,
        )
        .unwrap()
        .unwrap();
    assert_eq!(result.session.email, "alice@example.com");
    assert!(result.renewed_cookie.is_some());
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert!(requests[0]
        .head
        .contains("authorization: bearer oauth_login\r\n"));
    server.finish();
}

#[test]
fn http_oauth_transport_enforces_bounded_timeouts() {
    let token_server = MockServer::start_with_delay(
        vec![(200, r#"{"access_token":"oauth_login"}"#.to_owned())],
        Duration::from_millis(200),
    );
    let token_transport = transport_with_timeout(&token_server.base_url, Duration::from_millis(50));
    assert!(matches!(
        token_transport.exchange_code(&token_request()),
        Err(AuthError::AuthUnavailable)
    ));
    token_server.finish();

    let userinfo_server = MockServer::start_with_delay(
        vec![(
            200,
            r#"{"sub":"user-1","email":"alice@example.com","role":"admin"}"#.to_owned(),
        )],
        Duration::from_millis(200),
    );
    let userinfo_transport =
        transport_with_timeout(&userinfo_server.base_url, Duration::from_millis(50));
    assert!(matches!(
        userinfo_transport.userinfo("token"),
        Err(AuthError::AuthUnavailable)
    ));
    userinfo_server.finish();
}

#[test]
fn http_enter_verifier_forwards_auth_and_parses_session() {
    let server = MockServer::start(vec![(
        200,
        r#"{"user":{"id":"user-1","email":"alice@example.com","githubId":42,"banned":null}}"#
            .to_owned(),
    )]);
    let verifier = enter_verifier(&server.base_url, Duration::from_secs(1));
    let session = verifier.get_session(&enter_request()).unwrap().unwrap();
    assert_eq!(session.user_id, "user-1");
    assert_eq!(session.email, "alice@example.com");
    assert_eq!(session.github_id, Some(42));
    assert!(!session.banned);

    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].head.starts_with("get /session http/1.1\r\n"));
    assert!(requests[0]
        .head
        .contains("cookie: better-auth.session_token=test-cookie\r\n"));
    assert!(requests[0]
        .head
        .contains("authorization: bearer incoming-token\r\n"));
    assert!(requests[0].head.contains("x-api-key: incoming-key\r\n"));
    server.finish();
}

#[test]
fn http_enter_verifier_maps_session_outcomes() {
    let server = MockServer::start(vec![
        (200, "null".to_owned()),
        (404, String::new()),
        (401, String::new()),
        (403, String::new()),
        (429, String::new()),
        (503, String::new()),
        (200, "not-json".to_owned()),
    ]);
    let verifier = enter_verifier(&server.base_url, Duration::from_secs(1));
    let request = enter_request();
    assert!(verifier.get_session(&request).unwrap().is_none());
    assert!(verifier.get_session(&request).unwrap().is_none());
    assert!(matches!(
        verifier.get_session(&request),
        Err(EnterSessionError::AuthenticationRequired)
    ));
    assert!(matches!(
        verifier.get_session(&request),
        Err(EnterSessionError::AuthenticationRequired)
    ));
    assert!(matches!(
        verifier.get_session(&request),
        Err(EnterSessionError::RateLimited)
    ));
    assert!(matches!(
        verifier.get_session(&request),
        Err(EnterSessionError::Unavailable)
    ));
    assert!(matches!(
        verifier.get_session(&request),
        Err(EnterSessionError::Unavailable)
    ));
    server.finish();
}

#[test]
fn http_enter_verifier_maps_policy_responses() {
    let server = MockServer::start(vec![
        (204, String::new()),
        (204, String::new()),
        (204, String::new()),
        (403, r#"{"message":"Account banned: test"}"#.to_owned()),
        (403, String::new()),
        (429, String::new()),
        (503, String::new()),
        (401, String::new()),
    ]);
    let verifier = enter_verifier(&server.base_url, Duration::from_secs(1));
    let session = enter_session();
    assert!(verifier.assert_not_banned(&session, NOW).is_ok());
    assert!(verifier.assert_staging_access(&session, NOW).is_ok());
    assert!(verifier.check_rate_limit(&session, NOW).is_ok());
    assert!(matches!(
        verifier.assert_not_banned(&session, NOW),
        Err(EnterSessionError::Banned(message)) if message == "Account banned: test"
    ));
    assert!(matches!(
        verifier.assert_staging_access(&session, NOW),
        Err(EnterSessionError::StagingAccessDenied)
    ));
    assert!(matches!(
        verifier.check_rate_limit(&session, NOW),
        Err(EnterSessionError::RateLimited)
    ));
    assert!(matches!(
        verifier.assert_not_banned(&session, NOW),
        Err(EnterSessionError::Unavailable)
    ));
    assert!(matches!(
        verifier.check_rate_limit(&session, NOW),
        Err(EnterSessionError::AuthenticationRequired)
    ));

    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 8);
    assert!(requests[0].head.starts_with("post /ban http/1.1\r\n"));
    assert!(requests[1].head.starts_with("post /staging http/1.1\r\n"));
    assert!(requests[2]
        .head
        .starts_with("post /rate-limit http/1.1\r\n"));
    for request in &requests {
        assert!(request
            .head
            .contains("authorization: bearer test-service-token\r\n"));
        assert!(request.head.contains("content-type: application/json\r\n"));
        assert!(request.body.contains(r#""userId":"user-1""#));
        assert!(request.body.contains(r#""now":1700000000"#));
    }
    server.finish();
}

#[test]
fn http_enter_verifier_enforces_timeout() {
    let server =
        MockServer::start_with_delay(vec![(200, "null".to_owned())], Duration::from_millis(200));
    let verifier = enter_verifier(&server.base_url, Duration::from_millis(50));
    assert!(matches!(
        verifier.get_session(&enter_request()),
        Err(EnterSessionError::Unavailable)
    ));
    server.finish();
}

#[test]
fn http_oauth_transport_maps_retryable_errors() {
    let server = MockServer::start(vec![(503, String::new()), (429, String::new())]);
    let transport = transport(&server.base_url);
    assert!(matches!(
        transport.exchange_code(&token_request()),
        Err(AuthError::AuthUnavailable)
    ));
    assert!(matches!(
        transport.userinfo("token"),
        Err(AuthError::AuthUnavailable)
    ));
    assert_eq!(server.requests.lock().unwrap().len(), 2);
    server.finish();
}
