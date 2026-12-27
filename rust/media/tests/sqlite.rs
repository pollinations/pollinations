use std::{collections::BTreeMap, sync::Arc};

use chrono::{Duration, TimeZone, Utc};
use pollinations_media::{
    adapters::{ByteRange, ObjectMetadata, PutCondition, PutResult, StorageAdapter, StoredObject},
    catalog::{CatalogAdapter, CatalogItem, InMemoryCatalog},
    maintenance::{defer_upload_record, MaintenanceService},
    service::iso_time,
    sqlite::{SqliteCatalog, SqliteStorage},
    types::MediaSource,
};

fn start() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap()
}

fn item(
    id: &str,
    user_id: &str,
    app_id: Option<&str>,
    source: MediaSource,
    created_at: chrono::DateTime<Utc>,
) -> CatalogItem {
    let mut item = CatalogItem::new(id, user_id, "image/png", created_at);
    item.app_key_id = app_id.map(str::to_string);
    item.source = source;
    item.tags = vec!["gallery".to_string()];
    item
}

fn metadata(id: &str, uploaded_at: chrono::DateTime<Utc>) -> ObjectMetadata {
    ObjectMetadata {
        id: id.to_string(),
        content_type: "application/octet-stream".to_string(),
        cache_control: "no-store".to_string(),
        size: 0,
        uploaded_at,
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

fn object(id: &str, bytes: &[u8], uploaded_at: chrono::DateTime<Utc>) -> StoredObject {
    StoredObject {
        metadata: metadata(id, uploaded_at),
        bytes: bytes.to_vec(),
    }
}

#[tokio::test]
async fn sqlite_catalog_roundtrips_recipient_scopes() {
    let catalog = SqliteCatalog::connect_local().await.unwrap();
    catalog.initialize_local_schema().await.unwrap();
    let now = start();
    let uploaded = item("upload", "alice", None, MediaSource::Uploaded, now);
    catalog.upsert(uploaded.clone()).await.unwrap();
    assert_eq!(catalog.get("upload").await.unwrap(), Some(uploaded));

    for (user, app) in [
        ("alice", Some("app-a")),
        ("alice", Some("app-b")),
        ("bob", None),
    ] {
        catalog
            .upsert_for_recipient(item("shared", user, app, MediaSource::Generated, now))
            .await
            .unwrap();
    }
    assert!(catalog
        .get_for_recipient("alice", Some("app-a"), "shared")
        .await
        .unwrap()
        .is_some());
    assert!(catalog
        .get_for_recipient("alice", Some("app-b"), "shared")
        .await
        .unwrap()
        .is_some());
    assert!(catalog
        .get_for_recipient("bob", None, "shared")
        .await
        .unwrap()
        .is_some());
    assert_eq!(
        catalog
            .list_for_recipient("alice", None)
            .await
            .unwrap()
            .len(),
        3
    );

    catalog
        .delete_for_recipient("alice", Some("app-a"), "shared")
        .await
        .unwrap();
    assert!(catalog
        .get_for_recipient("alice", Some("app-a"), "shared")
        .await
        .unwrap()
        .is_none());
    assert!(catalog
        .get_for_recipient("alice", Some("app-b"), "shared")
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn sqlite_storage_preserves_r2_ranges_conditions_ttl_and_stages() {
    let storage = SqliteStorage::connect_local().await.unwrap();
    storage.initialize_local_schema().await.unwrap();
    let now = start();
    assert_eq!(
        storage
            .put(object("alpha", b"abcdef", now), PutCondition::IfAbsent)
            .await
            .unwrap(),
        PutResult::Stored
    );
    assert_eq!(storage.head("alpha").await.unwrap().unwrap().size, 6);
    let ranged = storage
        .get(
            "alpha",
            Some(ByteRange {
                offset: 1,
                length: 3,
            }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ranged.bytes, b"bcd");
    assert_eq!(ranged.metadata.size, 6);
    assert!(storage
        .get(
            "alpha",
            Some(ByteRange {
                offset: 5,
                length: 2,
            }),
        )
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        storage
            .put(object("alpha", b"replacement", now), PutCondition::IfAbsent)
            .await
            .unwrap(),
        PutResult::Conflict
    );

    let refreshed = now + Duration::days(1);
    assert!(storage.refresh_ttl("alpha", now, refreshed).await.unwrap());
    assert!(!storage.refresh_ttl("alpha", now, refreshed).await.unwrap());
    assert_eq!(storage.list("", 10).await.unwrap().len(), 1);

    let temporary = "pending/upload";
    storage.create_stage(temporary).await.unwrap();
    storage.write_stage(temporary, &[1, 2]).await.unwrap();
    storage.write_stage(temporary, &[3, 4, 5]).await.unwrap();
    storage.finish_stage(temporary).await.unwrap();
    let staged = storage.get(temporary, None).await.unwrap().unwrap();
    assert_eq!(staged.bytes, vec![1, 2, 3, 4, 5]);
    assert_eq!(storage.head(temporary).await.unwrap().unwrap().size, 5);
    let mut final_metadata = metadata("final", now);
    final_metadata.size = 999;
    assert_eq!(
        storage
            .commit_stage(
                temporary,
                StoredObject {
                    metadata: final_metadata,
                    bytes: vec![99],
                },
                PutCondition::IfAbsent,
            )
            .await
            .unwrap(),
        PutResult::Stored
    );
    let stored = storage.get("final", None).await.unwrap().unwrap();
    assert_eq!(stored.bytes, vec![1, 2, 3, 4, 5]);
    assert_eq!(stored.metadata.size, 5);
    assert!(storage.head(temporary).await.unwrap().is_none());
    storage.abort_stage(temporary).await.unwrap();
}

#[tokio::test]
async fn sqlite_adapters_support_cron_repair() {
    let storage = Arc::new(SqliteStorage::connect_local().await.unwrap());
    let catalog = Arc::new(SqliteCatalog::connect_local().await.unwrap());
    storage.initialize_local_schema().await.unwrap();
    catalog.initialize_local_schema().await.unwrap();
    let now = start();
    let mut entry = CatalogItem::new("repair", "alice", "image/png", now);
    entry.stored_at = Some(iso_time(now));
    let marker = defer_upload_record(storage.as_ref(), &entry, true)
        .await
        .unwrap();
    let maintenance = MaintenanceService::new(storage.clone(), catalog.clone(), Duration::days(30));
    assert_eq!(
        maintenance.retry_upload_records(now).await.unwrap().waiting,
        1
    );

    let mut stored = object(&entry.id, b"bytes", now);
    stored.metadata.stored_at = entry.stored_at.clone();
    storage.put(stored, PutCondition::Always).await.unwrap();
    assert_eq!(
        maintenance
            .retry_upload_records(now)
            .await
            .unwrap()
            .repaired,
        1
    );
    assert!(catalog.get(&entry.id).await.unwrap().is_some());
    assert!(storage.head(&marker).await.unwrap().is_none());
}

async fn assert_uploaded_recipient_lookup(catalog: &dyn CatalogAdapter) {
    let now = start();
    let owner = item("owner-upload", "alice", None, MediaSource::Uploaded, now);
    catalog.upsert(owner.clone()).await.unwrap();
    assert_eq!(
        catalog
            .get_for_recipient("alice", None, "owner-upload")
            .await
            .unwrap(),
        Some(owner)
    );

    let app = item(
        "app-upload",
        "alice",
        Some("app-a"),
        MediaSource::Uploaded,
        now,
    );
    catalog.upsert(app.clone()).await.unwrap();
    assert!(catalog
        .get_for_recipient("alice", None, "app-upload")
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        catalog
            .get_for_recipient("alice", Some("app-a"), "app-upload")
            .await
            .unwrap(),
        Some(app)
    );
    assert!(catalog
        .get_for_recipient("alice", Some("app-b"), "app-upload")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn local_catalogs_share_exact_recipient_lookup_scope() {
    let memory = InMemoryCatalog::default();
    assert_uploaded_recipient_lookup(&memory).await;
    let sqlite = SqliteCatalog::connect_local().await.unwrap();
    sqlite.initialize_local_schema().await.unwrap();
    assert_uploaded_recipient_lookup(&sqlite).await;
}
