//! Session revalidation and in-flight userinfo coalescing helpers.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
};

use crate::{
    session::{normalize_email, Session, SessionSigner, Userinfo},
    Result,
};

type SharedResult = Result<Option<Userinfo>>;
type SharedCell = Arc<OnceLock<SharedResult>>;

/// The result of checking a session. A renewed cookie never changes `exp`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevalidationResult {
    pub session: Session,
    pub renewed_cookie: Option<String>,
    pub max_age: i64,
}

impl RevalidationResult {
    pub(crate) fn fresh(session: Session, now: i64) -> Self {
        let max_age = session.remaining_lifetime(now);
        Self {
            session,
            renewed_cookie: None,
            max_age,
        }
    }
}

/// Apply a mocked or adapted userinfo result to one caller's session.
/// `None` means revoked access; a different subject or non-admin role is also
/// rejected. Profile fields are replaced, while expiry and token stay fixed.
pub(crate) fn apply_userinfo(
    signer: &SessionSigner,
    mut session: Session,
    current: Option<Userinfo>,
    now: i64,
) -> Result<Option<RevalidationResult>> {
    let Some(current) = current else {
        return Ok(None);
    };
    if current.sub != session.sub || current.role != "admin" {
        return Ok(None);
    }

    session.role = current.role;
    session.email = normalize_email(&current.email);
    session.name = current.name;
    session.picture = current.picture;
    session.preferred_username = current.preferred_username;
    session.checked_at = now;
    let renewed_cookie = signer.seal_session(&session)?;
    let max_age = session.remaining_lifetime(now);
    Ok(Some(RevalidationResult {
        session,
        renewed_cookie: Some(renewed_cookie),
        max_age,
    }))
}

pub fn revalidation_key(userinfo_url: &str, cookie_value: &str) -> String {
    format!("{userinfo_url}:{cookie_value}")
}

/// Coalesce only in-flight userinfo lookups. Each caller applies the shared
/// result to its own session, so renewal timestamps and cookies stay local.
#[derive(Clone)]
pub struct RevalidationCoalescer {
    pending: Arc<Mutex<HashMap<String, SharedCell>>>,
}

impl RevalidationCoalescer {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Run one lookup for a key. Concurrent callers wait on the same
    /// `OnceLock`; completed entries are removed so this is not a cache.
    pub fn run<F>(&self, key: impl Into<String>, f: F) -> Result<Option<Userinfo>>
    where
        F: FnOnce() -> Result<Option<Userinfo>>,
    {
        let key = key.into();
        let cell = {
            let mut pending = lock(&self.pending);
            pending
                .entry(key.clone())
                .or_insert_with(|| Arc::new(OnceLock::new()))
                .clone()
        };
        let result = cell.get_or_init(f).clone();

        let mut pending = lock(&self.pending);
        if pending
            .get(&key)
            .map_or(false, |current| Arc::ptr_eq(current, &cell))
        {
            pending.remove(&key);
        }
        result
    }
}

impl Default for RevalidationCoalescer {
    fn default() -> Self {
        Self::new()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc,
        },
        thread,
        time::{Duration, Instant},
    };

    use super::*;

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
    fn concurrent_callers_share_one_lookup_and_clean_up() {
        let coalescer = RevalidationCoalescer::new();
        let key = "key".to_owned();
        let cell: SharedCell = Arc::new(OnceLock::new());
        lock(&coalescer.pending).insert(key.clone(), cell.clone());

        let calls = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let leader_coalescer = coalescer.clone();
        let leader_key = key.clone();
        let leader_calls = calls.clone();
        let leader = thread::spawn(move || {
            leader_coalescer.run(leader_key, || {
                leader_calls.fetch_add(1, Ordering::SeqCst);
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok(Some(Userinfo::new("user-1", "alice@example.com", "admin")))
            })
        });
        if started_rx.recv_timeout(Duration::from_secs(5)).is_err() {
            let _ = release_tx.send(());
            let _ = leader.join();
            panic!("leader lookup did not start");
        }

        let waiter_coalescer = coalescer.clone();
        let waiter_key = key.clone();
        let waiter = thread::spawn(move || {
            waiter_coalescer.run(waiter_key, || -> SharedResult {
                panic!("waiter lookup should not run")
            })
        });
        // Map + test + leader + waiter references prove the waiter claimed the
        // same cell before the leader is allowed to finish.
        let waiter_claimed = wait_until(|| Arc::strong_count(&cell) >= 4);
        release_tx.send(()).unwrap();
        let leader_result = leader.join().unwrap();
        let waiter_result = waiter.join();

        assert!(waiter_claimed);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(leader_result, waiter_result.unwrap());
        assert!(lock(&coalescer.pending).is_empty());
    }
}
