use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use axum::{
    body::{Body, Bytes},
    http::{header, Method, Request, StatusCode},
    response::Response,
    Router,
};
use chrono::{Duration, Utc};
use http_body_util::BodyExt;
use pollinations_media::{
    adapters::{
        AdapterError, InMemoryStorage, MockAuth, ObjectMetadata, PrivacyAdapter, PutCondition,
        StorageAdapter, StoredObject,
    },
    app,
    catalog::{CatalogAdapter, CatalogItem, InMemoryCatalog},
    service::{iso_time, MediaService, ServiceConfig},
    types::{
        AuthIdentity, LibraryPageResponse, MediaPageResponse, MediaSource, MetadataResponse,
        UploadResponse,
    },
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestApp {
    router: Router,
    storage: Arc<InMemoryStorage>,
    auth: Arc<MockAuth>,
    catalog: Arc<InMemoryCatalog>,
}

impl TestApp {
    fn new() -> Self {
        Self::with_privacy(None)
    }

    fn with_privacy(privacy: Option<Arc<dyn PrivacyAdapter>>) -> Self {
        let storage = Arc::new(InMemoryStorage::default());
        let auth = Arc::new(MockAuth::default());
        let catalog = Arc::new(InMemoryCatalog::default());
        let mut alice = AuthIdentity::secret("user_alice");
        alice.name = Some("alice-key".to_string());
        alice.key_id = Some("key_alice".to_string());
        auth.insert("sk_alice", alice.clone());
        let mut app_alice = alice.clone();
        app_alice.app_id = Some("pk_app_1".to_string());
        auth.insert("sk_app_alice", app_alice);
        auth.insert("sk_bob", AuthIdentity::secret("user_bob"));
        let mut publishable = alice.clone();
        publishable.key_type = "publishable".to_string();
        auth.insert("pk_alice", publishable);
        let mut prepaid = alice.clone();
        prepaid.user_id = None;
        auth.insert("sk_prepaid", prepaid);
        auth.insert("ag_alice", alice);

        let mut service = MediaService::new(
            storage.clone(),
            auth.clone(),
            catalog.clone(),
            ServiceConfig::default(),
        );
        if let Some(privacy) = privacy {
            service = service.with_privacy(privacy);
        }
        Self {
            router: app(service),
            storage,
            auth,
            catalog,
        }
    }
}

async fn send(router: &Router, request: Request<Body>) -> Response {
    router
        .clone()
        .oneshot(request)
        .await
        .expect("router response")
}

fn request(method: Method, uri: &str, body: impl Into<Body>) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .body(body.into())
        .expect("request")
}

async fn body_bytes(response: Response) -> Vec<u8> {
    response
        .into_body()
        .collect()
        .await
        .expect("response body")
        .to_bytes()
        .to_vec()
}

async fn body_json<T: DeserializeOwned>(response: Response) -> T {
    let bytes = body_bytes(response).await;
    serde_json::from_slice(&bytes).expect("JSON response")
}

fn header<'a>(response: &'a Response, name: &str) -> &'a str {
    response
        .headers()
        .get(name)
        .unwrap_or_else(|| panic!("missing header {name}"))
        .to_str()
        .expect("header text")
}

async fn raw_upload(router: &Router, key: &str, bytes: &[u8], content_type: &str) -> Response {
    let request = Request::builder()
        .method(Method::POST)
        .uri("/upload")
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(Body::from(bytes.to_vec()))
        .expect("raw upload request");
    send(router, request).await
}

async fn json_upload(router: &Router, key: &str, value: Value) -> Response {
    let request = Request::builder()
        .method(Method::POST)
        .uri("/upload")
        .header(header::AUTHORIZATION, format!("Bearer {key}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&value).expect("JSON body")))
        .expect("JSON upload request");
    send(router, request).await
}

#[tokio::test]
async fn raw_upload_retrieve_metadata_and_delete_preserve_http_contract() {
    let app = TestApp::new();
    let response = raw_upload(&app.router, "sk_alice", b"hello", "text/plain").await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: UploadResponse = body_json(response).await;
    assert_eq!(upload.size, 5);
    assert_eq!(upload.content_type, "text/plain");
    assert!(upload.tags.is_none());

    let response = send(
        &app.router,
        request(Method::GET, &format!("/{}", upload.id), Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "content-type"), "text/plain");
    assert_eq!(header(&response, "cache-control"), "private, max-age=86400");
    assert_eq!(header(&response, "content-disposition"), "attachment");
    assert_eq!(header(&response, "x-content-type-options"), "nosniff");
    assert_eq!(header(&response, "accept-ranges"), "bytes");
    assert_eq!(body_bytes(response).await, b"hello");

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::HEAD)
            .uri(format!("/{}", upload.id))
            .body(Body::empty())
            .expect("HEAD request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "content-length"), "5");
    assert!(body_bytes(response).await.is_empty());

    let response = send(
        &app.router,
        request(
            Method::GET,
            &format!("/{}/metadata", upload.id),
            Body::empty(),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let metadata: MetadataResponse = body_json(response).await;
    assert_eq!(metadata.id, upload.id);
    assert_eq!(metadata.size, 5);
    assert!(metadata.uploaded_at.is_some());

    for (key, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some("pk_alice"), StatusCode::FORBIDDEN),
        (Some("sk_bob"), StatusCode::FORBIDDEN),
    ] {
        let mut builder = Request::builder()
            .method(Method::DELETE)
            .uri(format!("/media/{}", upload.id));
        if let Some(key) = key {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {key}"));
        }
        let response = send(
            &app.router,
            builder.body(Body::empty()).expect("delete request"),
        )
        .await;
        assert_eq!(response.status(), expected);
    }

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::DELETE)
            .uri(format!("/media/{}", upload.id))
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("delete request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let response = send(
        &app.router,
        request(Method::GET, &format!("/{}", upload.id), Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn json_tags_gallery_library_and_custom_ids_are_scoped() {
    let app = TestApp::new();
    let value = json!({
        "id": "cover.png",
        "data": "AQIDBA==",
        "contentType": "image/png",
        "name": "cover.png",
        "tags": ["Gallery", "other"]
    });
    let response = json_upload(&app.router, "sk_alice", value.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: UploadResponse = body_json(response).await;
    assert!(upload.id.starts_with("u_"));
    assert!(upload.id.ends_with("_cover.png"));
    assert_eq!(
        upload.tags,
        Some(vec!["gallery".to_string(), "other".to_string()])
    );

    let response = json_upload(&app.router, "sk_alice", value).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);

    let response = send(
        &app.router,
        request(Method::GET, "/media?tag=GALLERY", Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let page: MediaPageResponse = body_json(response).await;
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].id, upload.id);
    assert_eq!(page.items[0].tags, vec!["gallery", "other"]);

    let response = send(
        &app.router,
        Request::builder()
            .uri("/media/mine")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("library request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "cache-control"), "private, no-store");
    let page: LibraryPageResponse = body_json(response).await;
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].source, MediaSource::Uploaded);
    assert_eq!(page.items[0].name.as_deref(), Some("cover.png"));
    assert!(page.items[0].can_delete);

    for uri in [
        "/media",
        "/media?tag=%20",
        "/media?tag=gallery&limit=0",
        "/media?tag=gallery&limit=1&limit=2",
        "/media?tag=gallery&cursor=not-a-cursor",
    ] {
        let response = send(&app.router, request(Method::GET, uri, Body::empty())).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "uri: {uri}");
    }

    let response = json_upload(
        &app.router,
        "sk_alice",
        json!({"data": "AQID", "tags": ["-invalid"]}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn single_ranges_suffixes_and_invalid_ranges_match_media_semantics() {
    let app = TestApp::new();
    let bytes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    let response = raw_upload(&app.router, "sk_alice", &bytes, "video/mp4").await;
    let upload: UploadResponse = body_json(response).await;
    let url = format!("/{}", upload.id);

    let response = send(
        &app.router,
        Request::builder()
            .uri(&url)
            .header(header::RANGE, "bytes=2-5")
            .body(Body::empty())
            .expect("range request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(header(&response, "content-range"), "bytes 2-5/10");
    assert_eq!(header(&response, "content-length"), "4");
    assert_eq!(body_bytes(response).await, vec![2, 3, 4, 5]);

    let response = send(
        &app.router,
        Request::builder()
            .uri(&url)
            .header(header::RANGE, "bytes=-3")
            .body(Body::empty())
            .expect("suffix request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(body_bytes(response).await, vec![7, 8, 9]);

    let response = send(
        &app.router,
        Request::builder()
            .uri(&url)
            .header(header::RANGE, "bytes=10-")
            .body(Body::empty())
            .expect("unsatisfiable request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(header(&response, "content-range"), "bytes */10");
    assert!(body_bytes(response).await.is_empty());

    for range in ["pages=1-2", "bytes=0-1,3-4", "bytes=5-2"] {
        let response = send(
            &app.router,
            Request::builder()
                .uri(&url)
                .header(header::RANGE, range)
                .body(Body::empty())
                .expect("ignored range request"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "range: {range}");
        assert_eq!(body_bytes(response).await, bytes);
    }

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::HEAD)
            .uri(&url)
            .header(header::RANGE, "bytes=0-3")
            .body(Body::empty())
            .expect("HEAD range request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "content-length"), "10");
    assert!(response.headers().get(header::CONTENT_RANGE).is_none());
}

#[tokio::test]
async fn retention_refreshes_only_eligible_reads_and_extend_checks_version() {
    let app = TestApp::new();
    let response = raw_upload(&app.router, "sk_alice", b"0123456789", "video/mp4").await;
    let upload: UploadResponse = body_json(response).await;
    let id = upload.id;
    let old = Utc::now() - Duration::days(16);
    assert!(app.storage.set_uploaded_at(&id, old));

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::HEAD)
            .uri(format!("/{id}"))
            .body(Body::empty())
            .expect("HEAD"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        app.storage.head(&id).await.unwrap().unwrap().uploaded_at,
        old
    );

    let response = send(
        &app.router,
        request(Method::GET, &format!("/{id}?download=1"), Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        app.storage.head(&id).await.unwrap().unwrap().uploaded_at,
        old
    );

    let response = send(
        &app.router,
        Request::builder()
            .uri(format!("/{id}"))
            .header(header::RANGE, "bytes=4-7")
            .body(Body::empty())
            .expect("nonzero range"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        app.storage.head(&id).await.unwrap().unwrap().uploaded_at,
        old
    );

    let response = send(
        &app.router,
        Request::builder()
            .uri(format!("/{id}"))
            .header(header::RANGE, "bytes=0-3")
            .body(Body::empty())
            .expect("zero range"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert!(app.storage.head(&id).await.unwrap().unwrap().uploaded_at > old);

    let old = Utc::now() - Duration::days(16);
    assert!(app.storage.set_uploaded_at(&id, old));
    let response = send(
        &app.router,
        request(Method::GET, &format!("/{id}"), Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(app.storage.head(&id).await.unwrap().unwrap().uploaded_at > old);

    let old = Utc::now() - Duration::days(16);
    assert!(app.storage.set_uploaded_at(&id, old));
    let stored_at = app
        .storage
        .head(&id)
        .await
        .unwrap()
        .unwrap()
        .stored_at
        .unwrap();
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri(format!("/media/{id}/extend"))
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"storedAt": stored_at}).to_string()))
            .expect("extend"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(app.storage.head(&id).await.unwrap().unwrap().uploaded_at > old);

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri(format!("/media/{id}/extend"))
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"storedAt": "2000-01-01T00:00:00.000Z"}).to_string(),
            ))
            .expect("wrong version"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    assert!(app
        .storage
        .set_uploaded_at(&id, Utc::now() - Duration::days(31)));
    let response = send(
        &app.router,
        request(Method::GET, &format!("/{id}"), Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

struct StripFirstByte;

#[async_trait]
impl PrivacyAdapter for StripFirstByte {
    async fn strip_metadata(
        &self,
        _content_type: &str,
        bytes: &[u8],
    ) -> Result<Vec<u8>, AdapterError> {
        Ok(bytes.iter().skip(1).copied().collect())
    }
}

#[tokio::test]
async fn multipart_upload_and_privacy_adapter_are_local_and_fail_closed() {
    let app = TestApp::new();
    let mut body = Vec::new();
    body.extend_from_slice(b"--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"pixel.png\"\r\nContent-Type: image/png\r\n\r\n");
    body.extend_from_slice(&[1, 2, 3]);
    body.extend_from_slice(b"\r\n--boundary\r\nContent-Disposition: form-data; name=\"tags\"\r\n\r\nGallery,other\r\n--boundary--\r\n");
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(
                header::CONTENT_TYPE,
                "multipart/form-data; boundary=boundary",
            )
            .body(Body::from(body))
            .expect("multipart request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: UploadResponse = body_json(response).await;
    assert_eq!(upload.content_type, "image/png");
    assert_eq!(
        upload.tags,
        Some(vec!["gallery".to_string(), "other".to_string()])
    );

    let response = raw_upload(&app.router, "sk_alice", &[1, 2, 3], "image/png").await;
    assert_eq!(response.status(), StatusCode::OK);
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload?safe=privacy")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CONTENT_LENGTH, 3)
            .body(Body::from(vec![1, 2, 3]))
            .expect("privacy request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let app = TestApp::with_privacy(Some(Arc::new(StripFirstByte)));
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload?safe=true")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CONTENT_LENGTH, 3)
            .body(Body::from(vec![1, 2, 3]))
            .expect("privacy request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "x-safety-applied"), "privacy");
    let upload: UploadResponse = body_json(response).await;
    let response = send(
        &app.router,
        request(Method::GET, &format!("/{}", upload.id), Body::empty()),
    )
    .await;
    assert_eq!(body_bytes(response).await, vec![2, 3]);
}

#[tokio::test]
async fn generated_library_rows_can_be_listed_and_hidden_without_deleting_blob() {
    let app = TestApp::new();
    let id = "a".repeat(64);
    let now = Utc::now();
    let stored_at = iso_time(now);
    let mut extra_headers = BTreeMap::new();
    extra_headers.insert("x-model-used".to_string(), "test-model".to_string());
    let object = StoredObject {
        metadata: ObjectMetadata {
            id: id.clone(),
            content_type: "image/png".to_string(),
            cache_control: "public, max-age=31536000, immutable".to_string(),
            size: 3,
            uploaded_at: now,
            stored_at: Some(stored_at.clone()),
            original_name: None,
            owner_user_id: None,
            app_key_id: None,
            key_type: Some("generation".to_string()),
            key_id: None,
            uploaded_by: Some("pollinations-service".to_string()),
            extra_headers,
        },
        bytes: vec![1, 2, 3],
    };
    app.storage.put(object, PutCondition::Always).await.unwrap();
    let mut item = CatalogItem::new(id.clone(), "user_alice", "image/png", now);
    item.source = MediaSource::Generated;
    item.stored_at = Some(stored_at);
    item.model = Some("test-model".to_string());
    item.expires_at = Some(now + Duration::days(1));
    app.catalog.upsert(item).await.unwrap();

    let response = send(
        &app.router,
        Request::builder()
            .uri("/media/mine?source=generated&q=test")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("generated library request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let page: LibraryPageResponse = body_json(response).await;
    assert_eq!(page.items.len(), 1);
    assert!(!page.items[0].can_delete);
    assert_eq!(page.items[0].model.as_deref(), Some("test-model"));

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::DELETE)
            .uri(format!("/media/mine/{id}"))
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("remove generated"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(app.storage.head(&id).await.unwrap().is_some());
    assert!(app.catalog.get(&id).await.unwrap().is_none());
}

#[tokio::test]
async fn authentication_and_upload_validation_fail_without_writes() {
    let app = TestApp::new();
    let response = raw_upload(&app.router, "unknown", b"bytes", "application/octet-stream").await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let response = raw_upload(
        &app.router,
        "pk_alice",
        b"bytes",
        "application/octet-stream",
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = raw_upload(
        &app.router,
        "sk_prepaid",
        b"bytes",
        "application/octet-stream",
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(app.storage.is_empty());

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(Body::from(vec![1, 2, 3]))
            .expect("missing length"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let response = json_upload(&app.router, "sk_alice", json!({"data": "not base64!"})).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = json_upload(&app.router, "sk_alice", json!({"data": ""})).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(app.storage.is_empty());

    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/media/abc/extend")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(vec![b' '; 5000]))
            .expect("oversized extend"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/media/abc/extend")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"storedAt": "yesterday"}).to_string()))
            .expect("invalid extend"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    app.auth.set_unavailable(true);
    let response = raw_upload(
        &app.router,
        "sk_alice",
        b"bytes",
        "application/octet-stream",
    )
    .await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn gallery_and_library_paginate_with_opaque_cursors_and_app_scope() {
    let app = TestApp::new();
    let mut ids = Vec::new();
    for (index, data) in ["AQID", "AQIE", "AQIF"].into_iter().enumerate() {
        let response = json_upload(
            &app.router,
            "sk_alice",
            json!({"data": data, "tags": ["page"]}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let upload: UploadResponse = body_json(response).await;
        let mut item = app.catalog.get(&upload.id).await.unwrap().unwrap();
        item.created_at = Utc::now() - Duration::days(1) + Duration::seconds(index as i64);
        app.catalog.upsert(item).await.unwrap();
        ids.push(upload.id);
    }

    let response = send(
        &app.router,
        request(Method::GET, "/media?tag=page&limit=2", Body::empty()),
    )
    .await;
    let first: MediaPageResponse = body_json(response).await;
    assert_eq!(first.items.len(), 2);
    assert!(first.has_more);
    assert_eq!(first.items[0].id, ids[2]);
    assert_eq!(first.items[1].id, ids[1]);
    let cursor = first.next_cursor.expect("next gallery cursor");

    let response = send(
        &app.router,
        request(
            Method::GET,
            &format!("/media?tag=page&limit=2&cursor={cursor}"),
            Body::empty(),
        ),
    )
    .await;
    let second: MediaPageResponse = body_json(response).await;
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].id, ids[0]);
    assert!(!second.has_more);
    assert!(second.next_cursor.is_none());

    let response = send(
        &app.router,
        Request::builder()
            .uri("/media/mine?limit=2")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("library page"),
    )
    .await;
    let first: LibraryPageResponse = body_json(response).await;
    assert_eq!(first.items.len(), 2);
    assert!(first.has_more);
    let cursor = first.next_cursor.expect("next library cursor");
    let response = send(
        &app.router,
        Request::builder()
            .uri(format!("/media/mine?limit=2&cursor={cursor}"))
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .body(Body::empty())
            .expect("library next page"),
    )
    .await;
    let second: LibraryPageResponse = body_json(response).await;
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].id, ids[0]);

    let response = json_upload(&app.router, "sk_app_alice", json!({"data": "AQID"})).await;
    let app_upload: UploadResponse = body_json(response).await;
    let response = send(
        &app.router,
        Request::builder()
            .uri("/media/mine")
            .header(header::AUTHORIZATION, "Bearer sk_app_alice")
            .body(Body::empty())
            .expect("app library"),
    )
    .await;
    let page: LibraryPageResponse = body_json(response).await;
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].id, app_upload.id);
}

#[tokio::test]
async fn multipart_streams_multiple_chunks_and_removes_stage_keys() {
    let app = TestApp::new();
    let file_bytes = vec![7; 128 * 1024];
    let mut body = Vec::new();
    body.extend_from_slice(b"--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"chunked.png\"\r\nContent-Type: image/png\r\n\r\n");
    body.extend_from_slice(&file_bytes);
    body.extend_from_slice(b"\r\n--boundary\r\nContent-Disposition: form-data; name=\"tags\"\r\n\r\ngallery\r\n--boundary--\r\n");
    let chunks = body
        .chunks(11)
        .map(|chunk| Ok::<_, std::io::Error>(Bytes::copy_from_slice(chunk)))
        .collect::<Vec<_>>();
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(
                header::CONTENT_TYPE,
                "multipart/form-data; boundary=boundary",
            )
            .body(Body::from_stream(futures_util::stream::unfold(
                chunks.into_iter(),
                |mut chunks| async move {
                    tokio::task::yield_now().await;
                    chunks.next().map(|chunk| (chunk, chunks))
                },
            )))
            .expect("streamed multipart request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: UploadResponse = body_json(response).await;
    assert!(app.storage.stage_write_sizes().len() > 1);
    assert!(app
        .storage
        .list("pending/upload/", 100)
        .await
        .unwrap()
        .is_empty());
    let response = send(
        &app.router,
        request(Method::GET, &format!("/{}", upload.id), Body::empty()),
    )
    .await;
    assert_eq!(body_bytes(response).await, file_bytes);
}

#[tokio::test]
async fn malformed_multipart_aborts_the_staged_file() {
    let app = TestApp::new();
    let mut body = Vec::new();
    for bytes in [&[1, 2][..], &[3][..]] {
        body.extend_from_slice(b"--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"bad.png\"\r\nContent-Type: image/png\r\n\r\n");
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(b"--boundary--\r\n");
    let response = send(
        &app.router,
        Request::builder()
            .method(Method::POST)
            .uri("/upload")
            .header(header::AUTHORIZATION, "Bearer sk_alice")
            .header(
                header::CONTENT_TYPE,
                "multipart/form-data; boundary=boundary",
            )
            .body(Body::from(body))
            .expect("invalid multipart request"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(app.storage.is_empty());
}

#[tokio::test]
async fn openapi_route_serves_the_local_document() {
    let app = TestApp::new();
    let response = send(
        &app.router,
        request(Method::GET, "/openapi.json", Body::empty()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let document: Value = body_json(response).await;
    assert_eq!(
        document["servers"][0]["url"],
        "https://media.pollinations.ai"
    );
    assert!(document["paths"]["/upload"]["post"].is_object());
    assert!(document["paths"]["/media"]["get"].is_object());
    assert!(document["components"]["schemas"]["LibraryPage"].is_object());
}
