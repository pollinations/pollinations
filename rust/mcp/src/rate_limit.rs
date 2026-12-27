use std::collections::HashMap;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::dispatch::ToolError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitDecision {
    pub allowed: bool,
    /// Seconds until the current fixed window expires. Allowed decisions use 0.
    pub retry_after: u64,
}

impl RateLimitDecision {
    pub fn allowed() -> Self {
        Self {
            allowed: true,
            retry_after: 0,
        }
    }

    pub fn denied(retry_after: u64) -> Self {
        Self {
            allowed: false,
            retry_after,
        }
    }

    pub fn success(&self) -> bool {
        self.allowed
    }
}

/// Boundary for a shared/distributed rate limiter. Implementations may forward
/// the check to Redis, a gateway, or another shared store; tests can use the
/// in-memory implementation below.
pub trait RateLimitAdapter: Send + Sync {
    fn check(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
    ) -> Result<RateLimitDecision, ToolError>;

    /// Deterministic form for loopback tests. The default keeps existing
    /// adapters simple while the in-memory adapter overrides it with `now`.
    fn check_at(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
        _now: Instant,
    ) -> Result<RateLimitDecision, ToolError> {
        self.check(key, limit, window)
    }
}

#[derive(Debug)]
struct RateWindow {
    started: Instant,
    count: u32,
}

/// Fixed-window local limiter used by tests and small native deployments.
/// Clones share the same windows, which is useful when several loopback
/// adapters are built from one mock.
#[derive(Clone, Default)]
pub struct InMemoryRateLimiter {
    windows: Arc<Mutex<HashMap<String, RateWindow>>>,
}

impl InMemoryRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn check_at_time(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
        now: Instant,
    ) -> Result<RateLimitDecision, ToolError> {
        let mut windows = self
            .windows
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let entry = windows.entry(key.to_owned()).or_insert(RateWindow {
            started: now,
            count: 0,
        });
        if now
            .checked_duration_since(entry.started)
            .unwrap_or_default()
            >= window
        {
            entry.started = now;
            entry.count = 0;
        }
        if limit == 0 || window.is_zero() || entry.count >= limit {
            let retry_after = if window.is_zero() {
                0
            } else {
                let elapsed = now
                    .checked_duration_since(entry.started)
                    .unwrap_or_default();
                window.saturating_sub(elapsed).as_secs().max(1)
            };
            return Ok(RateLimitDecision::denied(retry_after));
        }
        entry.count += 1;
        Ok(RateLimitDecision::allowed())
    }
}

impl RateLimitAdapter for InMemoryRateLimiter {
    fn check(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
    ) -> Result<RateLimitDecision, ToolError> {
        self.check_at_time(key, limit, window, Instant::now())
    }

    fn check_at(
        &self,
        key: &str,
        limit: u32,
        window: Duration,
        now: Instant,
    ) -> Result<RateLimitDecision, ToolError> {
        self.check_at_time(key, limit, window, now)
    }
}

// Keep the mock name discoverable without introducing a second implementation.
pub type InMemoryRateLimitAdapter = InMemoryRateLimiter;
pub type MockRateLimiter = InMemoryRateLimiter;
