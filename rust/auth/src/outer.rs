//! Owned, framework-neutral adapter around the synchronous route adapter.

use std::{sync::Arc, thread};

use crate::{
    enter::EnterSessionVerifier,
    http::{HttpRequest, HttpResponse},
    revalidation::RevalidationCoalescer,
    routes::RouteAdapter,
    session_token::SessionTokenCodec,
    transport::OAuthTransport,
    AuthError, PollinationsAuth, Result,
};

/// Executes one owned route-handling job on a blocking worker.
///
/// Implementations return the job's result unchanged. Pool infrastructure
/// failures can be reported through the same `Result` as `AuthUnavailable`.
pub trait BlockingPool {
    fn run<F>(&self, job: F) -> Result<Option<HttpResponse>>
    where
        F: FnOnce() -> Result<Option<HttpResponse>> + Send + 'static;
}

/// A blocking pool backed by one `std::thread` per job.
///
/// The thread is joined before returning. Worker panics become
/// `AuthUnavailable`; job errors are returned unchanged. Callers needing a
/// bounded concurrency limit should inject a different pool implementation.
#[derive(Clone, Copy, Debug, Default)]
pub struct ThreadBlockingPool;

impl BlockingPool for ThreadBlockingPool {
    fn run<F>(&self, job: F) -> Result<Option<HttpResponse>>
    where
        F: FnOnce() -> Result<Option<HttpResponse>> + Send + 'static,
    {
        match thread::spawn(job).join() {
            Ok(result) => result,
            Err(_) => Err(AuthError::AuthUnavailable),
        }
    }
}

/// Builder for wiring an `OuterRouteAdapter` with all of its dependencies.
///
/// Production endpoint configuration (OAuth base URL, Enter policy URLs) is
/// supplied by the caller when constructing the transport and verifier; this
/// builder only assembles the already-configured components.
pub struct OuterRouteAdapterBuilder<T> {
    auth: Arc<PollinationsAuth>,
    transport: Arc<T>,
    session_tokens: Arc<SessionTokenCodec>,
    coalescer: Arc<RevalidationCoalescer>,
    enter_verifier: Option<Arc<dyn EnterSessionVerifier + Send + Sync>>,
}

impl<T> OuterRouteAdapterBuilder<T>
where
    T: OAuthTransport + Send + Sync + 'static,
{
    pub fn new(
        auth: Arc<PollinationsAuth>,
        transport: Arc<T>,
        session_tokens: Arc<SessionTokenCodec>,
    ) -> Self {
        Self {
            auth,
            transport,
            session_tokens,
            coalescer: Arc::new(RevalidationCoalescer::new()),
            enter_verifier: None,
        }
    }

    pub fn with_coalescer(mut self, coalescer: Arc<RevalidationCoalescer>) -> Self {
        self.coalescer = coalescer;
        self
    }

    pub fn with_enter_verifier<V>(mut self, verifier: Arc<V>) -> Self
    where
        V: EnterSessionVerifier + Send + Sync + 'static,
    {
        self.enter_verifier = Some(verifier);
        self
    }

    pub fn build<P: BlockingPool>(self, pool: P) -> OuterRouteAdapter<T, P> {
        let mut adapter = OuterRouteAdapter::new(
            self.auth,
            self.transport,
            self.session_tokens,
            self.coalescer,
            pool,
        );
        adapter.enter_verifier = self.enter_verifier;
        adapter
    }
}

/// Moves owned requests through an injected blocking pool without changing
/// `RouteAdapter`'s public behavior.
pub struct OuterRouteAdapter<T, P> {
    auth: Arc<PollinationsAuth>,
    transport: Arc<T>,
    session_tokens: Arc<SessionTokenCodec>,
    coalescer: Arc<RevalidationCoalescer>,
    enter_verifier: Option<Arc<dyn EnterSessionVerifier + Send + Sync>>,
    pool: P,
}

impl<T, P> OuterRouteAdapter<T, P>
where
    T: OAuthTransport + Send + Sync + 'static,
    P: BlockingPool,
{
    pub fn new(
        auth: Arc<PollinationsAuth>,
        transport: Arc<T>,
        session_tokens: Arc<SessionTokenCodec>,
        coalescer: Arc<RevalidationCoalescer>,
        pool: P,
    ) -> Self {
        Self {
            auth,
            transport,
            session_tokens,
            coalescer,
            enter_verifier: None,
            pool,
        }
    }

    pub fn with_enter_verifier<V>(mut self, verifier: Arc<V>) -> Self
    where
        V: EnterSessionVerifier + Send + Sync + 'static,
    {
        self.enter_verifier = Some(verifier);
        self
    }

    /// Handle an owned request, returning `None` for routes owned by another
    /// framework handler. The response, including duplicate headers and body
    /// bytes, is returned without conversion or reconstruction.
    pub fn handle(&self, request: HttpRequest, now: i64) -> Result<Option<HttpResponse>> {
        let auth = Arc::clone(&self.auth);
        let transport = Arc::clone(&self.transport);
        let session_tokens = Arc::clone(&self.session_tokens);
        let coalescer = Arc::clone(&self.coalescer);
        let verifier = self.enter_verifier.clone();

        self.pool.run(move || {
            let routes = RouteAdapter::new(
                auth.as_ref(),
                transport.as_ref(),
                session_tokens.as_ref(),
                coalescer.as_ref(),
            );
            let routes = match verifier.as_ref() {
                Some(verifier) => routes.with_enter_verifier(verifier.as_ref()),
                None => routes,
            };
            routes.handle(&request, now)
        })
    }
}
