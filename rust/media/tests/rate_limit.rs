use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::{
    body::Body,
    http::{header, Method, Request, StatusCode},
};
use chrono::{Duration as ChronoDuration, TimeZone, Utc};
use pollinations_media::{
    adapters::{
        AdapterError, InMemoryRateLimiter, InMemoryStorage, MockAuth, RateLimitAdapter,
        RateLimitDecision,
    },
    app,
    catalog::InMemoryCatalog,
    service::{MediaService, ServiceConfig},
    types::AuthIdentity,
};
use tower::ServiceExt;

#[tokio::test]
async fn fixed_window_limits_are_isolated_and_reset() {
    let limiter = InMemoryRateLimiter::default();
    let window = Duration::from_secs(60);
    assert!(limiter.check("alice", 2, window).await.unwrap().allowed);
    assert!(limiter.check("alice", 2, window).await.unwrap().allowed);
    let refused = limiter.check("alice", 2, window).await.unwrap();
    assert!(!refused.allowed);
    assert!(refused.retry_after > 0);
    assert!(limiter.check("bob", 2, window).await.unwrap().allowed);
    assert!(
        limiter
            .check("alice", 2, Duration::ZERO)
            .await
            .unwrap()
            .allowed
    );
}

#[tokio::test]
async fn fixed_time_windows_reset_and_report_retry_after() {
    let limiter = InMemoryRateLimiter::default();
    let start = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
    let window = Duration::from_secs(60);
    assert!(
        limiter
            .check_at("alice", 2, window, start)
            .await
            .unwrap()
            .allowed
    );
    assert!(
        limiter
            .check_at("alice", 2, window, start + ChronoDuration::seconds(30),)
            .await
            .unwrap()
            .allowed
    );
    let refused = limiter
        .check_at("alice", 2, window, start + ChronoDuration::seconds(59))
        .await
        .unwrap();
    assert!(!refused.allowed);
    assert_eq!(refused.retry_after, 1);
    assert!(
        limiter
            .check_at("alice", 2, window, start + ChronoDuration::seconds(60))
            .await
            .unwrap()
            .allowed
    );
    assert!(
        limiter
            .check_at("bob", 2, window, start + ChronoDuration::seconds(60))
            .await
            .unwrap()
            .allowed
    );
}

struct Deny;

#[async_trait]
impl RateLimitAdapter for Deny {
    async fn check(
        &self,
        _key: &str,
        _limit: u32,
        _window: Duration,
    ) -> Result<RateLimitDecision, AdapterError> {
        Ok(RateLimitDecision {
            allowed: false,
            retry_after: 7,
        })
    }
}

#[tokio::test]
async fn configured_limiter_refuses_http_upload_with_retry_after() {
    let storage = Arc::new(InMemoryStorage::default());
    let auth = Arc::new(MockAuth::default());
    auth.insert("sk_alice", AuthIdentity::secret("user_alice"));
    let service = MediaService::new(
        storage.clone(),
        auth,
        Arc::new(InMemoryCatalog::default()),
        ServiceConfig::default(),
    )
    .with_rate_limit(Arc::new(Deny));
    let response = app(service)
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/upload")
                .header(header::AUTHORIZATION, "Bearer sk_alice")
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_LENGTH, 3)
                .body(Body::from(vec![1, 2, 3]))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers().get(header::RETRY_AFTER).unwrap(), "7");
    assert!(storage.is_empty());
}
