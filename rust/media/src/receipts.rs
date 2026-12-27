use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};

use crate::{
    adapters::{AdapterError, StorageAdapter},
    catalog::{CatalogAdapter, CatalogItem},
    types::MediaSource,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibraryReceipt {
    pub user_id: String,
    pub app_id: Option<String>,
    pub id: String,
    pub received_at: DateTime<Utc>,
    pub stored_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptRemoval {
    pub user_id: String,
    pub app_id: Option<String>,
    pub id: String,
    pub removed_at: DateTime<Utc>,
}

/// Enter/LibraryReceipts boundary. Implementations can call the existing
/// service binding; tests use `InMemoryReceipts` without network access.
#[async_trait]
pub trait ReceiptAdapter: Send + Sync {
    async fn list(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: Option<&str>,
    ) -> Result<Vec<LibraryReceipt>, AdapterError>;

    async fn removals(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        ids: &[String],
    ) -> Result<Vec<ReceiptRemoval>, AdapterError>;

    async fn remove(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<(), AdapterError>;
}

/// LibraryReceipts service binding boundary, without a Worker binding type.
pub use ReceiptAdapter as LibraryReceiptsAdapter;

#[derive(Clone, Default)]
pub struct InMemoryReceipts {
    receipts: Arc<Mutex<Vec<LibraryReceipt>>>,
    removals: Arc<Mutex<Vec<ReceiptRemoval>>>,
}

impl InMemoryReceipts {
    pub fn push(&self, receipt: LibraryReceipt) {
        self.receipts.lock().expect("receipts lock").push(receipt);
    }

    pub fn push_removal(&self, removal: ReceiptRemoval) {
        self.removals.lock().expect("receipts lock").push(removal);
    }

    pub fn len(&self) -> usize {
        self.receipts.lock().expect("receipts lock").len()
    }
}

fn scope_matches(
    user_id: &str,
    app_id: Option<&str>,
    row_user: &str,
    row_app: Option<&str>,
) -> bool {
    row_user == user_id && app_id.is_none_or(|app_id| row_app == Some(app_id))
}

pub use InMemoryReceipts as LoopbackLibraryReceipts;

#[async_trait]
impl ReceiptAdapter for InMemoryReceipts {
    async fn list(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: Option<&str>,
    ) -> Result<Vec<LibraryReceipt>, AdapterError> {
        let mut receipts = self
            .receipts
            .lock()
            .expect("receipts lock")
            .iter()
            .filter(|receipt| {
                scope_matches(user_id, app_id, &receipt.user_id, receipt.app_id.as_deref())
                    && id.is_none_or(|id| receipt.id == id)
            })
            .cloned()
            .collect::<Vec<_>>();
        receipts.sort_by(|a, b| b.received_at.cmp(&a.received_at));
        Ok(receipts)
    }

    async fn removals(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        ids: &[String],
    ) -> Result<Vec<ReceiptRemoval>, AdapterError> {
        Ok(self
            .removals
            .lock()
            .expect("receipts lock")
            .iter()
            .filter(|removal| {
                removal.user_id == user_id
                    && (app_id.is_none()
                        || removal.app_id.is_none()
                        || removal.app_id.as_deref() == app_id)
                    && ids.contains(&removal.id)
            })
            .cloned()
            .collect())
    }

    async fn remove(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<(), AdapterError> {
        self.removals
            .lock()
            .expect("receipts lock")
            .push(ReceiptRemoval {
                user_id: user_id.to_string(),
                app_id: app_id.map(str::to_string),
                id: id.to_string(),
                removed_at: Utc::now(),
            });
        Ok(())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncReport {
    pub synced: usize,
    pub hidden: usize,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct ReceiptKey {
    user_id: String,
    app_id: Option<String>,
    id: String,
}

impl ReceiptKey {
    fn new(receipt: &LibraryReceipt) -> Self {
        Self {
            user_id: receipt.user_id.clone(),
            app_id: receipt.app_id.clone(),
            id: receipt.id.clone(),
        }
    }
}

pub struct ReceiptSynchronizer {
    pub storage: Arc<dyn StorageAdapter>,
    pub catalog: Arc<dyn CatalogAdapter>,
    pub retention: Duration,
}

impl ReceiptSynchronizer {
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

    /// Synchronize the latest visible receipt for each recipient and generated
    /// ID. Older receipts cannot move an item backwards or resurrect a removal.
    pub async fn sync(
        &self,
        receipts: &dyn ReceiptAdapter,
        user_id: &str,
        app_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<SyncReport, AdapterError> {
        let records = receipts.list(user_id, app_id, None).await?;
        let ids = records
            .iter()
            .map(|record| record.id.clone())
            .collect::<Vec<_>>();
        let removals = receipts.removals(user_id, app_id, &ids).await?;
        let mut removed_at = HashMap::<ReceiptKey, DateTime<Utc>>::new();
        let mut global_removed_at = HashMap::<(String, String), DateTime<Utc>>::new();
        for removal in removals {
            let key = ReceiptKey {
                user_id: removal.user_id.clone(),
                app_id: removal.app_id.clone(),
                id: removal.id.clone(),
            };
            removed_at
                .entry(key)
                .and_modify(|current| *current = (*current).max(removal.removed_at))
                .or_insert(removal.removed_at);
            if removal.app_id.is_none() {
                global_removed_at
                    .entry((removal.user_id.clone(), removal.id.clone()))
                    .and_modify(|current| *current = (*current).max(removal.removed_at))
                    .or_insert(removal.removed_at);
            }
        }
        let mut latest = HashMap::<ReceiptKey, LibraryReceipt>::new();
        for record in records {
            let key = ReceiptKey::new(&record);
            latest
                .entry(key)
                .and_modify(|current| {
                    if record.received_at > current.received_at {
                        *current = record.clone();
                    }
                })
                .or_insert(record);
        }

        let mut report = SyncReport::default();
        for (key, receipt) in latest {
            let recipient_user = key.user_id.clone();
            let recipient_app = key.app_id.clone();
            let existing = self
                .catalog
                .get_for_recipient(&recipient_user, recipient_app.as_deref(), &receipt.id)
                .await?;
            if self
                .catalog
                .get(&receipt.id)
                .await?
                .is_some_and(|item| item.source == MediaSource::Uploaded)
            {
                continue;
            }
            let specific_removal = removed_at.get(&key).copied();
            let global_removal = global_removed_at
                .get(&(recipient_user.clone(), receipt.id.clone()))
                .copied();
            let global_active =
                global_removal.is_some_and(|removed| removed >= receipt.received_at);
            let specific_active =
                specific_removal.is_some_and(|removed| removed >= receipt.received_at);
            if global_active || specific_active {
                if global_active {
                    self.catalog
                        .delete_for_recipient(&recipient_user, None, &receipt.id)
                        .await?;
                } else {
                    self.catalog
                        .delete_for_recipient(
                            &recipient_user,
                            recipient_app.as_deref(),
                            &receipt.id,
                        )
                        .await?;
                }
                report.hidden += 1;
                continue;
            }
            if existing.as_ref().is_some_and(|item| {
                item.owner_user_id != recipient_user
                    || (recipient_app.is_some()
                        && item.app_key_id.as_deref() != recipient_app.as_deref())
            }) {
                continue;
            }
            let Some(metadata) = self.storage.head(&receipt.id).await? else {
                continue;
            };
            if metadata.key_type.as_deref() != Some("generation")
                || metadata.stored_at.as_deref() != Some(receipt.stored_at.as_str())
                || now.signed_duration_since(metadata.uploaded_at) >= self.retention
            {
                continue;
            }
            let storage_expiry = metadata.uploaded_at + self.retention;
            let receipt_expiry = (receipt.received_at + self.retention).min(storage_expiry);
            let mut item = existing.unwrap_or_else(|| {
                CatalogItem::new(
                    receipt.id.clone(),
                    recipient_user.clone(),
                    metadata.content_type.clone(),
                    receipt.received_at,
                )
            });
            item.source = MediaSource::Generated;
            item.owner_user_id = recipient_user;
            item.app_key_id = recipient_app;
            item.content_type = metadata.content_type.clone();
            item.name = None;
            item.size = Some(metadata.size);
            item.stored_at = Some(receipt.stored_at.clone());
            item.created_at = item.created_at.max(receipt.received_at);
            item.tags.clear();
            item.model = metadata
                .extra_headers
                .get("x-model-used")
                .cloned()
                .or(item.model);
            item.expires_at = Some(
                item.expires_at
                    .unwrap_or(receipt_expiry)
                    .max(receipt_expiry),
            );
            self.catalog.upsert_for_recipient(item).await?;
            report.synced += 1;
        }
        Ok(report)
    }
}
