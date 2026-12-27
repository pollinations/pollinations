use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

use axum::{
    body::Body,
    http::{header, Method, Request, StatusCode},
    response::Response,
    Router,
};
use chrono::{DateTime, Duration, TimeZone, Utc};
use http_body_util::BodyExt;
use pollinations_media::{
    adapters::{
        ByteRange, MockAuth, ObjectMetadata, PutCondition, PutResult, StorageAdapter, StoredObject,
    },
    app,
    catalog::InMemoryCatalog,
    filesystem::FilesystemStorage,
    service::{MediaService, ServiceConfig},
    types::{AuthIdentity, UploadResponse},
};
use tower::ServiceExt;
use uuid::Uuid;

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("pollinations-media-filesystem-{}", Uuid::new_v4())))
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn metadata(id: &str, uploaded_at: DateTime<Utc>) -> ObjectMetadata {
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

fn object(id: &str, bytes: &[u8], uploaded_at: DateTime<Utc>) -> StoredObject {
    StoredObject {
        metadata: metadata(id, uploaded_at),
        bytes: bytes.to_vec(),
    }
}

fn start() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap()
}

async fn send(router: &Router, request: Request<Body>) -> Response {
    router.clone().oneshot(request).await.unwrap()
}

async fn body_bytes(response: Response) -> Vec<u8> {
    response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec()
}

#[tokio::test]
async fn filesystem_objects_preserve_ranges_conditions_and_ttl_versions() {
    let directory = TestDir::new();
    let storage = FilesystemStorage::new(directory.0.clone()).unwrap();
    let now = start();
    assert_eq!(
        storage
            .put(object("alpha", b"abcdef", now), PutCondition::IfAbsent)
            .await
            .unwrap(),
        PutResult::Stored
    );

    let head = storage.head("alpha").await.unwrap().unwrap();
    assert_eq!(head.size, 6);
    assert_eq!(head.uploaded_at, now);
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
    assert_eq!(
        storage.get("alpha", None).await.unwrap().unwrap().bytes,
        b"abcdef"
    );

    let refreshed = now + Duration::days(1);
    assert!(storage.refresh_ttl("alpha", now, refreshed).await.unwrap());
    assert!(!storage
        .refresh_ttl("alpha", now, refreshed + Duration::days(1))
        .await
        .unwrap());
    assert_eq!(
        storage.head("alpha").await.unwrap().unwrap().uploaded_at,
        refreshed
    );

    assert_eq!(
        storage
            .put(object("alpha", b"new", refreshed), PutCondition::Always)
            .await
            .unwrap(),
        PutResult::Stored
    );
    assert_eq!(
        storage.get("alpha", None).await.unwrap().unwrap().bytes,
        b"new"
    );
}

#[tokio::test]
async fn filesystem_list_and_delete_support_namespaced_marker_keys() {
    let directory = TestDir::new();
    let storage = FilesystemStorage::new(directory.0.clone()).unwrap();
    let now = start();
    for id in ["_pending_catalog/z", "_pending_catalog/a", "public/item"] {
        storage
            .put(object(id, id.as_bytes(), now), PutCondition::Always)
            .await
            .unwrap();
    }

    let markers = storage.list("_pending_catalog/", 10).await.unwrap();
    assert_eq!(
        markers
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec!["_pending_catalog/a", "_pending_catalog/z"]
    );
    assert_eq!(storage.list("", 1).await.unwrap().len(), 1);
    assert!(!directory.0.join("_pending_catalog").exists());

    storage.delete("_pending_catalog/a").await.unwrap();
    assert!(storage.head("_pending_catalog/a").await.unwrap().is_none());
    assert_eq!(
        storage.list("_pending_catalog/", 10).await.unwrap().len(),
        1
    );
}

#[tokio::test]
async fn filesystem_stages_commit_chunks_and_abort_only_removes_the_stage() {
    let directory = TestDir::new();
    let storage = FilesystemStorage::new(directory.0.clone()).unwrap();
    let now = start();
    let temporary = "pending/upload/one";
    storage.create_stage(temporary).await.unwrap();
    storage.write_stage(temporary, &[1, 2]).await.unwrap();
    storage.write_stage(temporary, &[3, 4, 5]).await.unwrap();
    storage.finish_stage(temporary).await.unwrap();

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

    let aborted = "pending/upload/aborted";
    storage.create_stage(aborted).await.unwrap();
    storage.write_stage(aborted, &[9]).await.unwrap();
    storage.abort_stage(aborted).await.unwrap();
    assert!(storage.finish_stage(aborted).await.is_err());
    assert_eq!(
        storage.get("final", None).await.unwrap().unwrap().bytes,
        vec![1, 2, 3, 4, 5]
    );
}

#[tokio::test]
async fn filesystem_storage_runs_through_the_local_http_service() {
    let directory = TestDir::new();
    let storage = Arc::new(FilesystemStorage::new(directory.0.clone()).unwrap());
    let auth = Arc::new(MockAuth::default());
    auth.insert("sk_alice", AuthIdentity::secret("user_alice"));
    let router = app(MediaService::new(
        storage.clone(),
        auth,
        Arc::new(InMemoryCatalog::default()),
        ServiceConfig::default(),
    ));

    let mut multipart = Vec::new();
    multipart.extend_from_slice(b"--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"pixel.png\"\r\nContent-Type: image/png\r\n\r\n");
    multipart.extend_from_slice(&[1, 2, 3]);
    multipart.extend_from_slice(b"\r\n--boundary--\r\n");
    let response = send(
        &router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(
                header::CONTENT_TYPE,
                "multipart/form-data; boundary=boundary",
            )
            .body(Body::from(multipart))
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: UploadResponse =
        serde_json::from_slice(&body_bytes(response).await).expect("upload response");
    assert_eq!(upload.content_type, "image/png");
    assert_eq!(upload.size, 3);

    let response = send(
        &router,
        Request::builder()
            .uri(format!("/{}", upload.id))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_bytes(response).await, vec![1, 2, 3]);
    assert!(storage
        .list("_pending_catalog/", 10)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        std::fs::read_dir(directory.0.join("stages"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(
        std::fs::read_dir(directory.0.join("tmp")).unwrap().count(),
        0
    );
}

#[tokio::test]
async fn filesystem_stage_is_readable_before_commit() {
    let directory = TestDir::new();
    let storage = FilesystemStorage::new(directory.0.clone()).unwrap();
    let temporary = "pending/upload/privacy";
    storage.create_stage(temporary).await.unwrap();
    storage.write_stage(temporary, &[1, 2]).await.unwrap();
    storage.write_stage(temporary, &[3]).await.unwrap();
    storage.finish_stage(temporary).await.unwrap();

    let staged = storage.get(temporary, None).await.unwrap().unwrap();
    assert_eq!(staged.bytes, vec![1, 2, 3]);
    assert_eq!(storage.head(temporary).await.unwrap().unwrap().size, 3);
    storage.abort_stage(temporary).await.unwrap();
    assert!(storage.get(temporary, None).await.unwrap().is_none());
}
