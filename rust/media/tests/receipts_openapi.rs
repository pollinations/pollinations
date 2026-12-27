use std::{collections::BTreeMap, sync::Arc};

use chrono::{Duration, Utc};
use pollinations_media::{
    adapters::{
        InMemoryStorage, MockAuth, ObjectMetadata, PutCondition, StorageAdapter, StoredObject,
    },
    catalog::{CatalogAdapter, InMemoryCatalog},
    openapi::document,
    receipts::{InMemoryReceipts, LibraryReceipt, ReceiptRemoval, ReceiptSynchronizer},
    service::{iso_time, MediaService, ServiceConfig},
    types::{AuthIdentity, MediaSource},
};

#[test]
fn openapi_describes_upload_gallery_library_and_security_contracts() {
    let document = document("https://media.test");
    assert_eq!(document["servers"][0]["url"], "https://media.test");
    let upload = &document["paths"]["/upload"]["post"];
    assert!(upload["requestBody"]["content"]["multipart/form-data"].is_object());
    assert!(upload["requestBody"]["content"]["application/json"].is_object());
    assert_eq!(
        upload["responses"]["202"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/UploadResponse"
    );
    let gallery = &document["paths"]["/media"]["get"];
    let parameters = gallery["parameters"].as_array().unwrap();
    assert!(parameters
        .iter()
        .any(|parameter| { parameter["name"] == "tag" && parameter["required"] == true }));
    assert!(parameters.iter().any(|parameter| {
        parameter["name"] == "limit" && parameter["schema"]["maximum"] == 100
    }));
    let mine = &document["paths"]["/media/mine"]["get"];
    assert!(mine["parameters"]
        .as_array()
        .unwrap()
        .iter()
        .any(|parameter| { parameter["name"] == "limit" && parameter["schema"]["maximum"] == 25 }));
    assert!(document["components"]["schemas"]["JsonUploadRequest"].is_object());
    assert!(document["components"]["securitySchemes"]["bearerAuth"].is_object());
    assert!(!document.to_string().contains(":tag"));
}

fn generated_object(id: &str, stored_at: &str, now: chrono::DateTime<Utc>) -> StoredObject {
    let mut extra_headers = BTreeMap::new();
    extra_headers.insert("x-model-used".to_string(), "test-model".to_string());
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
            extra_headers,
        },
        bytes: vec![1, 2, 3],
    }
}

#[tokio::test]
async fn receipt_sync_handles_latest_delivery_removal_and_redelivery() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(InMemoryCatalog::default());
    let receipts = Arc::new(InMemoryReceipts::default());
    let id = "b".repeat(64);
    let now = Utc::now();
    let stored_at = iso_time(now);
    storage
        .put(generated_object(&id, &stored_at, now), PutCondition::Always)
        .await
        .unwrap();
    receipts.push(LibraryReceipt {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        received_at: now - Duration::hours(1),
        stored_at: stored_at.clone(),
    });
    receipts.push(LibraryReceipt {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        received_at: now,
        stored_at: stored_at.clone(),
    });
    let synchronizer =
        ReceiptSynchronizer::new(storage.clone(), catalog.clone(), Duration::days(30));

    let report = synchronizer
        .sync(receipts.as_ref(), "user_alice", None, now)
        .await
        .unwrap();
    assert_eq!(report.synced, 1);
    let item = catalog.get(&id).await.unwrap().unwrap();
    assert_eq!(item.source, MediaSource::Generated);
    assert_eq!(item.created_at, now);
    assert_eq!(item.model.as_deref(), Some("test-model"));

    receipts.push_removal(ReceiptRemoval {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        removed_at: now + Duration::seconds(1),
    });
    let report = synchronizer
        .sync(
            receipts.as_ref(),
            "user_alice",
            None,
            now + Duration::seconds(2),
        )
        .await
        .unwrap();
    assert_eq!(report.hidden, 1);
    assert!(catalog.get(&id).await.unwrap().is_none());
    assert!(storage.head(&id).await.unwrap().is_some());

    receipts.push(LibraryReceipt {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        received_at: now + Duration::seconds(3),
        stored_at,
    });
    let report = synchronizer
        .sync(
            receipts.as_ref(),
            "user_alice",
            None,
            now + Duration::seconds(3),
        )
        .await
        .unwrap();
    assert_eq!(report.synced, 1);
    assert!(catalog.get(&id).await.unwrap().is_some());
}

#[tokio::test]
async fn media_service_delegates_receipt_synchronization() {
    let storage = Arc::new(InMemoryStorage::default());
    let catalog = Arc::new(InMemoryCatalog::default());
    let receipts = Arc::new(InMemoryReceipts::default());
    let id = "c".repeat(64);
    let now = Utc::now();
    let stored_at = iso_time(now);
    storage
        .put(generated_object(&id, &stored_at, now), PutCondition::Always)
        .await
        .unwrap();
    receipts.push(LibraryReceipt {
        user_id: "user_alice".to_string(),
        app_id: None,
        id: id.clone(),
        received_at: now,
        stored_at,
    });
    let service = MediaService::new(
        storage,
        Arc::new(MockAuth::default()),
        catalog,
        ServiceConfig::default(),
    )
    .with_receipts(receipts);
    let report = service
        .sync_generated_receipts(&AuthIdentity::secret("user_alice"))
        .await
        .unwrap();
    assert_eq!(report.synced, 1);
}
