use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    sync::{Arc, Mutex},
    time::Duration as StdDuration,
};

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};

use crate::types::AuthIdentity;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterError(pub String);

impl fmt::Display for AdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AdapterError {}

impl From<String> for AdapterError {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for AdapterError {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthError {
    Invalid,
    Unavailable,
    RateLimited { retry_after: u64 },
}

/// Authentication is deliberately outside the HTTP and storage layers. A
/// production adapter can call Enter; tests use `MockAuth` without network or
/// credentials.
#[async_trait]
pub trait AuthAdapter: Send + Sync {
    async fn verify(&self, api_key: &str) -> Result<AuthIdentity, AuthError>;
}

/// Enter's key-verification binding, expressed without Cloudflare types.
pub use AuthAdapter as EnterAdapter;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RateLimitDecision {
    pub allowed: bool,
    pub retry_after: u64,
}

/// Rate-limit boundary for upload, gallery, library, and invalid-key budgets.
/// Implementations can use Cloudflare Rate Limiting, Redis, or a local mock.
#[async_trait]
pub trait RateLimitAdapter: Send + Sync {
    async fn check(
        &self,
        key: &str,
        limit: u32,
        window: StdDuration,
    ) -> Result<RateLimitDecision, AdapterError>;

    /// Fixed-time form for deterministic tests. Existing adapters only need
    /// to implement `check`; the default preserves their behavior.
    async fn check_at(
        &self,
        key: &str,
        limit: u32,
        window: StdDuration,
        _now: DateTime<Utc>,
    ) -> Result<RateLimitDecision, AdapterError> {
        self.check(key, limit, window).await
    }
}

/// Fixed-window local rate limiter used by tests and small native deployments.
#[derive(Clone, Default)]
pub struct InMemoryRateLimiter {
    entries: Arc<Mutex<HashMap<String, (DateTime<Utc>, u32)>>>,
}

impl InMemoryRateLimiter {
    fn check_at_time(
        &self,
        key: &str,
        limit: u32,
        window: StdDuration,
        now: DateTime<Utc>,
    ) -> Result<RateLimitDecision, AdapterError> {
        let window = ChronoDuration::from_std(window).unwrap_or_else(|_| ChronoDuration::MAX);
        let mut entries = self.entries.lock().expect("rate limit lock");
        let entry = entries.entry(key.to_string()).or_insert((now, 0));
        let elapsed = now
            .signed_duration_since(entry.0)
            .max(ChronoDuration::zero());
        if elapsed >= window {
            *entry = (now, 0);
        }
        if entry.1 < limit {
            entry.1 += 1;
            return Ok(RateLimitDecision {
                allowed: true,
                retry_after: 0,
            });
        }
        let elapsed = now
            .signed_duration_since(entry.0)
            .max(ChronoDuration::zero());
        let remaining = if elapsed >= window {
            ChronoDuration::zero()
        } else {
            window - elapsed
        };
        Ok(RateLimitDecision {
            allowed: false,
            retry_after: remaining.num_seconds().max(1) as u64,
        })
    }
}

#[async_trait]
impl RateLimitAdapter for InMemoryRateLimiter {
    async fn check(
        &self,
        key: &str,
        limit: u32,
        window: StdDuration,
    ) -> Result<RateLimitDecision, AdapterError> {
        self.check_at_time(key, limit, window, Utc::now())
    }

    async fn check_at(
        &self,
        key: &str,
        limit: u32,
        window: StdDuration,
        now: DateTime<Utc>,
    ) -> Result<RateLimitDecision, AdapterError> {
        self.check_at_time(key, limit, window, now)
    }
}

/// Distributed rate-limit boundary; the in-memory implementation is the
/// loopback mock for local tests and native deployments.
pub use RateLimitAdapter as DistributedRateLimitAdapter;

#[derive(Clone, Default)]
pub struct MockAuth {
    identities: Arc<Mutex<HashMap<String, AuthIdentity>>>,
    unavailable: Arc<Mutex<bool>>,
    calls: Arc<Mutex<usize>>,
}

impl MockAuth {
    pub fn insert(&self, api_key: impl Into<String>, identity: AuthIdentity) {
        self.identities
            .lock()
            .expect("mock auth lock")
            .insert(api_key.into(), identity);
    }

    pub fn set_unavailable(&self, unavailable: bool) {
        *self.unavailable.lock().expect("mock auth lock") = unavailable;
    }

    pub fn call_count(&self) -> usize {
        *self.calls.lock().expect("mock auth lock")
    }
}

pub use MockAuth as LoopbackEnter;

#[async_trait]
impl AuthAdapter for MockAuth {
    async fn verify(&self, api_key: &str) -> Result<AuthIdentity, AuthError> {
        *self.calls.lock().expect("mock auth lock") += 1;
        if *self.unavailable.lock().expect("mock auth lock") {
            return Err(AuthError::Unavailable);
        }
        self.identities
            .lock()
            .expect("mock auth lock")
            .get(api_key)
            .cloned()
            .ok_or(AuthError::Invalid)
    }
}

/// Metadata needed to serve an object without downloading its bytes.
/// `uploaded_at` is the storage write time used for retention; `stored_at` is
/// the original upload version sent back by library clients.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectMetadata {
    pub id: String,
    pub content_type: String,
    pub cache_control: String,
    pub size: u64,
    pub uploaded_at: DateTime<Utc>,
    pub stored_at: Option<String>,
    pub original_name: Option<String>,
    pub owner_user_id: Option<String>,
    pub app_key_id: Option<String>,
    pub key_type: Option<String>,
    pub key_id: Option<String>,
    pub uploaded_by: Option<String>,
    /// Trusted generated-response headers are stored without the `header_`
    /// prefix and replayed by the HTTP layer.
    pub extra_headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredObject {
    pub metadata: ObjectMetadata,
    pub bytes: Vec<u8>,
}

pub(crate) fn stage_metadata(id: &str, size: u64) -> ObjectMetadata {
    ObjectMetadata {
        id: id.to_string(),
        content_type: "application/octet-stream".to_string(),
        cache_control: "no-store".to_string(),
        size,
        uploaded_at: Utc::now(),
        stored_at: None,
        original_name: None,
        owner_user_id: None,
        app_key_id: None,
        key_type: None,
        key_id: None,
        uploaded_by: None,
        extra_headers: BTreeMap::new(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ByteRange {
    pub offset: u64,
    pub length: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PutCondition {
    Always,
    IfAbsent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PutResult {
    Stored,
    Conflict,
}

/// Storage adapter boundary. Implementations may use object storage, a local
/// filesystem, or the in-memory mock; no Cloudflare types cross this boundary.
#[async_trait]
pub trait StorageAdapter: Send + Sync {
    async fn head(&self, id: &str) -> Result<Option<ObjectMetadata>, AdapterError>;

    /// `range` selects bytes from the stored object. Metadata always describes
    /// the complete object, including its full size.
    async fn get(
        &self,
        id: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<StoredObject>, AdapterError>;

    async fn put(
        &self,
        object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError>;

    async fn delete(&self, id: &str) -> Result<(), AdapterError>;

    /// Rewrite the same object version to restart its lifecycle. `false`
    /// means it was deleted or replaced and must not be resurrected.
    async fn refresh_ttl(
        &self,
        id: &str,
        expected_uploaded_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool, AdapterError>;

    /// List object metadata by key prefix for cron and repair jobs.
    async fn list(
        &self,
        _prefix: &str,
        _limit: usize,
    ) -> Result<Vec<ObjectMetadata>, AdapterError> {
        Err(AdapterError("Storage listing is not supported".into()))
    }

    /// Start a chunk-wise staged upload under a non-public temporary key.
    async fn create_stage(&self, _key: &str) -> Result<(), AdapterError> {
        Err(AdapterError("Staged uploads are not supported".into()))
    }

    async fn write_stage(&self, _key: &str, _bytes: &[u8]) -> Result<(), AdapterError> {
        Err(AdapterError("Staged uploads are not supported".into()))
    }

    async fn finish_stage(&self, _key: &str) -> Result<(), AdapterError> {
        Err(AdapterError("Staged uploads are not supported".into()))
    }

    /// Move staged bytes to their final key without buffering them in the
    /// caller. `object.bytes` is ignored; metadata.size is checked by storage.
    async fn commit_stage(
        &self,
        _temporary_key: &str,
        _object: StoredObject,
        _condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        Err(AdapterError("Staged uploads are not supported".into()))
    }

    async fn abort_stage(&self, key: &str) -> Result<(), AdapterError> {
        self.delete(key).await
    }
}

/// Local storage mock with conditional writes and range support.
// ponytail: one global mutex is sufficient for tests; use sharded or asynchronous
// storage when this adapter is replaced for production throughput.
#[derive(Clone, Default)]
pub struct InMemoryStorage {
    objects: Arc<Mutex<HashMap<String, StoredObject>>>,
    stage_writes: Arc<Mutex<Vec<usize>>>,
}

impl InMemoryStorage {
    pub fn len(&self) -> usize {
        self.objects.lock().expect("storage lock").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn stage_write_sizes(&self) -> Vec<usize> {
        self.stage_writes.lock().expect("storage lock").clone()
    }

    /// Test/maintenance hook for exercising retention without waiting days.
    pub fn set_uploaded_at(&self, id: &str, uploaded_at: DateTime<Utc>) -> bool {
        let mut objects = self.objects.lock().expect("storage lock");
        let Some(object) = objects.get_mut(id) else {
            return false;
        };
        object.metadata.uploaded_at = uploaded_at;
        true
    }
}

#[async_trait]
impl StorageAdapter for InMemoryStorage {
    async fn head(&self, id: &str) -> Result<Option<ObjectMetadata>, AdapterError> {
        Ok(self
            .objects
            .lock()
            .expect("storage lock")
            .get(id)
            .map(|object| object.metadata.clone()))
    }

    async fn get(
        &self,
        id: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<StoredObject>, AdapterError> {
        let mut objects = self.objects.lock().expect("storage lock");
        let Some(stored) = objects.get_mut(id) else {
            return Ok(None);
        };
        let mut result = stored.clone();
        if let Some(range) = range {
            let start = usize::try_from(range.offset)
                .map_err(|_| AdapterError("range offset is too large".into()))?;
            let length = usize::try_from(range.length)
                .map_err(|_| AdapterError("range length is too large".into()))?;
            let end = start
                .checked_add(length)
                .ok_or_else(|| AdapterError("range overflow".into()))?;
            if end > result.bytes.len() {
                return Ok(None);
            }
            result.bytes = result.bytes[start..end].to_vec();
        }
        Ok(Some(result))
    }

    async fn put(
        &self,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        object.metadata.size = object.bytes.len() as u64;
        let mut objects = self.objects.lock().expect("storage lock");
        if condition == PutCondition::IfAbsent && objects.contains_key(&object.metadata.id) {
            return Ok(PutResult::Conflict);
        }
        objects.insert(object.metadata.id.clone(), object);
        Ok(PutResult::Stored)
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        self.objects.lock().expect("storage lock").remove(id);
        Ok(())
    }

    async fn refresh_ttl(
        &self,
        id: &str,
        expected_uploaded_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool, AdapterError> {
        let mut objects = self.objects.lock().expect("storage lock");
        let Some(object) = objects.get_mut(id) else {
            return Ok(false);
        };
        if object.metadata.uploaded_at != expected_uploaded_at {
            return Ok(false);
        }
        object.metadata.uploaded_at = now;
        Ok(true)
    }

    async fn list(&self, prefix: &str, limit: usize) -> Result<Vec<ObjectMetadata>, AdapterError> {
        let objects = self.objects.lock().expect("storage lock");
        let mut metadata = objects
            .values()
            .filter(|object| object.metadata.id.starts_with(prefix))
            .map(|object| object.metadata.clone())
            .collect::<Vec<_>>();
        metadata.sort_by(|a, b| a.id.cmp(&b.id));
        metadata.truncate(limit);
        Ok(metadata)
    }

    async fn create_stage(&self, key: &str) -> Result<(), AdapterError> {
        let mut objects = self.objects.lock().expect("storage lock");
        if objects.contains_key(key) {
            return Err(AdapterError("Staged upload already exists".into()));
        }
        objects.insert(
            key.to_string(),
            StoredObject {
                metadata: stage_metadata(key, 0),
                bytes: Vec::new(),
            },
        );
        Ok(())
    }

    async fn write_stage(&self, key: &str, bytes: &[u8]) -> Result<(), AdapterError> {
        let mut objects = self.objects.lock().expect("storage lock");
        let object = objects
            .get_mut(key)
            .ok_or_else(|| AdapterError("Staged upload disappeared".into()))?;
        object.bytes.extend_from_slice(bytes);
        object.metadata.size = object.bytes.len() as u64;
        self.stage_writes
            .lock()
            .expect("storage lock")
            .push(bytes.len());
        Ok(())
    }

    async fn finish_stage(&self, key: &str) -> Result<(), AdapterError> {
        if self.objects.lock().expect("storage lock").contains_key(key) {
            Ok(())
        } else {
            Err(AdapterError("Staged upload disappeared".into()))
        }
    }

    async fn commit_stage(
        &self,
        temporary_key: &str,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        let mut objects = self.objects.lock().expect("storage lock");
        let final_id = object.metadata.id.clone();
        if condition == PutCondition::IfAbsent && objects.contains_key(&final_id) {
            return Ok(PutResult::Conflict);
        }
        let staged = objects
            .remove(temporary_key)
            .ok_or_else(|| AdapterError("Staged upload disappeared".into()))?;
        object.bytes = staged.bytes;
        object.metadata.size = object.bytes.len() as u64;
        objects.insert(final_id, object);
        Ok(PutResult::Stored)
    }
}

pub use InMemoryRateLimiter as InMemoryDistributedRateLimiter;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PrivacyOptions {
    pub preserve_orientation: bool,
    pub preserve_color_profile: bool,
}

impl Default for PrivacyOptions {
    fn default() -> Self {
        Self {
            preserve_orientation: true,
            preserve_color_profile: true,
        }
    }
}

/// Image privacy processor boundary. Local pure codecs and production
/// implementations must reject unparseable images rather than returning the
/// original bytes. Media fails closed when no adapter is configured.
#[async_trait]
pub trait PrivacyAdapter: Send + Sync {
    async fn strip_metadata(
        &self,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Vec<u8>, AdapterError>;

    async fn strip_metadata_with_options(
        &self,
        content_type: &str,
        bytes: &[u8],
        _options: PrivacyOptions,
    ) -> Result<Vec<u8>, AdapterError> {
        self.strip_metadata(content_type, bytes).await
    }
}
