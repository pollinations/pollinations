use std::{collections::BTreeMap, sync::Arc};

use chrono::{Duration, Utc};
use pollinations_media::{
    adapters::{InMemoryStorage, ObjectMetadata, PutCondition, StorageAdapter, StoredObject},
    catalog::{CatalogAdapter, InMemoryCatalog},
    receipts::{InMemoryReceipts, LibraryReceipt, ReceiptRemoval, ReceiptSynchronizer},
    service::iso_time,
};

fn generated_object(id: &str, stored_at: &str, now: chrono::DateTime<Utc>) -> StoredObject {
    StoredObject {
        metadata: ObjectMetadata {
            id: id.to_string(),
            content_type: "image/png".to_string(),
            cache_control: "public, max-age=31536000, immutable".to_string(),
            size: 3,
            uploaded_at: now,
            stored_at: Some(stored_at.to_string()),
            original_name: None,
            owner_user_id: None,
            app_key_id: None,
            key_type: Some("generation".to_string()),
            key_id: None,
            uploaded_by: Some("pollinations-service".to_string()),
            extra_headers: BTreeMap::new(),
        },
        bytes: vec![1, 2, 3],
    }
}

fn receipt(
    user: &str,
    app: Option<&str>,
    id: &str,
    stored_at: &str,
    at: chrono::DateTime<Utc>,
) -> LibraryReceipt {
    LibraryReceipt {
        user_id: user.to_string(),
        app_id: app.map(str::to_string),
        id: id.to_string(),
        received_at: at,
        stored_at: stored_at.to_string(),
    }
}

#[tokio::test]
async fn identical_generated_ids_have_independent_recipient_rows() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(InMemoryCatalog::default());
    let receipts = Arc::new(InMemoryReceipts::default());
    let id = "d".repeat(64);
    let now = Utc::now();
    let stored_at = iso_time(now);
    storage
        .put(generated_object(&id, &stored_at, now), PutCondition::Always)
        .await
        .unwrap();
    for (user, app) in [
        ("user_alice", Some("pk_app_1")),
        ("user_alice", Some("pk_app_2")),
        ("user_bob", None),
    ] {
        receipts.push(receipt(user, app, &id, &stored_at, now));
    }
    let synchronizer =
        ReceiptSynchronizer::new(storage.clone(), catalog.clone(), Duration::days(30));

    assert_eq!(
        synchronizer
            .sync(receipts.as_ref(), "user_alice", None, now)
            .await
            .unwrap()
            .synced,
        2
    );
    assert_eq!(
        synchronizer
            .sync(receipts.as_ref(), "user_bob", None, now)
            .await
            .unwrap()
            .synced,
        1
    );
    assert!(catalog
        .get_for_recipient("user_alice", Some("pk_app_1"), &id)
        .await
        .unwrap()
        .is_some());
    assert!(catalog
        .get_for_recipient("user_alice", Some("pk_app_2"), &id)
        .await
        .unwrap()
        .is_some());
    assert!(catalog
        .get_for_recipient("user_bob", None, &id)
        .await
        .unwrap()
        .is_some());

    receipts.push_removal(ReceiptRemoval {
        user_id: "user_alice".to_string(),
        app_id: Some("pk_app_1".to_string()),
        id: id.clone(),
        removed_at: now + Duration::seconds(1),
    });
    synchronizer
        .sync(
            receipts.as_ref(),
            "user_alice",
            Some("pk_app_1"),
            now + Duration::seconds(2),
        )
        .await
        .unwrap();
    assert!(catalog
        .get_for_recipient("user_alice", Some("pk_app_1"), &id)
        .await
        .unwrap()
        .is_none());
    assert!(catalog
        .get_for_recipient("user_alice", Some("pk_app_2"), &id)
        .await
        .unwrap()
        .is_some());
    assert!(catalog
        .get_for_recipient("user_bob", None, &id)
        .await
        .unwrap()
        .is_some());

    receipts.push_removal(ReceiptRemoval {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        removed_at: now + Duration::seconds(3),
    });
    synchronizer
        .sync(
            receipts.as_ref(),
            "user_alice",
            None,
            now + Duration::seconds(4),
        )
        .await
        .unwrap();
    assert!(catalog
        .list_for_recipient("user_alice", None)
        .await
        .unwrap()
        .is_empty());
    assert!(catalog
        .get_for_recipient("user_bob", None, &id)
        .await
        .unwrap()
        .is_some());
}
