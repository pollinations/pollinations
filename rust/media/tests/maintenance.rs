use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use async_trait::async_trait;
use chrono::{Duration, Utc};
use pollinations_media::{
    adapters::{
        AdapterError, InMemoryStorage, MockAuth, ObjectMetadata, PutCondition, StorageAdapter,
        StoredObject,
    },
    catalog::{CatalogAdapter, CatalogItem, InMemoryCatalog},
    maintenance::{
        defer_upload_record, InMemoryDeletedUploads, MaintenanceService, PENDING_CATALOG_PREFIX,
    },
    service::{iso_time, MediaService, ServiceConfig, UploadInput},
    types::AuthIdentity,
};

fn item(id: &str, stored_at: Option<String>, tags: &[&str]) -> CatalogItem {
    let mut item = CatalogItem::new(id, "user_alice", "image/png", Utc::now());
    item.stored_at = stored_at;
    item.tags = tags.iter().map(|tag| tag.to_string()).collect();
    item
}

fn object(item: &CatalogItem, bytes: &[u8], original_name: Option<&str>) -> StoredObject {
    StoredObject {
        metadata: ObjectMetadata {
            id: item.id.clone(),
            content_type: item.content_type.clone(),
            cache_control: "private, max-age=86400".to_string(),
            size: bytes.len() as u64,
            uploaded_at: Utc::now(),
            stored_at: item.stored_at.clone(),
            original_name: original_name.map(str::to_string),
            owner_user_id: Some(item.owner_user_id.clone()),
            app_key_id: item.app_key_id.clone(),
            key_type: Some("secret".to_string()),
            key_id: None,
            uploaded_by: Some("test".to_string()),
            extra_headers: BTreeMap::new(),
        },
        bytes: bytes.to_vec(),
    }
}

#[tokio::test]
async fn pending_marker_waits_for_bytes_then_repairs_and_cleans_up() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(InMemoryCatalog::default());
    let maintenance = MaintenanceService::new(storage.clone(), catalog.clone(), Duration::days(30));
    let now = Utc::now();
    let item = item("repair", Some(iso_time(now)), &[]);
    let marker = defer_upload_record(storage.as_ref(), &item, true)
        .await
        .unwrap();

    let report = maintenance.retry_upload_records(now).await.unwrap();
    assert_eq!(report.waiting, 1);
    assert!(storage.head(&marker).await.unwrap().is_some());

    storage
        .put(object(&item, b"bytes", None), PutCondition::Always)
        .await
        .unwrap();
    let report = maintenance.retry_upload_records(now).await.unwrap();
    assert_eq!(report.repaired, 1);
    assert_eq!(catalog.get(&item.id).await.unwrap().unwrap().id, item.id);
    assert!(storage.head(&marker).await.unwrap().is_none());
}

struct FlakyCatalog {
    inner: InMemoryCatalog,
    fail_upsert: AtomicBool,
}

#[async_trait]
impl CatalogAdapter for FlakyCatalog {
    async fn upsert(&self, item: CatalogItem) -> Result<(), AdapterError> {
        if self.fail_upsert.load(Ordering::SeqCst) {
            Err(AdapterError("catalog unavailable".into()))
        } else {
            self.inner.upsert(item).await
        }
    }

    async fn get(&self, id: &str) -> Result<Option<CatalogItem>, AdapterError> {
        self.inner.get(id).await
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        self.inner.delete(id).await
    }

    async fn list(&self) -> Result<Vec<CatalogItem>, AdapterError> {
        self.inner.list().await
    }
}

#[tokio::test]
async fn deferred_upload_is_repaired_by_cron_without_losing_the_blob() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(FlakyCatalog {
        inner: InMemoryCatalog::default(),
        fail_upsert: AtomicBool::new(true),
    });
    let service = MediaService::new(
        storage.clone(),
        Arc::new(MockAuth::default()),
        catalog.clone(),
        ServiceConfig::default(),
    );
    let output = service
        .upload(
            &AuthIdentity::secret("user_alice"),
            UploadInput {
                requested_id: None,
                bytes: vec![1, 2, 3],
                content_type: "image/png".to_string(),
                name: None,
                tags: vec!["gallery".to_string()],
                privacy: false,
            },
        )
        .await
        .unwrap();
    assert!(output.publication_pending);
    let id = output.response.id;
    assert!(storage.head(&id).await.unwrap().is_some());
    assert_eq!(
        storage
            .list(PENDING_CATALOG_PREFIX, 100)
            .await
            .unwrap()
            .len(),
        1
    );

    catalog.fail_upsert.store(false, Ordering::SeqCst);
    let maintenance = MaintenanceService::new(storage.clone(), catalog.clone(), Duration::days(30));
    let report = maintenance.retry_upload_records(Utc::now()).await.unwrap();
    assert_eq!(report.repaired, 1);
    assert!(catalog.get(&id).await.unwrap().is_some());
    assert!(storage
        .list(PENDING_CATALOG_PREFIX, 100)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn pruning_purge_and_backfill_preserve_live_and_reused_items() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(InMemoryCatalog::default());
    let maintenance = MaintenanceService::new(storage.clone(), catalog.clone(), Duration::days(30));
    let missing = item("missing", None, &[]);
    let mut tagged = item("tagged", None, &["gallery"]);
    tagged.name = Some("tagged".to_string());
    let named = item("named", None, &[]);
    let mut reused = item("reused", None, &[]);
    reused.name = Some("reused".to_string());
    for entry in [&missing, &tagged, &named, &reused] {
        catalog.upsert(entry.clone()).await.unwrap();
    }
    let named_object = object(&named, b"named", Some("photo.png"));
    storage
        .put(named_object, PutCondition::Always)
        .await
        .unwrap();
    for id in ["gone", "reused"] {
        let entry = item(id, None, &[]);
        storage
            .put(object(&entry, b"bytes", None), PutCondition::Always)
            .await
            .unwrap();
    }

    let now = Utc::now();
    assert_eq!(maintenance.prune_expired_uploads(now).await.unwrap(), 1);
    assert!(catalog.get(&missing.id).await.unwrap().is_none());
    assert!(catalog.get(&tagged.id).await.unwrap().is_some());
    let named_after = catalog.get(&named.id).await.unwrap().unwrap();
    assert!(named_after.expires_at.is_some_and(|check| check > now));
    assert!(catalog
        .get(&tagged.id)
        .await
        .unwrap()
        .unwrap()
        .expires_at
        .is_none());
    assert_eq!(maintenance.backfill_upload_names().await.unwrap(), 1);
    assert_eq!(
        catalog
            .get(&named.id)
            .await
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some("photo.png")
    );

    let deleted = InMemoryDeletedUploads::default();
    deleted.push("gone");
    deleted.push("reused");
    assert_eq!(
        maintenance.purge_deleted_uploads(&deleted).await.unwrap(),
        1
    );
    assert!(storage.head("gone").await.unwrap().is_none());
    assert!(storage.head("reused").await.unwrap().is_some());
    assert_eq!(deleted.len(), 0);
}
