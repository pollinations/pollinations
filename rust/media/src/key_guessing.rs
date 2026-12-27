use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use sha2::{Digest, Sha256};

use crate::adapters::AdapterError;

pub const KEY_GUESSING_BLOCK_SECONDS: u64 = 60;

/// Hash an API key before it crosses the cache boundary. Raw keys are never
/// persisted by the key-guessing cache contract.
pub fn hash_api_key(api_key: &str) -> String {
    format!("{:x}", Sha256::digest(api_key.as_bytes()))
}

/// Distributed cache boundary for invalid-key guessing protection.
/// Implementations can use Cloudflare Cache, Redis, or another shared store.
/// The adapter owns the production TTL; the local implementation uses
/// `KEY_GUESSING_BLOCK_SECONDS`.
#[async_trait]
pub trait KeyGuessingCacheAdapter: Send + Sync {
    async fn address_blocked(&self, address: &str) -> Result<bool, AdapterError>;
    async fn key_refused(&self, address: &str, api_key_hash: &str) -> Result<bool, AdapterError>;
    async fn refuse_key(&self, address: &str, api_key_hash: &str) -> Result<(), AdapterError>;
    async fn block_address(&self, address: &str) -> Result<(), AdapterError>;
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum EntryKey {
    Address(String),
    RefusedKey(String, String),
}

/// Local shared-cache mock. The `*_at` methods make expiry tests independent
/// of the wall clock; normal adapter calls use the current UTC time.
#[derive(Clone, Default)]
pub struct InMemoryKeyGuessingCache {
    entries: Arc<Mutex<HashMap<EntryKey, DateTime<Utc>>>>,
}

impl InMemoryKeyGuessingCache {
    fn expiry(now: DateTime<Utc>) -> DateTime<Utc> {
        now + Duration::seconds(KEY_GUESSING_BLOCK_SECONDS as i64)
    }

    fn active(
        entries: &mut HashMap<EntryKey, DateTime<Utc>>,
        key: EntryKey,
        now: DateTime<Utc>,
    ) -> bool {
        if entries.get(&key).is_some_and(|expires| *expires <= now) {
            entries.remove(&key);
        }
        entries.contains_key(&key)
    }

    pub fn address_blocked_at(&self, address: &str, now: DateTime<Utc>) -> bool {
        Self::active(
            &mut self.entries.lock().expect("key guessing lock"),
            EntryKey::Address(address.to_string()),
            now,
        )
    }

    pub fn key_refused_at(&self, address: &str, api_key_hash: &str, now: DateTime<Utc>) -> bool {
        Self::active(
            &mut self.entries.lock().expect("key guessing lock"),
            EntryKey::RefusedKey(address.to_string(), api_key_hash.to_string()),
            now,
        )
    }

    pub fn refuse_key_at(&self, address: &str, api_key_hash: &str, now: DateTime<Utc>) {
        self.entries.lock().expect("key guessing lock").insert(
            EntryKey::RefusedKey(address.to_string(), api_key_hash.to_string()),
            Self::expiry(now),
        );
    }

    pub fn block_address_at(&self, address: &str, now: DateTime<Utc>) {
        self.entries
            .lock()
            .expect("key guessing lock")
            .insert(EntryKey::Address(address.to_string()), Self::expiry(now));
    }
}

#[async_trait]
impl KeyGuessingCacheAdapter for InMemoryKeyGuessingCache {
    async fn address_blocked(&self, address: &str) -> Result<bool, AdapterError> {
        Ok(self.address_blocked_at(address, Utc::now()))
    }

    async fn key_refused(&self, address: &str, api_key_hash: &str) -> Result<bool, AdapterError> {
        Ok(self.key_refused_at(address, api_key_hash, Utc::now()))
    }

    async fn refuse_key(&self, address: &str, api_key_hash: &str) -> Result<(), AdapterError> {
        self.refuse_key_at(address, api_key_hash, Utc::now());
        Ok(())
    }

    async fn block_address(&self, address: &str) -> Result<(), AdapterError> {
        self.block_address_at(address, Utc::now());
        Ok(())
    }
}
