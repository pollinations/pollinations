use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::adapters::{AdapterError, AdapterRequest, AdapterResponse};

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobStatus {
    Pending,
    Succeeded,
    Failed,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JobError {
    pub status: u16,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JobRecord {
    pub id: String,
    pub dedup_key: String,
    pub cache_key: String,
    pub owner: String,
    pub status: JobStatus,
    pub created_at: u64,
    pub completed_at: Option<u64>,
    pub error: Option<JobError>,
}

impl JobRecord {
    pub fn new(id: String, dedup_key: String, cache_key: String, owner: String) -> Self {
        Self {
            id,
            dedup_key,
            cache_key,
            owner,
            status: JobStatus::Pending,
            created_at: now_millis(),
            completed_at: None,
            error: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredResult {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub expires_at: Option<u64>,
}

impl StoredResult {
    pub fn from_adapter(response: AdapterResponse) -> Self {
        Self {
            status: response.status,
            headers: response.headers,
            body: response.body,
            expires_at: None,
        }
    }

    pub fn into_adapter(self) -> AdapterResponse {
        AdapterResponse {
            status: self.status,
            headers: self.headers,
            body: self.body,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JobSubmission {
    pub record: JobRecord,
    pub created: bool,
}

/// Local persistence boundary for generation jobs. Implementations may use an
/// in-memory store for tests or a durable native store for a native deployment.
pub trait JobPersistenceAdapter: Send + Sync {
    fn submit(&self, record: JobRecord) -> Result<JobSubmission, AdapterError>;
    fn get(&self, id: &str, owner: &str) -> Result<Option<JobRecord>, AdapterError>;
    fn complete(
        &self,
        id: &str,
        owner: &str,
        outcome: Result<StoredResult, JobError>,
    ) -> Result<(), AdapterError>;
    fn result(&self, id: &str, owner: &str) -> Result<Option<StoredResult>, AdapterError>;
    fn cached(&self, key: &str) -> Result<Option<StoredResult>, AdapterError>;

    fn put_cached(&self, _key: &str, _result: StoredResult) -> Result<(), AdapterError> {
        Err(AdapterError::new("Cached result writes are not supported"))
    }
}

#[derive(Clone, Default)]
pub struct InMemoryJobStore {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, JobRecord>,
    results: HashMap<String, StoredResult>,
    cache: HashMap<String, StoredResult>,
}

impl InMemoryJobStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Insert a record directly, useful for deterministic expiry tests.
    pub fn insert_job(&self, record: JobRecord) {
        self.inner
            .lock()
            .expect("job store lock")
            .jobs
            .insert(record.id.clone(), record);
    }

    pub fn get_at(&self, id: &str, owner: &str, now: u64) -> Option<JobRecord> {
        let mut inner = self.inner.lock().expect("job store lock");
        purge_expired(&mut inner, now);
        inner
            .jobs
            .get(id)
            .filter(|record| record.owner == owner)
            .cloned()
    }
}

impl JobPersistenceAdapter for InMemoryJobStore {
    fn submit(&self, record: JobRecord) -> Result<JobSubmission, AdapterError> {
        let mut inner = self.inner.lock().expect("job store lock");
        purge_expired(&mut inner, now_millis());
        if let Some(existing) = inner
            .jobs
            .values()
            .find(|existing| {
                existing.dedup_key == record.dedup_key
                    && existing.owner == record.owner
                    && existing.status != JobStatus::Failed
            })
            .cloned()
        {
            return Ok(JobSubmission {
                record: existing,
                created: false,
            });
        }

        let mut record = record;
        if inner.jobs.contains_key(&record.id) {
            record.id = hash_hex(format!("{}:{}", record.dedup_key, Uuid::new_v4()));
        }
        inner.jobs.insert(record.id.clone(), record.clone());
        Ok(JobSubmission {
            record,
            created: true,
        })
    }

    fn get(&self, id: &str, owner: &str) -> Result<Option<JobRecord>, AdapterError> {
        Ok(self.get_at(id, owner, now_millis()))
    }

    fn complete(
        &self,
        id: &str,
        owner: &str,
        outcome: Result<StoredResult, JobError>,
    ) -> Result<(), AdapterError> {
        let mut inner = self.inner.lock().expect("job store lock");
        let now = now_millis();
        purge_expired(&mut inner, now);
        let Some(mut record) = inner
            .jobs
            .get(id)
            .filter(|record| record.owner == owner)
            .cloned()
        else {
            return Err(AdapterError::new("Job not found"));
        };
        if record.status != JobStatus::Pending {
            return Ok(());
        }
        record.completed_at = Some(now);
        match outcome {
            Ok(result) => {
                record.status = JobStatus::Succeeded;
                record.error = None;
                let mut result = result;
                result.expires_at = Some(now.saturating_add(DAY_MS));
                inner.results.insert(id.to_owned(), result.clone());
                inner.cache.insert(record.cache_key.clone(), result);
            }
            Err(error) => {
                record.status = JobStatus::Failed;
                record.error = Some(error);
            }
        }
        inner.jobs.insert(id.to_owned(), record);
        Ok(())
    }

    fn result(&self, id: &str, owner: &str) -> Result<Option<StoredResult>, AdapterError> {
        let Some(record) = self.get(id, owner)? else {
            return Ok(None);
        };
        if record.status != JobStatus::Succeeded {
            return Ok(None);
        }
        Ok(self
            .inner
            .lock()
            .expect("job store lock")
            .results
            .get(id)
            .cloned())
    }

    fn cached(&self, key: &str) -> Result<Option<StoredResult>, AdapterError> {
        let mut inner = self.inner.lock().expect("job store lock");
        purge_expired(&mut inner, now_millis());
        Ok(inner.cache.get(key).cloned())
    }

    fn put_cached(&self, key: &str, mut result: StoredResult) -> Result<(), AdapterError> {
        if result.expires_at.is_none() {
            result.expires_at = Some(now_millis().saturating_add(DAY_MS));
        }
        self.inner
            .lock()
            .expect("job store lock")
            .cache
            .insert(key.to_owned(), result);
        Ok(())
    }
}

pub fn record_json(record: &JobRecord, origin: &str) -> Value {
    let mut value = json!({
        "id": record.id,
        "status": record.status.as_str(),
        "created_at": record.created_at,
    });
    if let Some(completed_at) = record.completed_at {
        value["completed_at"] = json!(completed_at);
    }
    if record.status == JobStatus::Succeeded {
        value["result_url"] = json!(format!("{origin}/v1/jobs/{}/result", record.id));
    }
    if let Some(error) = &record.error {
        value["error"] = json!({"httpStatus": error.status, "message": error.message});
    }
    value
}

pub(crate) fn owner_id(api_key: &str) -> String {
    hash_hex(format!("owner:{api_key}"))
}

pub(crate) fn request_identity(request: &AdapterRequest, owner: &str) -> (String, String) {
    let mut cache = Sha256::new();
    for bytes in [
        request.method.as_bytes(),
        request.path.as_bytes(),
        request.body.as_slice(),
        request
            .header("content-type")
            .unwrap_or_default()
            .as_bytes(),
    ] {
        cache.update((bytes.len() as u64).to_be_bytes());
        cache.update(bytes);
    }
    let cache_key = hex(cache.finalize().as_slice());
    let job_id = hash_hex(format!("{owner}:{cache_key}"));
    (job_id, cache_key)
}

pub(crate) fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn hash_hex(value: impl AsRef<[u8]>) -> String {
    hex(Sha256::digest(value.as_ref()).as_slice())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn purge_expired(inner: &mut Inner, now: u64) {
    let expired = inner
        .jobs
        .iter()
        .filter(|(_, record)| {
            record
                .completed_at
                .is_some_and(|completed| completed.saturating_add(DAY_MS) <= now)
        })
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    for id in expired {
        inner.jobs.remove(&id);
        inner.results.remove(&id);
    }
    inner
        .cache
        .retain(|_, result| result.expires_at.is_none_or(|expires_at| expires_at > now));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(owner: &str) -> JobRecord {
        JobRecord::new(
            "a".repeat(64),
            "dedup".to_owned(),
            "cache".to_owned(),
            owner.to_owned(),
        )
    }

    #[test]
    fn deduplicates_only_within_one_owner() {
        let store = InMemoryJobStore::new();
        let first = store.submit(record("one")).expect("first submission");
        let duplicate = store.submit(record("one")).expect("duplicate submission");
        let other = store.submit(record("two")).expect("other submission");
        assert!(first.created);
        assert!(!duplicate.created);
        assert_eq!(first.record.id, duplicate.record.id);
        assert!(other.created);
        assert_ne!(first.record.id, other.record.id);
    }

    #[test]
    fn completed_records_expire_after_one_day() {
        let store = InMemoryJobStore::new();
        let mut record = record("one");
        record.status = JobStatus::Succeeded;
        record.completed_at = Some(1);
        store.insert_job(record);
        assert!(store.get_at(&"a".repeat(64), "one", DAY_MS + 1).is_none());
    }
}
