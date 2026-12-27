use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use base64::{
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{adapters::AdapterError, types::MediaSource};

pub const DEFAULT_LIMIT: usize = 20;
pub const MAX_LIMIT: usize = 100;
pub const LIBRARY_PAGE_SIZE: usize = 25;
pub const MAX_TAGS: usize = 8;
pub const TAG_PATTERN_DESCRIPTION: &str =
    "lowercase letters, digits, and _.:- (not leading), max 128 chars";

/// A catalog row is also the local library record. Uploaded rows are created
/// by `/upload`; generated rows can be supplied by an external receipt adapter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItem {
    pub id: String,
    pub owner_user_id: String,
    pub app_key_id: Option<String>,
    pub content_type: String,
    pub name: Option<String>,
    pub size: Option<u64>,
    pub stored_at: Option<String>,
    pub created_at: DateTime<Utc>,
    pub tags: Vec<String>,
    pub source: MediaSource,
    pub model: Option<String>,
    /// Generated-library expiry; for untagged uploads this is the maintenance
    /// check-after timestamp. Tagged gallery rows leave it unset.
    pub expires_at: Option<DateTime<Utc>>,
}

impl CatalogItem {
    pub fn new(
        id: impl Into<String>,
        owner_user_id: impl Into<String>,
        content_type: impl Into<String>,
        created_at: DateTime<Utc>,
    ) -> Self {
        Self {
            id: id.into(),
            owner_user_id: owner_user_id.into(),
            app_key_id: None,
            content_type: content_type.into(),
            name: None,
            size: None,
            stored_at: None,
            created_at,
            tags: Vec::new(),
            source: MediaSource::Uploaded,
            model: None,
            expires_at: None,
        }
    }
}

/// Catalog/library persistence boundary. The local implementation scans a
/// map; a production adapter can implement the same operations with indexed
/// keyset queries.
#[async_trait]
pub trait CatalogAdapter: Send + Sync {
    async fn upsert(&self, item: CatalogItem) -> Result<(), AdapterError>;
    async fn get(&self, id: &str) -> Result<Option<CatalogItem>, AdapterError>;
    async fn delete(&self, id: &str) -> Result<(), AdapterError>;
    async fn list(&self) -> Result<Vec<CatalogItem>, AdapterError>;

    ///Recipient-scoped operations preserve independent generated rows for the
    ///same storage ID. `app_id = None` is the dashboard/owner scope for exact
    ///lookups; list and delete operations include all apps for that scope.
    async fn get_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<Option<CatalogItem>, AdapterError> {
        Ok(self
            .get(id)
            .await?
            .filter(|item| item.owner_user_id == user_id && item.app_key_id.as_deref() == app_id))
    }

    async fn upsert_for_recipient(&self, item: CatalogItem) -> Result<(), AdapterError> {
        self.upsert(item).await
    }

    async fn delete_for_recipient(
        &self,
        _user_id: &str,
        _app_id: Option<&str>,
        id: &str,
    ) -> Result<(), AdapterError> {
        self.delete(id).await
    }

    async fn list_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
    ) -> Result<Vec<CatalogItem>, AdapterError> {
        Ok(self
            .list()
            .await?
            .into_iter()
            .filter(|item| {
                item.owner_user_id == user_id
                    && (app_id.is_none() || item.app_key_id.as_deref() == app_id)
            })
            .collect())
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct ReceiptKey {
    user_id: String,
    app_id: Option<String>,
    id: String,
}

impl ReceiptKey {
    fn new(item: &CatalogItem) -> Self {
        Self {
            user_id: item.owner_user_id.clone(),
            app_id: item.app_key_id.clone(),
            id: item.id.clone(),
        }
    }
}

// ponytail: full-map scans keep the local adapter small; production catalogs
// need indexed keyset queries rather than this test-only scan.
#[derive(Clone, Default)]
pub struct InMemoryCatalog {
    items: Arc<Mutex<HashMap<String, CatalogItem>>>,
    receipt_items: Arc<Mutex<HashMap<ReceiptKey, CatalogItem>>>,
}

impl InMemoryCatalog {
    pub fn len(&self) -> usize {
        self.items.lock().expect("catalog lock").len()
            + self.receipt_items.lock().expect("catalog lock").len()
    }
}

#[async_trait]
impl CatalogAdapter for InMemoryCatalog {
    async fn upsert(&self, item: CatalogItem) -> Result<(), AdapterError> {
        if item.source == MediaSource::Generated {
            let key = ReceiptKey::new(&item);
            self.receipt_items
                .lock()
                .expect("catalog lock")
                .insert(key, item);
        } else {
            self.items
                .lock()
                .expect("catalog lock")
                .insert(item.id.clone(), item);
        }
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<CatalogItem>, AdapterError> {
        let uploaded = self.items.lock().expect("catalog lock").get(id).cloned();
        if uploaded.is_some() {
            return Ok(uploaded);
        }
        let mut generated = self
            .receipt_items
            .lock()
            .expect("catalog lock")
            .values()
            .filter(|item| item.id == id)
            .cloned()
            .collect::<Vec<_>>();
        generated.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| a.owner_user_id.cmp(&b.owner_user_id))
        });
        Ok(generated.into_iter().next())
    }

    async fn get_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<Option<CatalogItem>, AdapterError> {
        let uploaded = self.items.lock().expect("catalog lock").get(id).cloned();
        if let Some(item) = uploaded
            .filter(|item| item.owner_user_id == user_id && item.app_key_id.as_deref() == app_id)
        {
            return Ok(Some(item));
        }
        let key = ReceiptKey {
            user_id: user_id.to_string(),
            app_id: app_id.map(str::to_string),
            id: id.to_string(),
        };
        Ok(self
            .receipt_items
            .lock()
            .expect("catalog lock")
            .get(&key)
            .cloned())
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        self.items.lock().expect("catalog lock").remove(id);
        self.receipt_items
            .lock()
            .expect("catalog lock")
            .retain(|key, _| key.id != id);
        Ok(())
    }

    async fn delete_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<(), AdapterError> {
        let mut items = self.receipt_items.lock().expect("catalog lock");
        if let Some(app_id) = app_id {
            items.remove(&ReceiptKey {
                user_id: user_id.to_string(),
                app_id: Some(app_id.to_string()),
                id: id.to_string(),
            });
        } else {
            items.retain(|key, _| key.user_id != user_id || key.id != id);
        }
        Ok(())
    }

    async fn list(&self) -> Result<Vec<CatalogItem>, AdapterError> {
        let mut result = self
            .items
            .lock()
            .expect("catalog lock")
            .values()
            .cloned()
            .collect::<Vec<_>>();
        result.extend(
            self.receipt_items
                .lock()
                .expect("catalog lock")
                .values()
                .cloned(),
        );
        Ok(result)
    }
}

/// Split comma-separated values, trim/lowercase tags, reject invalid input,
/// and deduplicate without silently dropping tags.
pub fn normalize_tags(raw_tags: &[String]) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    for raw in raw_tags {
        for value in raw.split(',') {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                continue;
            }
            let tag = trimmed.to_lowercase();
            if !valid_tag(&tag) {
                return Err(format!(
                    "Invalid tag: \"{trimmed}\". Tags must match {TAG_PATTERN_DESCRIPTION}."
                ));
            }
            if seen.insert(tag.clone()) {
                tags.push(tag);
            }
        }
    }
    if tags.len() > MAX_TAGS {
        return Err(format!("Too many tags: {} (max {MAX_TAGS}).", tags.len()));
    }
    Ok(tags)
}

fn valid_tag(tag: &str) -> bool {
    let mut chars = tag.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    tag.len() <= 128
        && chars.all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | ':' | '-')
        })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cursor {
    pub created_at: i64,
    pub id: String,
}

/// base64url(JSON [createdAtEpochSeconds, id]), matching the existing API.
pub fn encode_cursor(created_at: DateTime<Utc>, id: &str) -> String {
    let payload = serde_json::to_vec(&(created_at.timestamp(), id)).expect("cursor JSON");
    URL_SAFE_NO_PAD.encode(payload)
}

pub fn decode_cursor(value: &str) -> Result<Cursor, ()> {
    let bytes = URL_SAFE_NO_PAD.decode(value).or_else(|_| {
        let padded = if value.len() % 4 == 0 {
            value.to_string()
        } else {
            format!("{}{}", value, "=".repeat(4 - value.len() % 4))
        };
        URL_SAFE.decode(padded)
    });
    let bytes = bytes.map_err(|_| ())?;
    let (created_at, id): (i64, String) = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if created_at < 0 || created_at > 9_007_199_254_740_991 || id.is_empty() {
        return Err(());
    }
    Ok(Cursor { created_at, id })
}

pub fn before_cursor(item: &CatalogItem, cursor: &Cursor) -> bool {
    let timestamp = item.created_at.timestamp();
    timestamp < cursor.created_at
        || (timestamp == cursor.created_at && item.id.as_str() < cursor.id.as_str())
}

pub fn newest_first(items: &mut [CatalogItem]) {
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
}
