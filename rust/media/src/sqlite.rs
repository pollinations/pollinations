use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sqlx::{
    sqlite::{SqlitePool, SqlitePoolOptions, SqliteRow},
    Row,
};

use crate::{
    adapters::{
        stage_metadata, AdapterError, ByteRange, ObjectMetadata, PutCondition, PutResult,
        StorageAdapter, StoredObject,
    },
    catalog::{CatalogAdapter, CatalogItem},
    types::MediaSource,
};

/// Disposable local schema. Connection never runs migrations implicitly;
/// callers explicitly initialize a local database.
pub const LOCAL_SCHEMA_STATEMENTS: &[&str] = &[
    "PRAGMA foreign_keys = ON",
    r#"CREATE TABLE IF NOT EXISTS media_catalog (
        recipient_user_id TEXT NOT NULL,
        recipient_app_id TEXT NOT NULL,
        id TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        item TEXT NOT NULL,
        PRIMARY KEY (source, id, recipient_user_id, recipient_app_id)
    )"#,
    "CREATE INDEX IF NOT EXISTS idx_media_catalog_recipient ON media_catalog(recipient_user_id, recipient_app_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_media_catalog_id ON media_catalog(id, source, created_at)",
    r#"CREATE TABLE IF NOT EXISTS media_object (
        id TEXT PRIMARY KEY,
        metadata TEXT NOT NULL,
        bytes BLOB NOT NULL
    )"#,
    r#"CREATE TABLE IF NOT EXISTS media_stage (
        stage_key TEXT PRIMARY KEY,
        bytes BLOB NOT NULL
    )"#,
];

fn adapter_error(error: impl std::fmt::Display) -> AdapterError {
    AdapterError(error.to_string())
}

async fn connect_pool(database_url: &str) -> Result<SqlitePool, AdapterError> {
    // A single connection keeps sqlite::memory: consistent and makes local
    // conditional writes deterministic without a production database.
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect(database_url)
        .await
        .map_err(adapter_error)
}

async fn initialize_pool(pool: &SqlitePool) -> Result<(), AdapterError> {
    for statement in LOCAL_SCHEMA_STATEMENTS {
        sqlx::query(statement)
            .execute(pool)
            .await
            .map_err(adapter_error)?;
    }
    Ok(())
}

fn source_name(source: MediaSource) -> &'static str {
    match source {
        MediaSource::Uploaded => "uploaded",
        MediaSource::Generated => "generated",
    }
}

// None and an empty app id must not collide in the composite key.
fn scope_app(app_id: Option<&str>) -> String {
    app_id.map_or_else(|| "owner".to_string(), |id| format!("app:{id}"))
}

fn catalog_item(row: &SqliteRow) -> Result<CatalogItem, AdapterError> {
    let item: String = row.try_get("item").map_err(adapter_error)?;
    serde_json::from_str(&item).map_err(adapter_error)
}

fn object_metadata(row: &SqliteRow) -> Result<ObjectMetadata, AdapterError> {
    let metadata: String = row.try_get("metadata").map_err(adapter_error)?;
    serde_json::from_str(&metadata).map_err(adapter_error)
}

fn stored_object(row: &SqliteRow) -> Result<StoredObject, AdapterError> {
    let metadata = object_metadata(row)?;
    let bytes: Vec<u8> = row.try_get("bytes").map_err(adapter_error)?;
    if metadata.size != bytes.len() as u64 {
        return Err(AdapterError("Stored object size mismatch".into()));
    }
    Ok(StoredObject { metadata, bytes })
}

/// SQLx/SQLite catalog persistence for local native development and tests.
/// The JSON payload preserves every CatalogItem field while indexed columns
/// support recipient lookups and maintenance scans. Production D1 remains a
/// separate adapter boundary.
#[derive(Clone)]
pub struct SqliteCatalog {
    pool: SqlitePool,
}

impl SqliteCatalog {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn connect(database_url: &str) -> Result<Self, AdapterError> {
        Ok(Self::new(connect_pool(database_url).await?))
    }

    pub async fn connect_local() -> Result<Self, AdapterError> {
        Self::connect("sqlite::memory:").await
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn initialize_local_schema(&self) -> Result<(), AdapterError> {
        initialize_pool(&self.pool).await
    }
}

#[async_trait]
impl CatalogAdapter for SqliteCatalog {
    async fn upsert(&self, item: CatalogItem) -> Result<(), AdapterError> {
        let id = item.id.clone();
        let recipient_user_id = item.owner_user_id.clone();
        let recipient_app_id = scope_app(item.app_key_id.as_deref());
        let source = source_name(item.source).to_string();
        let created_at = item.created_at.timestamp_millis();
        let item_json = serde_json::to_string(&item).map_err(adapter_error)?;
        let mut transaction = self.pool.begin().await.map_err(adapter_error)?;

        if item.source == MediaSource::Uploaded {
            // Uploaded IDs have one current row, regardless of a changed app
            // scope. Generated rows instead remain independent per recipient.
            sqlx::query("DELETE FROM media_catalog WHERE source = 'uploaded' AND id = ?")
                .bind(&id)
                .execute(&mut *transaction)
                .await
                .map_err(adapter_error)?;
        }
        sqlx::query(
            r#"INSERT OR REPLACE INTO media_catalog
               (recipient_user_id, recipient_app_id, id, source, created_at, item)
               VALUES (?, ?, ?, ?, ?, ?)"#,
        )
        .bind(recipient_user_id)
        .bind(recipient_app_id)
        .bind(id)
        .bind(source)
        .bind(created_at)
        .bind(item_json)
        .execute(&mut *transaction)
        .await
        .map_err(adapter_error)?;
        transaction.commit().await.map_err(adapter_error)
    }

    async fn get(&self, id: &str) -> Result<Option<CatalogItem>, AdapterError> {
        let rows = sqlx::query("SELECT item FROM media_catalog WHERE id = ?")
            .bind(id)
            .fetch_all(&self.pool)
            .await
            .map_err(adapter_error)?;
        let mut uploaded = None;
        let mut generated = Vec::new();
        for row in rows {
            let item = catalog_item(&row)?;
            match item.source {
                MediaSource::Uploaded => {
                    if uploaded
                        .as_ref()
                        .is_none_or(|current: &CatalogItem| item.created_at > current.created_at)
                    {
                        uploaded = Some(item);
                    }
                }
                MediaSource::Generated => generated.push(item),
            }
        }
        if uploaded.is_some() {
            return Ok(uploaded);
        }
        generated.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| a.owner_user_id.cmp(&b.owner_user_id))
                .then_with(|| a.app_key_id.cmp(&b.app_key_id))
        });
        Ok(generated.into_iter().next())
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        sqlx::query("DELETE FROM media_catalog WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        Ok(())
    }

    async fn list(&self) -> Result<Vec<CatalogItem>, AdapterError> {
        let rows = sqlx::query("SELECT item FROM media_catalog")
            .fetch_all(&self.pool)
            .await
            .map_err(adapter_error)?;
        rows.iter().map(catalog_item).collect()
    }

    async fn get_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<Option<CatalogItem>, AdapterError> {
        let app_scope = scope_app(app_id);
        for source in ["uploaded", "generated"] {
            let row = sqlx::query(
                r#"SELECT item FROM media_catalog
                   WHERE source = ? AND recipient_user_id = ?
                     AND recipient_app_id = ? AND id = ?"#,
            )
            .bind(source)
            .bind(user_id)
            .bind(&app_scope)
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(adapter_error)?;
            if let Some(row) = row {
                return Ok(Some(catalog_item(&row)?));
            }
        }
        Ok(None)
    }

    async fn upsert_for_recipient(&self, item: CatalogItem) -> Result<(), AdapterError> {
        self.upsert(item).await
    }

    async fn delete_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
        id: &str,
    ) -> Result<(), AdapterError> {
        if let Some(app_id) = app_id {
            sqlx::query(
                r#"DELETE FROM media_catalog
                   WHERE source = 'generated' AND recipient_user_id = ?
                     AND recipient_app_id = ? AND id = ?"#,
            )
            .bind(user_id)
            .bind(scope_app(Some(app_id)))
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        } else {
            sqlx::query(
                r#"DELETE FROM media_catalog
                   WHERE source = 'generated' AND recipient_user_id = ? AND id = ?"#,
            )
            .bind(user_id)
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        }
        Ok(())
    }

    async fn list_for_recipient(
        &self,
        user_id: &str,
        app_id: Option<&str>,
    ) -> Result<Vec<CatalogItem>, AdapterError> {
        let rows = if let Some(app_id) = app_id {
            sqlx::query(
                r#"SELECT item FROM media_catalog
                   WHERE recipient_user_id = ? AND recipient_app_id = ?"#,
            )
            .bind(user_id)
            .bind(scope_app(Some(app_id)))
            .fetch_all(&self.pool)
            .await
            .map_err(adapter_error)?
        } else {
            sqlx::query("SELECT item FROM media_catalog WHERE recipient_user_id = ?")
                .bind(user_id)
                .fetch_all(&self.pool)
                .await
                .map_err(adapter_error)?
        };
        Ok(rows
            .iter()
            .map(catalog_item)
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|item| {
                item.owner_user_id == user_id
                    && app_id.is_none_or(|app_id| item.app_key_id.as_deref() == Some(app_id))
            })
            .collect())
    }
}

/// Local SQLx/SQLite object storage with the same contract as R2-backed
/// storage: conditional puts, ranges, version-checked TTL refreshes, listing,
/// and chunk-wise staged commits. No Cloudflare R2 type or binding is used.
#[derive(Clone)]
pub struct SqliteStorage {
    pool: SqlitePool,
}

impl SqliteStorage {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn connect(database_url: &str) -> Result<Self, AdapterError> {
        Ok(Self::new(connect_pool(database_url).await?))
    }

    pub async fn connect_local() -> Result<Self, AdapterError> {
        Self::connect("sqlite::memory:").await
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn initialize_local_schema(&self) -> Result<(), AdapterError> {
        initialize_pool(&self.pool).await
    }
}

#[async_trait]
impl StorageAdapter for SqliteStorage {
    async fn head(&self, id: &str) -> Result<Option<ObjectMetadata>, AdapterError> {
        let row = sqlx::query(
            "SELECT metadata, length(bytes) AS byte_len FROM media_object WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(adapter_error)?;
        if let Some(row) = row {
            let metadata = object_metadata(&row)?;
            let byte_len: i64 = row.try_get("byte_len").map_err(adapter_error)?;
            if byte_len < 0 || byte_len as u64 != metadata.size {
                return Err(AdapterError("Stored object size mismatch".into()));
            }
            return Ok(Some(metadata));
        }
        let row =
            sqlx::query("SELECT length(bytes) AS byte_len FROM media_stage WHERE stage_key = ?")
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .map_err(adapter_error)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let byte_len: i64 = row.try_get("byte_len").map_err(adapter_error)?;
        if byte_len < 0 {
            return Err(AdapterError("Stored stage size mismatch".into()));
        }
        Ok(Some(stage_metadata(id, byte_len as u64)))
    }

    async fn get(
        &self,
        id: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<StoredObject>, AdapterError> {
        let row = sqlx::query("SELECT metadata, bytes FROM media_object WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(adapter_error)?;
        let mut stored = if let Some(row) = row {
            stored_object(&row)?
        } else {
            let stage = sqlx::query("SELECT bytes FROM media_stage WHERE stage_key = ?")
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .map_err(adapter_error)?;
            let Some(stage) = stage else {
                return Ok(None);
            };
            let bytes: Vec<u8> = stage.try_get("bytes").map_err(adapter_error)?;
            StoredObject {
                metadata: stage_metadata(id, bytes.len() as u64),
                bytes,
            }
        };
        if let Some(range) = range {
            let end = range
                .offset
                .checked_add(range.length)
                .ok_or_else(|| AdapterError("range overflow".into()))?;
            if end > stored.metadata.size {
                return Ok(None);
            }
            let start = usize::try_from(range.offset)
                .map_err(|_| AdapterError("range offset is too large".into()))?;
            let end = usize::try_from(end)
                .map_err(|_| AdapterError("range length is too large".into()))?;
            stored.bytes = stored.bytes[start..end].to_vec();
        }
        Ok(Some(stored))
    }

    async fn put(
        &self,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        let id = object.metadata.id.clone();
        object.metadata.size = object.bytes.len() as u64;
        let metadata = serde_json::to_string(&object.metadata).map_err(adapter_error)?;
        let bytes = object.bytes;
        let mut transaction = self.pool.begin().await.map_err(adapter_error)?;
        if condition == PutCondition::IfAbsent {
            let existing = sqlx::query("SELECT 1 AS present FROM media_object WHERE id = ?")
                .bind(&id)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(adapter_error)?;
            if existing.is_some() {
                transaction.rollback().await.map_err(adapter_error)?;
                return Ok(PutResult::Conflict);
            }
        }
        sqlx::query("INSERT OR REPLACE INTO media_object (id, metadata, bytes) VALUES (?, ?, ?)")
            .bind(id)
            .bind(metadata)
            .bind(bytes)
            .execute(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        transaction.commit().await.map_err(adapter_error)?;
        Ok(PutResult::Stored)
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        sqlx::query("DELETE FROM media_object WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        Ok(())
    }

    async fn refresh_ttl(
        &self,
        id: &str,
        expected_uploaded_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool, AdapterError> {
        let mut transaction = self.pool.begin().await.map_err(adapter_error)?;
        let row = sqlx::query("SELECT metadata FROM media_object WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        let Some(row) = row else {
            transaction.rollback().await.map_err(adapter_error)?;
            return Ok(false);
        };
        let mut metadata = object_metadata(&row)?;
        if metadata.uploaded_at != expected_uploaded_at {
            transaction.rollback().await.map_err(adapter_error)?;
            return Ok(false);
        }
        metadata.uploaded_at = now;
        let metadata_json = serde_json::to_string(&metadata).map_err(adapter_error)?;
        let result = sqlx::query("UPDATE media_object SET metadata = ? WHERE id = ?")
            .bind(metadata_json)
            .bind(id)
            .execute(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        transaction.commit().await.map_err(adapter_error)?;
        Ok(result.rows_affected() == 1)
    }

    async fn list(&self, prefix: &str, limit: usize) -> Result<Vec<ObjectMetadata>, AdapterError> {
        let rows = sqlx::query("SELECT metadata FROM media_object")
            .fetch_all(&self.pool)
            .await
            .map_err(adapter_error)?;
        let mut metadata = rows
            .iter()
            .map(object_metadata)
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|item| item.id.starts_with(prefix))
            .collect::<Vec<_>>();
        metadata.sort_by(|a, b| a.id.cmp(&b.id));
        metadata.truncate(limit);
        Ok(metadata)
    }

    async fn create_stage(&self, key: &str) -> Result<(), AdapterError> {
        let mut transaction = self.pool.begin().await.map_err(adapter_error)?;
        let stage = sqlx::query("SELECT 1 AS present FROM media_stage WHERE stage_key = ?")
            .bind(key)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        let object = sqlx::query("SELECT 1 AS present FROM media_object WHERE id = ?")
            .bind(key)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        if stage.is_some() || object.is_some() {
            transaction.rollback().await.map_err(adapter_error)?;
            return Err(AdapterError("Staged upload already exists".into()));
        }
        sqlx::query("INSERT INTO media_stage (stage_key, bytes) VALUES (?, ?)")
            .bind(key)
            .bind(Vec::<u8>::new())
            .execute(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        transaction.commit().await.map_err(adapter_error)
    }

    async fn write_stage(&self, key: &str, bytes: &[u8]) -> Result<(), AdapterError> {
        let result = sqlx::query("UPDATE media_stage SET bytes = bytes || ? WHERE stage_key = ?")
            .bind(bytes)
            .bind(key)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        if result.rows_affected() == 0 {
            return Err(AdapterError("Staged upload disappeared".into()));
        }
        Ok(())
    }

    async fn finish_stage(&self, key: &str) -> Result<(), AdapterError> {
        let row = sqlx::query("SELECT 1 AS present FROM media_stage WHERE stage_key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await
            .map_err(adapter_error)?;
        if row.is_some() {
            Ok(())
        } else {
            Err(AdapterError("Staged upload disappeared".into()))
        }
    }

    async fn commit_stage(
        &self,
        temporary_key: &str,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        let final_id = object.metadata.id.clone();
        let mut transaction = self.pool.begin().await.map_err(adapter_error)?;
        if condition == PutCondition::IfAbsent {
            let existing = sqlx::query("SELECT 1 AS present FROM media_object WHERE id = ?")
                .bind(&final_id)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(adapter_error)?;
            if existing.is_some() {
                transaction.rollback().await.map_err(adapter_error)?;
                return Ok(PutResult::Conflict);
            }
        }
        let row = sqlx::query("SELECT bytes FROM media_stage WHERE stage_key = ?")
            .bind(temporary_key)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        let Some(row) = row else {
            return Err(AdapterError("Staged upload disappeared".into()));
        };
        let bytes: Vec<u8> = row.try_get("bytes").map_err(adapter_error)?;
        object.metadata.size = bytes.len() as u64;
        object.bytes = bytes;
        let metadata = serde_json::to_string(&object.metadata).map_err(adapter_error)?;
        sqlx::query("INSERT OR REPLACE INTO media_object (id, metadata, bytes) VALUES (?, ?, ?)")
            .bind(final_id)
            .bind(metadata)
            .bind(object.bytes)
            .execute(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        sqlx::query("DELETE FROM media_stage WHERE stage_key = ?")
            .bind(temporary_key)
            .execute(&mut *transaction)
            .await
            .map_err(adapter_error)?;
        transaction.commit().await.map_err(adapter_error)?;
        Ok(PutResult::Stored)
    }

    async fn abort_stage(&self, key: &str) -> Result<(), AdapterError> {
        sqlx::query("DELETE FROM media_stage WHERE stage_key = ?")
            .bind(key)
            .execute(&self.pool)
            .await
            .map_err(adapter_error)?;
        Ok(())
    }
}
