use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    adapters::{AdapterError, ObjectMetadata, PutCondition, StorageAdapter, StoredObject},
    catalog::{CatalogAdapter, CatalogItem},
    service::{iso_time, parse_iso_datetime},
    types::MediaSource,
};

pub const PENDING_CATALOG_PREFIX: &str = "_pending_catalog/";
const WAIT_FOR_STORE: Duration = Duration::hours(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpload {
    pub item: CatalogItem,
    pub before_store: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MaintenanceReport {
    pub repaired: usize,
    pub waiting: usize,
    pub failed: usize,
    pub discarded: usize,
    pub pruned: usize,
    pub purged: usize,
    pub backfilled: usize,
}

/// Write a repair marker before the bytes so cron can finish an interrupted
/// catalog write. Markers live outside the public ID namespace.
pub async fn defer_upload_record(
    storage: &dyn StorageAdapter,
    item: &CatalogItem,
    before_store: bool,
) -> Result<String, AdapterError> {
    let key = format!(
        "{PENDING_CATALOG_PREFIX}{}/{}",
        item.stored_at
            .clone()
            .unwrap_or_else(|| iso_time(Utc::now())),
        Uuid::new_v4()
    );
    let bytes = serde_json::to_vec(&PendingUpload {
        item: item.clone(),
        before_store,
    })
    .map_err(|error| AdapterError(error.to_string()))?;
    storage
        .put(
            StoredObject {
                metadata: marker_metadata(&key, bytes.len() as u64),
                bytes,
            },
            PutCondition::Always,
        )
        .await?;
    Ok(key)
}

pub async fn drop_upload_marker(storage: &dyn StorageAdapter, key: &str) {
    let _ = storage.delete(key).await;
}

/// Record an upload, leaving a marker when the catalog write fails.
pub async fn record_upload(
    storage: &dyn StorageAdapter,
    catalog: &dyn CatalogAdapter,
    item: &CatalogItem,
) -> bool {
    match catalog.upsert(item.clone()).await {
        Ok(()) => true,
        Err(_) => {
            let _ = defer_upload_record(storage, item, false).await;
            false
        }
    }
}

#[async_trait]
pub trait DeletedUploadAdapter: Send + Sync {
    async fn pending(&self, limit: usize) -> Result<Vec<String>, AdapterError>;
    async fn acknowledge(&self, ids: &[String]) -> Result<(), AdapterError>;
}

/// Local deleted-account queue used by maintenance tests and native runners.
#[derive(Clone, Default)]
pub struct InMemoryDeletedUploads {
    ids: Arc<Mutex<Vec<String>>>,
}

impl InMemoryDeletedUploads {
    pub fn push(&self, id: impl Into<String>) {
        self.ids
            .lock()
            .expect("deleted uploads lock")
            .push(id.into());
    }

    pub fn len(&self) -> usize {
        self.ids.lock().expect("deleted uploads lock").len()
    }
}

#[async_trait]
impl DeletedUploadAdapter for InMemoryDeletedUploads {
    async fn pending(&self, limit: usize) -> Result<Vec<String>, AdapterError> {
        Ok(self
            .ids
            .lock()
            .expect("deleted uploads lock")
            .iter()
            .take(limit)
            .cloned()
            .collect())
    }

    async fn acknowledge(&self, ids: &[String]) -> Result<(), AdapterError> {
        self.ids
            .lock()
            .expect("deleted uploads lock")
            .retain(|id| !ids.contains(id));
        Ok(())
    }
}

pub struct MaintenanceService {
    pub storage: Arc<dyn StorageAdapter>,
    pub catalog: Arc<dyn CatalogAdapter>,
    pub retention: Duration,
}

impl MaintenanceService {
    pub fn new(
        storage: Arc<dyn StorageAdapter>,
        catalog: Arc<dyn CatalogAdapter>,
        retention: Duration,
    ) -> Self {
        Self {
            storage,
            catalog,
            retention,
        }
    }

    /// Run one bounded local maintenance pass. Individual bad markers are
    /// reported and left for a later pass rather than aborting the other rows.
    pub async fn run(
        &self,
        deleted: Option<&dyn DeletedUploadAdapter>,
        now: DateTime<Utc>,
    ) -> Result<MaintenanceReport, AdapterError> {
        let mut report = self.retry_upload_records(now).await?;
        report.pruned = self.prune_expired_uploads(now).await?;
        if let Some(deleted) = deleted {
            report.purged = self.purge_deleted_uploads(deleted).await?;
        }
        report.backfilled = self.backfill_upload_names().await?;
        Ok(report)
    }

    pub async fn retry_upload_records(
        &self,
        now: DateTime<Utc>,
    ) -> Result<MaintenanceReport, AdapterError> {
        let mut report = MaintenanceReport::default();
        let markers = self.storage.list(PENDING_CATALOG_PREFIX, 100).await?;
        for marker in markers {
            let key = marker.id;
            let Some(marker_object) = self.storage.get(&key, None).await? else {
                continue;
            };
            let pending: PendingUpload = match serde_json::from_slice(&marker_object.bytes) {
                Ok(pending) => pending,
                Err(_) => {
                    report.failed += 1;
                    continue;
                }
            };
            let item = pending.item;
            let object = self.storage.head(&item.id).await?;
            let stored_at = item.stored_at.as_deref().and_then(parse_iso_datetime);
            if pending.before_store
                && object.is_none()
                && stored_at
                    .is_some_and(|stored| now.signed_duration_since(stored) < WAIT_FOR_STORE)
            {
                report.waiting += 1;
                continue;
            }

            match object {
                Some(object) if object.stored_at == item.stored_at => {
                    let current = self.catalog.get(&item.id).await?;
                    if current
                        .as_ref()
                        .is_some_and(|current| current.stored_at != item.stored_at)
                    {
                        // Never overwrite a newer catalog version while
                        // repairing an older marker.
                        report.failed += 1;
                        continue;
                    }
                    match self.catalog.upsert(item.clone()).await {
                        Ok(()) => report.repaired += 1,
                        Err(_) => {
                            report.failed += 1;
                            continue;
                        }
                    }
                }
                Some(_) => report.discarded += 1,
                None => {
                    // A missing blob is pruning's decision, not a reason for
                    // marker retry to erase an otherwise valid catalog row.
                    report.discarded += 1;
                }
            }
            if self.storage.delete(&key).await.is_err() {
                report.failed += 1;
            }
        }
        Ok(report)
    }

    /// Missing blobs lose their untagged catalog rows. Tagged rows remain as
    /// gallery reservations even when their public URL has expired.
    pub async fn prune_expired_uploads(&self, now: DateTime<Utc>) -> Result<usize, AdapterError> {
        let mut pruned = 0;
        for mut item in self.catalog.list().await? {
            if item.source != MediaSource::Uploaded
                || !item.tags.is_empty()
                || item.expires_at.is_some_and(|check| check > now)
            {
                continue;
            }
            match self.storage.head(&item.id).await? {
                None => {
                    self.catalog.delete(&item.id).await?;
                    pruned += 1;
                }
                Some(object) => {
                    // Lifecycle deletion controls the blob. Keep the catalog
                    // row for at least another day and recheck its latest write.
                    item.expires_at =
                        Some((object.uploaded_at + self.retention).max(now + Duration::days(1)));
                    self.catalog.upsert(item).await?;
                }
            }
        }
        Ok(pruned)
    }

    /// Delete only IDs whose catalog row is still absent. A custom ID reused
    /// by another account is therefore left untouched.
    pub async fn purge_deleted_uploads(
        &self,
        deleted: &dyn DeletedUploadAdapter,
    ) -> Result<usize, AdapterError> {
        let ids = deleted.pending(100).await?;
        let mut purged = 0;
        for id in &ids {
            if self.catalog.get(id).await?.is_none() {
                self.storage.delete(id).await?;
                purged += 1;
            }
        }
        deleted.acknowledge(&ids).await?;
        Ok(purged)
    }

    /// Backfill names only from the matching stored version. Missing or
    /// replaced objects produce an empty name rather than borrowing another
    /// upload's metadata.
    pub async fn backfill_upload_names(&self) -> Result<usize, AdapterError> {
        let mut backfilled = 0;
        for mut item in self.catalog.list().await? {
            if item.source != MediaSource::Uploaded || item.name.is_some() {
                continue;
            }
            let object = self.storage.head(&item.id).await?;
            let matches = object.as_ref().is_some_and(|object| {
                item.stored_at.is_none() || object.stored_at == item.stored_at
            });
            item.name = Some(if matches {
                object
                    .and_then(|object| object.original_name)
                    .unwrap_or_default()
            } else {
                String::new()
            });
            self.catalog.upsert(item).await?;
            backfilled += 1;
        }
        Ok(backfilled)
    }
}

fn marker_metadata(id: &str, size: u64) -> ObjectMetadata {
    ObjectMetadata {
        id: id.to_string(),
        content_type: "application/json".to_string(),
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
        extra_headers: Default::default(),
    }
}
