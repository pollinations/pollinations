//! Framework-neutral Enter session verification contracts.
//!
//! Runtime adapters implement these traits using Better Auth and Enter's
//! policy services. Tests can provide deterministic local implementations.

use crate::http::HttpRequest;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnterSession {
    pub user_id: String,
    pub email: String,
    pub github_id: Option<u64>,
    pub banned: bool,
    pub ban_expires: Option<String>,
    pub ban_reason: Option<String>,
}

impl EnterSession {
    pub fn new(user_id: impl Into<String>, email: impl Into<String>) -> Self {
        Self {
            user_id: user_id.into(),
            email: email.into(),
            github_id: None,
            banned: false,
            ban_expires: None,
            ban_reason: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnterSessionError {
    AuthenticationRequired,
    Banned(String),
    StagingAccessDenied,
    RateLimited,
    Unavailable,
}

pub type EnterResult<T> = std::result::Result<T, EnterSessionError>;

/// Enter's session-cookie authentication pipeline. Implementations perform
/// Better Auth lookup and the request-time ban, staging, and account-limit
/// checks in that order. The route adapter supplies the request origin check.
pub trait EnterSessionVerifier {
    fn get_session(&self, request: &HttpRequest) -> EnterResult<Option<EnterSession>>;
    fn assert_not_banned(&self, session: &EnterSession, now: i64) -> EnterResult<()>;
    fn assert_staging_access(&self, session: &EnterSession, now: i64) -> EnterResult<()>;
    fn check_rate_limit(&self, session: &EnterSession, now: i64) -> EnterResult<()>;
}
