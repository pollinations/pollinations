use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Barrier, Mutex,
    },
    thread::{self, ThreadId},
    time::{Duration, Instant},
};

use pollinations_auth::{
    AuthConfig, AuthError, BlockingPool, EnterResult, EnterSession, EnterSessionVerifier,
    HttpRequest, HttpResponse, OAuthTransport, OuterRouteAdapter, OuterRouteAdapterBuilder,
    PollinationsAuth, Result as AuthResult, RevalidationCoalescer, RouteAdapter, SessionTokenCodec,
    SessionTokenConfig, ThreadBlockingPool, TokenRequest, TokenResponse, Userinfo, SESSION_COOKIE,
};
use url::Url;

const SECRET: &str = "test-session-secret-at-least-32-characters";
const TOKEN_SECRET: &str = "test-better-auth-secret";
const CLIENT_ID: &str = "pk_internal_tools";
const ORIGIN: &str = "https://kpi.pollinations.ai";
const NOW: i64 = 1_700_000_000;
const ENCRYPTED_TOKEN: &str = "AAECAwQFBgcICQoL.T1S6MFplMmfwyV01cUTqsNMhRHXx-evvA8xi";

struct MockTransport;

impl OAuthTransport for MockTransport {
    fn exchange_code(&self, _: &TokenRequest) -> AuthResult<TokenResponse> {
        Err(AuthError::AuthUnavailable)
    }

    fn userinfo(&self, _: &str) -> AuthResult<Option<Userinfo>> {
        Ok(Some(Userinfo::new("user-1", "alice@example.com", "admin")))
    }
}

struct CoalescingTransport {
    calls: AtomicUsize,
    started: Mutex<mpsc::Sender<()>>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl CoalescingTransport {
    fn new(started: mpsc::Sender<()>, release: mpsc::Receiver<()>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            started: Mutex::new(started),
            release: Mutex::new(release),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl OAuthTransport for CoalescingTransport {
    fn exchange_code(&self, _: &TokenRequest) -> AuthResult<TokenResponse> {
        Err(AuthError::AuthUnavailable)
    }

    fn userinfo(&self, _: &str) -> AuthResult<Option<Userinfo>> {
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
            self.started.lock().unwrap().send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
        }
        Ok(Some(Userinfo::new("user-1", "alice@example.com", "admin")))
    }
}

struct EmptySubjectVerifier;

impl EnterSessionVerifier for EmptySubjectVerifier {
    fn get_session(&self, _: &HttpRequest) -> EnterResult<Option<EnterSession>> {
        Ok(Some(EnterSession::new("", "alice@example.com")))
    }

    fn assert_not_banned(&self, _: &EnterSession, _: i64) -> EnterResult<()> {
        Ok(())
    }

    fn assert_staging_access(&self, _: &EnterSession, _: i64) -> EnterResult<()> {
        Ok(())
    }

    fn check_rate_limit(&self, _: &EnterSession, _: i64) -> EnterResult<()> {
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct InlinePool;

impl BlockingPool for InlinePool {
    fn run<F>(&self, job: F) -> AuthResult<Option<HttpResponse>>
    where
        F: FnOnce() -> AuthResult<Option<HttpResponse>> + Send + 'static,
    {
        job()
    }
}

struct FailingPool;

impl BlockingPool for FailingPool {
    fn run<F>(&self, _: F) -> AuthResult<Option<HttpResponse>>
    where
        F: FnOnce() -> AuthResult<Option<HttpResponse>> + Send + 'static,
    {
        Err(AuthError::AuthUnavailable)
    }
}

#[derive(Clone)]
struct ThreadPool {
    threads: Arc<Mutex<Vec<ThreadId>>>,
    inner: ThreadBlockingPool,
}

impl ThreadPool {
    fn new() -> Self {
        Self {
            threads: Arc::new(Mutex::new(Vec::new())),
            inner: ThreadBlockingPool,
        }
    }

    fn threads(&self) -> Vec<ThreadId> {
        self.threads.lock().unwrap().clone()
    }
}

impl BlockingPool for ThreadPool {
    fn run<F>(&self, job: F) -> AuthResult<Option<HttpResponse>>
    where
        F: FnOnce() -> AuthResult<Option<HttpResponse>> + Send + 'static,
    {
        let threads = Arc::clone(&self.threads);
        self.inner.run(move || {
            threads.lock().unwrap().push(thread::current().id());
            job()
        })
    }
}

fn auth() -> Arc<PollinationsAuth> {
    Arc::new(PollinationsAuth::new(AuthConfig::new(CLIENT_ID, SECRET).unwrap()).unwrap())
}

fn codec() -> Arc<SessionTokenCodec> {
    Arc::new(
        SessionTokenCodec::new(&SessionTokenConfig::new(TOKEN_SECRET, "production").unwrap())
            .unwrap(),
    )
}

fn outer<P: BlockingPool>(pool: P) -> OuterRouteAdapter<MockTransport, P> {
    OuterRouteAdapter::new(
        auth(),
        Arc::new(MockTransport),
        codec(),
        Arc::new(RevalidationCoalescer::new()),
        pool,
    )
}

fn request(method: &str, url: &str) -> HttpRequest {
    HttpRequest::new(method, Url::parse(url).unwrap())
}

fn dashboard_session(auth: &PollinationsAuth) -> String {
    auth.create_session_cookie_with_encrypted_token(
        Userinfo::new("user-1", "alice@example.com", "admin"),
        ORIGIN,
        ENCRYPTED_TOKEN,
        Some(3600.0),
        NOW,
    )
    .unwrap()
}

fn session_request(cookie: &str) -> HttpRequest {
    request("GET", "https://kpi.pollinations.ai/auth/session")
        .with_header("Cookie", format!("{SESSION_COOKIE}={cookie}"))
}

fn wait_until(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !condition() {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(1));
    }
    true
}

#[test]
fn owned_url_parts_build_absolute_request_urls() {
    let request = HttpRequest::from_parts(
        "POST",
        "http",
        "127.0.0.1",
        Some(4280),
        "/api/session-token?next=%2Fweekly",
        vec![
            ("Origin".to_owned(), "http://127.0.0.1:4280".to_owned()),
            ("X-Duplicate".to_owned(), "one".to_owned()),
            ("X-Duplicate".to_owned(), "two".to_owned()),
        ],
    )
    .unwrap();

    assert_eq!(request.method, "POST");
    assert_eq!(request.url.scheme(), "http");
    assert_eq!(request.url.host_str(), Some("127.0.0.1"));
    assert_eq!(request.url.port(), Some(4280));
    assert_eq!(request.url.path(), "/api/session-token");
    assert_eq!(request.url.query(), Some("next=%2Fweekly"));
    assert_eq!(request.headers.len(), 3);
    assert_eq!(request.headers[1].1, "one");
    assert_eq!(request.headers[2].1, "two");

    assert!(
        HttpRequest::from_parts("GET", "https", "example.com", None, "relative", vec![]).is_err()
    );
    assert!(HttpRequest::from_parts(
        "GET",
        "https",
        "example.com/path",
        None,
        "/auth/session",
        vec![],
    )
    .is_err());
}

#[test]
fn outer_adapter_preserves_none_fall_through() {
    let outer = outer(InlinePool);
    let request = request("GET", "https://kpi.pollinations.ai/not-a-route");
    assert!(outer.handle(request, NOW).unwrap().is_none());
}

#[test]
fn outer_adapter_preserves_response_bytes_and_duplicate_cookies() {
    let auth = auth();
    let transport = Arc::new(MockTransport);
    let codec = codec();
    let coalescer = Arc::new(RevalidationCoalescer::new());
    let direct = RouteAdapter::new(
        auth.as_ref(),
        transport.as_ref(),
        codec.as_ref(),
        coalescer.as_ref(),
    );
    let outer = OuterRouteAdapter::new(
        Arc::clone(&auth),
        Arc::clone(&transport),
        Arc::clone(&codec),
        Arc::clone(&coalescer),
        InlinePool,
    );

    let session_request = request("GET", "https://kpi.pollinations.ai/auth/session");
    let expected = direct.handle(&session_request, NOW).unwrap().unwrap();
    let actual = outer.handle(session_request, NOW).unwrap().unwrap();
    assert_eq!(actual, expected);
    assert_eq!(actual.status, 401);
    assert_eq!(actual.body.as_slice(), b"{\"user\":null}");
    assert_eq!(actual.header("Cache-Control"), Some("no-store"));

    let logout =
        request("POST", "https://kpi.pollinations.ai/auth/logout").with_header("Origin", ORIGIN);
    let expected = direct.handle(&logout, NOW).unwrap().unwrap();
    let actual = outer.handle(logout, NOW).unwrap().unwrap();
    assert_eq!(actual, expected);
    assert_eq!(actual.status, 204);
    assert_eq!(actual.header_values("Set-Cookie").len(), 2);
}

#[test]
fn outer_adapter_propagates_route_and_pool_errors() {
    let route_error = outer(ThreadBlockingPool)
        .with_enter_verifier(Arc::new(EmptySubjectVerifier))
        .handle(
            request("POST", "https://kpi.pollinations.ai/api/session-token")
                .with_header("Origin", ORIGIN),
            NOW,
        )
        .unwrap_err();
    assert_eq!(
        route_error,
        AuthError::InvalidOAuthRequest("subject is required")
    );

    let pool_error = outer(FailingPool)
        .handle(
            request("GET", "https://kpi.pollinations.ai/not-a-route"),
            NOW,
        )
        .unwrap_err();
    assert_eq!(pool_error, AuthError::AuthUnavailable);
}

#[test]
fn outer_adapter_runs_jobs_on_injected_blocking_pool() {
    let pool = ThreadPool::new();
    let outer = outer(pool.clone());
    let response = outer
        .handle(
            request("GET", "https://kpi.pollinations.ai/auth/session"),
            NOW,
        )
        .unwrap()
        .unwrap();
    assert_eq!(response.status, 401);

    let threads = pool.threads();
    assert_eq!(threads.len(), 1);
    assert_ne!(threads[0], thread::current().id());
}

#[test]
fn thread_blocking_pool_propagates_job_errors_and_panics() {
    let pool = ThreadBlockingPool;
    let error = pool.run(|| Err(AuthError::InvalidState)).unwrap_err();
    assert_eq!(error, AuthError::InvalidState);

    let panic = pool
        .run(|| -> AuthResult<Option<HttpResponse>> { panic!("worker panic") })
        .unwrap_err();
    assert_eq!(panic, AuthError::AuthUnavailable);
}

#[test]
fn thread_blocking_pool_runs_jobs_concurrently() {
    let pool = ThreadBlockingPool;
    let barrier = Arc::new(Barrier::new(2));
    let (tx, rx) = mpsc::channel();
    let caller = thread::current().id();

    let spawn = |id: usize| {
        let pool = pool;
        let barrier = Arc::clone(&barrier);
        let tx = tx.clone();
        thread::spawn(move || {
            pool.run(move || {
                barrier.wait();
                tx.send((id, thread::current().id())).unwrap();
                Ok(None)
            })
        })
    };
    let first = spawn(1);
    let second = spawn(2);

    let workers = [
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
    ];
    assert!(workers.iter().any(|(id, _)| *id == 1));
    assert!(workers.iter().any(|(id, _)| *id == 2));
    assert_ne!(workers[0].1, workers[1].1);
    assert!(workers.iter().all(|(_, id)| *id != caller));
    assert!(first.join().unwrap().unwrap().is_none());
    assert!(second.join().unwrap().unwrap().is_none());
}

#[test]
fn outer_adapter_thread_pool_coalesces_concurrent_revalidation() {
    let auth = auth();
    let cookie = dashboard_session(&auth);
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let transport = Arc::new(CoalescingTransport::new(started_tx, release_rx));
    let pool = ThreadPool::new();
    let outer = Arc::new(OuterRouteAdapter::new(
        auth,
        transport.clone(),
        codec(),
        Arc::new(RevalidationCoalescer::new()),
        pool.clone(),
    ));

    let first_outer = Arc::clone(&outer);
    let first_cookie = cookie.clone();
    let first = thread::spawn(move || first_outer.handle(session_request(&first_cookie), NOW + 60));
    if started_rx.recv_timeout(Duration::from_secs(5)).is_err() {
        let _ = release_tx.send(());
        let _ = first.join();
        panic!("first lookup did not start");
    }

    let second_outer = Arc::clone(&outer);
    let second = thread::spawn(move || second_outer.handle(session_request(&cookie), NOW + 60));
    let second_started = wait_until(|| pool.threads().len() >= 2);
    // Let the second worker join the in-flight lookup before releasing the leader.
    thread::sleep(Duration::from_millis(250));
    let _ = release_tx.send(());

    let first_result = first.join().unwrap();
    let second_result = second.join().unwrap();
    assert!(second_started, "second worker did not start");
    let first_response = first_result.unwrap().unwrap();
    let second_response = second_result.unwrap().unwrap();
    assert_eq!(first_response.status, 200);
    assert_eq!(second_response.status, 200);
    assert_eq!(transport.calls(), 1);
}

#[test]
fn http_response_into_parts_destructures_for_framework_conversion() {
    let response = HttpResponse::new(201)
        .with_header("Content-Type", "application/json")
        .with_header("Set-Cookie", "a=1")
        .with_header("Set-Cookie", "b=2")
        .with_body(b"{\"ok\":true}".to_vec());
    let (status, headers, body) = response.into_parts();
    assert_eq!(status, 201);
    assert_eq!(
        headers,
        vec![
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Set-Cookie".to_owned(), "a=1".to_owned()),
            ("Set-Cookie".to_owned(), "b=2".to_owned()),
        ]
    );
    assert_eq!(body, b"{\"ok\":true}".to_vec());
}

#[test]
fn outer_route_adapter_builder_wires_all_components() {
    let auth = auth();
    let transport = Arc::new(MockTransport);
    let codec = codec();
    let coalescer = Arc::new(RevalidationCoalescer::new());

    let outer = OuterRouteAdapterBuilder::new(auth, transport, codec)
        .with_coalescer(Arc::clone(&coalescer))
        .with_enter_verifier(Arc::new(EmptySubjectVerifier))
        .build(InlinePool);

    // Unknown route falls through.
    let unknown = request("GET", "https://kpi.pollinations.ai/not-a-route");
    assert!(outer.handle(unknown, NOW).unwrap().is_none());

    // Enter verifier is wired: empty subject causes a route error.
    let token_req = request("POST", "https://kpi.pollinations.ai/api/session-token")
        .with_header("Origin", ORIGIN);
    let error = outer.handle(token_req, NOW).unwrap_err();
    assert_eq!(error, AuthError::InvalidOAuthRequest("subject is required"));
}

#[test]
fn outer_route_adapter_builder_defaults_coalescer_and_skips_enter() {
    let outer = OuterRouteAdapterBuilder::new(auth(), Arc::new(MockTransport), codec())
        .build(ThreadBlockingPool);

    let session_req = request("GET", "https://kpi.pollinations.ai/auth/session");
    let response = outer.handle(session_req, NOW).unwrap().unwrap();
    assert_eq!(response.status, 401);

    // Without an Enter verifier, session-token falls back to dashboard auth.
    let token_req = request("POST", "https://kpi.pollinations.ai/api/session-token")
        .with_header("Origin", ORIGIN);
    let response = outer.handle(token_req, NOW).unwrap().unwrap();
    assert_eq!(response.status, 401);
}
