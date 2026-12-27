use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    body::Body,
    http::{header, Method, Request, StatusCode},
    response::Response,
};
use chrono::{DateTime, Duration as ChronoDuration, TimeZone, Utc};
use pollinations_media::{
    adapters::{AdapterError, InMemoryStorage, MockAuth, RateLimitAdapter, RateLimitDecision},
    app,
    catalog::InMemoryCatalog,
    key_guessing::{
        hash_api_key, InMemoryKeyGuessingCache, KeyGuessingCacheAdapter, KEY_GUESSING_BLOCK_SECONDS,
    },
    service::{MediaService, ServiceConfig},
    types::AuthIdentity,
};
use tower::ServiceExt;

#[test]
fn key_guessing_cache_hashes_keys_and_expires_at_sixty_seconds() {
    assert_eq!(
        hash_api_key("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    let cache = InMemoryKeyGuessingCache::default();
    let start = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
    let address = "203.0.113.7";
    let hash = hash_api_key("sk_stale");
    cache.refuse_key_at(address, &hash, start);
    assert!(cache.key_refused_at(address, &hash, start));
    assert!(!cache.key_refused_at(address, "sk_stale", start));
    assert!(cache.key_refused_at(
        address,
        &hash,
        start + ChronoDuration::seconds(KEY_GUESSING_BLOCK_SECONDS as i64 - 1),
    ));
    assert!(!cache.key_refused_at(
        address,
        &hash,
        start + ChronoDuration::seconds(KEY_GUESSING_BLOCK_SECONDS as i64),
    ));

    cache.block_address_at(address, start);
    assert!(cache.address_blocked_at(address, start));
    assert!(!cache.address_blocked_at(
        address,
        start + ChronoDuration::seconds(KEY_GUESSING_BLOCK_SECONDS as i64),
    ));
}

#[derive(Clone)]
struct FixedKeyCache {
    inner: InMemoryKeyGuessingCache,
    now: DateTime<Utc>,
}

#[async_trait]
impl KeyGuessingCacheAdapter for FixedKeyCache {
    async fn address_blocked(&self, address: &str) -> Result<bool, AdapterError> {
        Ok(self.inner.address_blocked_at(address, self.now))
    }

    async fn key_refused(&self, address: &str, api_key_hash: &str) -> Result<bool, AdapterError> {
        Ok(self.inner.key_refused_at(address, api_key_hash, self.now))
    }

    async fn refuse_key(&self, address: &str, api_key_hash: &str) -> Result<(), AdapterError> {
        self.inner.refuse_key_at(address, api_key_hash, self.now);
        Ok(())
    }

    async fn block_address(&self, address: &str) -> Result<(), AdapterError> {
        self.inner.block_address_at(address, self.now);
        Ok(())
    }
}

#[derive(Clone, Default)]
struct ThirdStrikeLimiter {
    calls: Arc<Mutex<u32>>,
}

impl ThirdStrikeLimiter {
    fn calls(&self) -> u32 {
        *self.calls.lock().expect("limiter lock")
    }
}

#[async_trait]
impl RateLimitAdapter for ThirdStrikeLimiter {
    async fn check(
        &self,
        _key: &str,
        _limit: u32,
        _window: Duration,
    ) -> Result<RateLimitDecision, AdapterError> {
        let mut calls = self.calls.lock().expect("limiter lock");
        *calls += 1;
        Ok(RateLimitDecision {
            allowed: *calls < 3,
            retry_after: if *calls < 3 { 0 } else { 60 },
        })
    }
}

async fn send(service: &MediaService, key: &str, ip: &str) -> Response {
    app(service.clone())
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/upload")
                .header(header::AUTHORIZATION, format!("Bearer {key}"))
                .header("cf-connecting-ip", ip)
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_LENGTH, 1)
                .body(Body::from(vec![1]))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn refused_keys_are_cached_before_the_address_is_blocked() {
    let start = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
    let auth = Arc::new(MockAuth::default());
    auth.insert("sk_alice", AuthIdentity::secret("user_alice"));
    let limiter = Arc::new(ThirdStrikeLimiter::default());
    let cache_inner = InMemoryKeyGuessingCache::default();
    let cache = FixedKeyCache {
        inner: cache_inner.clone(),
        now: start,
    };
    let service = MediaService::new(
        Arc::new(InMemoryStorage::default()),
        auth.clone(),
        Arc::new(InMemoryCatalog::default()),
        ServiceConfig::default(),
    )
    .with_rate_limit(limiter.clone())
    .with_key_guessing(Arc::new(cache));
    let ip = "203.0.113.98";

    assert_eq!(
        send(&service, "sk_stale", ip).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(auth.call_count(), 1);
    assert_eq!(limiter.calls(), 1);
    assert!(cache_inner.key_refused_at(ip, &hash_api_key("sk_stale"), start));
    assert!(!cache_inner.key_refused_at(ip, "sk_stale", start));

    // A repeated stale key reaches neither Enter nor the rate limiter.
    assert_eq!(
        send(&service, "sk_stale", ip).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(auth.call_count(), 1);
    assert_eq!(limiter.calls(), 1);

    assert_eq!(
        send(&service, "sk_fake1", ip).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        send(&service, "sk_fake2", ip).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(auth.call_count(), 3);
    assert_eq!(limiter.calls(), 3);
    assert!(cache_inner.address_blocked_at(ip, start));

    let blocked = send(&service, "sk_fake3", ip).await;
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(blocked.headers().get(header::RETRY_AFTER).unwrap(), "60");
    assert_eq!(auth.call_count(), 3);
    assert_eq!(limiter.calls(), 3);

    // The block is scoped to the connecting address.
    assert_eq!(
        send(&service, "sk_fake4", "198.51.100.9").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(auth.call_count(), 4);
}
