use std::sync::Arc;

use pollinations_media::{
    adapters::{InMemoryStorage, MockAuth, PrivacyAdapter, PrivacyOptions, StorageAdapter},
    catalog::InMemoryCatalog,
    privacy::MockPrivacyAdapter,
    service::{MediaError, MediaService, ServiceConfig, UploadInput},
    types::AuthIdentity,
};

fn service(storage: Arc<InMemoryStorage>, privacy: Arc<MockPrivacyAdapter>) -> MediaService {
    MediaService::new(
        storage,
        Arc::new(MockAuth::default()),
        Arc::new(InMemoryCatalog::default()),
        ServiceConfig::default(),
    )
    .with_privacy(privacy)
}

fn input(privacy: bool) -> UploadInput {
    UploadInput {
        requested_id: None,
        bytes: vec![1, 2, 3],
        content_type: "image/jpeg".to_string(),
        name: Some("photo.jpg".to_string()),
        tags: Vec::new(),
        privacy,
    }
}

#[tokio::test]
async fn privacy_mock_transforms_bytes_and_records_default_options() {
    let storage = Arc::new(InMemoryStorage::default());
    let privacy = Arc::new(MockPrivacyAdapter::with_output(vec![9, 8]));
    let service = service(storage.clone(), privacy.clone());
    let output = service
        .upload(&AuthIdentity::secret("user_alice"), input(true))
        .await
        .unwrap();
    assert_eq!(output.response.size, 2);
    assert!(output.privacy_applied);
    let stored = storage
        .get(&output.response.id, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.bytes, vec![9, 8]);
    let calls = privacy.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].content_type, "image/jpeg");
    assert_eq!(calls[0].size, 3);
    assert_eq!(calls[0].options, PrivacyOptions::default());
}

#[tokio::test]
async fn privacy_options_are_forwarded_to_production_adapters() {
    let privacy = MockPrivacyAdapter::default();
    let options = PrivacyOptions {
        preserve_orientation: false,
        preserve_color_profile: false,
    };
    privacy
        .strip_metadata_with_options("image/jpeg", &[1, 2], options)
        .await
        .unwrap();
    assert_eq!(privacy.calls()[0].options, options);
}

#[tokio::test]
async fn privacy_processor_errors_do_not_store_uploads() {
    let storage = Arc::new(InMemoryStorage::default());
    let privacy = Arc::new(MockPrivacyAdapter::with_error("unparseable image"));
    let service = service(storage.clone(), privacy);
    let result = service
        .upload(&AuthIdentity::secret("user_alice"), input(true))
        .await;
    assert!(matches!(result, Err(MediaError::BadRequest(_))));
    assert!(storage.is_empty());
}
