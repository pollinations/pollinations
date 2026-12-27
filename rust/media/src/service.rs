use std::sync::Arc;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    adapters::{
        AdapterError, AuthAdapter, ByteRange, ObjectMetadata, PrivacyAdapter, PrivacyOptions,
        PutCondition, PutResult, RateLimitAdapter, StorageAdapter, StoredObject,
    },
    catalog::{
        before_cursor, encode_cursor, newest_first, normalize_tags, CatalogAdapter, CatalogItem,
        Cursor, DEFAULT_LIMIT, LIBRARY_PAGE_SIZE, MAX_LIMIT,
    },
    key_guessing::KeyGuessingCacheAdapter,
    maintenance::{defer_upload_record, drop_upload_marker, record_upload},
    receipts::{ReceiptAdapter, ReceiptSynchronizer, SyncReport},
    types::{
        AuthIdentity, DeleteResponse, ExtendResponse, LibraryItemResponse, LibraryPageResponse,
        MediaItemResponse, MediaPageResponse, MediaSource, MetadataResponse, RemovedResponse,
        UploadResponse,
    },
};

pub const IMMUTABLE_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
pub const DELETABLE_CACHE_CONTROL: &str = "private, max-age=86400";
pub const UNCACHED_CACHE_CONTROL: &str = "no-store";
pub const PREPAID_KEY_REFUSAL: &str = "x402 prepaid keys can only generate text, images, audio and video through gen.pollinations.ai. Sign in at https://enter.pollinations.ai and create a key there for media uploads, MCP servers, Realtime and account features.";

#[derive(Clone, Debug)]
pub struct ServiceConfig {
    pub max_file_size: u64,
    pub max_json_size: u64,
    pub max_privacy_image_size: u64,
    pub retention: Duration,
    pub refresh_age: Duration,
}

impl Default for ServiceConfig {
    fn default() -> Self {
        Self {
            max_file_size: 400 * 1024 * 1024,
            max_json_size: 25 * 1024 * 1024,
            max_privacy_image_size: 32 * 1024 * 1024,
            retention: Duration::days(30),
            refresh_age: Duration::days(15),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaError {
    BadRequest(String),
    PayloadTooLarge(u64),
    Conflict(String),
    NotFound,
    Forbidden(String),
    Unauthorized(String),
    Internal(String),
}

impl std::fmt::Display for MediaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRequest(message)
            | Self::Conflict(message)
            | Self::Forbidden(message)
            | Self::Unauthorized(message)
            | Self::Internal(message) => f.write_str(message),
            Self::PayloadTooLarge(max) => {
                write!(f, "File too large. Max size: {}MB", max / 1024 / 1024)
            }
            Self::NotFound => f.write_str("Media item not found"),
        }
    }
}

impl std::error::Error for MediaError {}

#[derive(Clone, Debug)]
pub struct UploadInput {
    pub requested_id: Option<String>,
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub name: Option<String>,
    pub tags: Vec<String>,
    pub privacy: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedFile {
    pub temporary_key: String,
    pub size: u64,
    pub sha256: String,
    pub head: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct StagedUploadInput {
    pub file: StagedFile,
    pub requested_id: Option<String>,
    pub content_type: String,
    pub name: Option<String>,
    pub tags: Vec<String>,
    pub privacy: bool,
}

enum UploadBody {
    Buffered(Vec<u8>),
    Staged(StagedFile),
}

impl UploadBody {
    fn size(&self) -> u64 {
        match self {
            Self::Buffered(bytes) => bytes.len() as u64,
            Self::Staged(file) => file.size,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadOutput {
    pub response: UploadResponse,
    pub privacy_applied: bool,
    pub publication_pending: bool,
}

#[derive(Clone, Debug)]
pub struct RetrievedMedia {
    pub status: u16,
    pub metadata: ObjectMetadata,
    pub body: Vec<u8>,
    pub content_range: Option<String>,
    pub content_length: u64,
}

#[derive(Clone, Debug)]
pub struct MetadataLookup {
    pub response: MetadataResponse,
    pub metadata: ObjectMetadata,
}

#[derive(Clone, Debug, Default)]
pub struct LibraryOptions {
    pub limit: usize,
    pub cursor: Option<Cursor>,
    pub q: Option<String>,
    pub source: Option<MediaSource>,
    pub media_type: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RangeSelection {
    Ignore,
    Unsatisfiable,
    Range(ByteRange),
}

#[derive(Clone)]
pub struct MediaService {
    pub storage: Arc<dyn StorageAdapter>,
    pub auth: Arc<dyn AuthAdapter>,
    pub catalog: Arc<dyn CatalogAdapter>,
    pub privacy: Option<Arc<dyn PrivacyAdapter>>,
    pub rate_limit: Option<Arc<dyn RateLimitAdapter>>,
    pub key_guessing: Option<Arc<dyn KeyGuessingCacheAdapter>>,
    pub receipts: Option<Arc<dyn ReceiptAdapter>>,
    pub config: ServiceConfig,
    pub origin: String,
}

impl MediaService {
    pub fn new(
        storage: Arc<dyn StorageAdapter>,
        auth: Arc<dyn AuthAdapter>,
        catalog: Arc<dyn CatalogAdapter>,
        config: ServiceConfig,
    ) -> Self {
        Self {
            storage,
            auth,
            catalog,
            privacy: None,
            rate_limit: None,
            key_guessing: None,
            receipts: None,
            config,
            origin: "https://media.pollinations.ai".to_string(),
        }
    }

    pub fn with_privacy(mut self, privacy: Arc<dyn PrivacyAdapter>) -> Self {
        self.privacy = Some(privacy);
        self
    }

    pub fn with_rate_limit(mut self, rate_limit: Arc<dyn RateLimitAdapter>) -> Self {
        self.rate_limit = Some(rate_limit);
        self
    }

    pub fn with_key_guessing(mut self, key_guessing: Arc<dyn KeyGuessingCacheAdapter>) -> Self {
        self.key_guessing = Some(key_guessing);
        self
    }

    pub fn with_receipts(mut self, receipts: Arc<dyn ReceiptAdapter>) -> Self {
        self.receipts = Some(receipts);
        self
    }

    pub fn with_origin(mut self, origin: impl Into<String>) -> Self {
        self.origin = origin.into();
        self
    }

    pub fn media_url(&self, id: &str) -> String {
        format!("{}/{}", self.origin.trim_end_matches('/'), id)
    }

    pub async fn upload(
        &self,
        auth: &AuthIdentity,
        input: UploadInput,
    ) -> Result<UploadOutput, MediaError> {
        let UploadInput {
            requested_id,
            bytes,
            content_type,
            name,
            tags,
            privacy,
        } = input;
        self.upload_inner(
            auth,
            requested_id,
            UploadBody::Buffered(bytes),
            content_type,
            name,
            tags,
            privacy,
        )
        .await
    }

    pub async fn upload_staged(
        &self,
        auth: &AuthIdentity,
        input: StagedUploadInput,
    ) -> Result<UploadOutput, MediaError> {
        let StagedUploadInput {
            file,
            requested_id,
            content_type,
            name,
            tags,
            privacy,
        } = input;
        let temporary_key = file.temporary_key.clone();
        let result = self
            .upload_inner(
                auth,
                requested_id,
                UploadBody::Staged(file),
                content_type,
                name,
                tags,
                privacy,
            )
            .await;
        if result.is_err() {
            let _ = self.storage.abort_stage(&temporary_key).await;
        }
        result
    }

    async fn upload_inner(
        &self,
        auth: &AuthIdentity,
        requested_id: Option<String>,
        mut body: UploadBody,
        content_type: String,
        name: Option<String>,
        raw_tags: Vec<String>,
        privacy: bool,
    ) -> Result<UploadOutput, MediaError> {
        let user_id = self.upload_owner(auth)?;
        let input_size = body.size();
        if input_size == 0 {
            return Err(MediaError::BadRequest("Empty file".to_string()));
        }
        if input_size > self.config.max_file_size {
            return Err(MediaError::PayloadTooLarge(self.config.max_file_size));
        }
        if let Some(requested) = requested_id.as_deref() {
            if !valid_custom_id(requested) {
                return Err(MediaError::BadRequest(
                    "id must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens (max 128 characters)".to_string(),
                ));
            }
        }
        let tags = normalize_tags(&raw_tags).map_err(MediaError::BadRequest)?;

        let privacy_applied = if privacy && is_image(&content_type) {
            if input_size > self.config.max_privacy_image_size {
                return Err(MediaError::PayloadTooLarge(
                    self.config.max_privacy_image_size,
                ));
            }
            let privacy_adapter = self.privacy.as_ref().ok_or_else(|| {
                MediaError::BadRequest("Unable to process image metadata".to_string())
            })?;
            let original = match &body {
                UploadBody::Buffered(bytes) => bytes.clone(),
                UploadBody::Staged(file) => {
                    self.storage
                        .get(&file.temporary_key, None)
                        .await
                        .map_err(adapter_internal)?
                        .ok_or_else(|| MediaError::BadRequest("Missing upload bytes".to_string()))?
                        .bytes
                }
            };
            let cleaned = privacy_adapter
                .strip_metadata_with_options(&content_type, &original, PrivacyOptions::default())
                .await
                .map_err(|_| {
                    MediaError::BadRequest("Unable to process image metadata".to_string())
                })?;
            if cleaned.is_empty() {
                return Err(MediaError::BadRequest("Empty file".to_string()));
            }
            if let UploadBody::Staged(file) = &body {
                self.storage
                    .abort_stage(&file.temporary_key)
                    .await
                    .map_err(adapter_internal)?;
            }
            body = UploadBody::Buffered(cleaned);
            true
        } else {
            false
        };
        let file_size = body.size();
        if file_size > self.config.max_file_size {
            return Err(MediaError::PayloadTooLarge(self.config.max_file_size));
        }

        let now = Utc::now();
        let stored_at = iso_time(now);
        let id = match requested_id.as_deref() {
            Some(requested) => namespaced_id(&user_id, requested),
            None => Uuid::new_v4().to_string(),
        };

        // A published custom ID remains reserved even when its blob has
        // expired. An untagged stale row may be replaced by a new upload.
        if requested_id.is_some() {
            if let Some(existing) = self.catalog.get(&id).await.map_err(adapter_internal)? {
                if !existing.tags.is_empty() {
                    return Err(MediaError::Conflict("Media ID already exists".to_string()));
                }
            }
        }

        let cache_control = if !tags.is_empty() || requested_id.is_some() {
            UNCACHED_CACHE_CONTROL
        } else {
            DELETABLE_CACHE_CONTROL
        };
        let content_type = if content_type.is_empty() {
            "application/octet-stream".to_string()
        } else {
            content_type
        };
        let original_name = stored_file_name(name.as_deref());
        let metadata = ObjectMetadata {
            id: id.clone(),
            content_type: content_type.clone(),
            cache_control: cache_control.to_string(),
            size: file_size,
            uploaded_at: now,
            stored_at: Some(stored_at.clone()),
            original_name: original_name.clone(),
            owner_user_id: Some(user_id.clone()),
            app_key_id: auth.app_id.clone(),
            key_type: Some(auth.key_type.clone()),
            key_id: auth.key_id.clone(),
            uploaded_by: Some(auth.name.clone().unwrap_or_else(|| "unknown".to_string())),
            extra_headers: Default::default(),
        };
        let item = CatalogItem {
            id: id.clone(),
            owner_user_id: user_id,
            app_key_id: auth.app_id.clone(),
            content_type: content_type.clone(),
            name: original_name,
            size: Some(file_size),
            stored_at: Some(stored_at),
            created_at: now,
            tags: tags.clone(),
            source: MediaSource::Uploaded,
            model: None,
            expires_at: if tags.is_empty() {
                Some(now + self.config.retention)
            } else {
                None
            },
        };
        let marker = defer_upload_record(self.storage.as_ref(), &item, true)
            .await
            .map_err(adapter_internal)?;
        let put_result = match body {
            UploadBody::Buffered(bytes) => {
                self.storage
                    .put(StoredObject { metadata, bytes }, PutCondition::IfAbsent)
                    .await
            }
            UploadBody::Staged(file) => {
                self.storage
                    .commit_stage(
                        &file.temporary_key,
                        StoredObject {
                            metadata,
                            bytes: Vec::new(),
                        },
                        PutCondition::IfAbsent,
                    )
                    .await
            }
        };
        match put_result {
            Ok(PutResult::Stored) => {}
            Ok(PutResult::Conflict) => {
                drop_upload_marker(self.storage.as_ref(), &marker).await;
                return Err(MediaError::Conflict("Media ID already exists".to_string()));
            }
            Err(error) => return Err(adapter_internal(error)),
        }

        let indexed = record_upload(self.storage.as_ref(), self.catalog.as_ref(), &item).await;
        drop_upload_marker(self.storage.as_ref(), &marker).await;
        let publication_pending = !indexed && !tags.is_empty();

        Ok(UploadOutput {
            response: UploadResponse {
                id: id.clone(),
                url: self.media_url(&id),
                content_type,
                size: file_size,
                tags: (!tags.is_empty()).then_some(tags),
            },
            privacy_applied,
            publication_pending,
        })
    }

    pub async fn retrieve(
        &self,
        id: &str,
        method: &str,
        range_header: Option<&str>,
        download: bool,
    ) -> Result<Option<RetrievedMedia>, MediaError> {
        if id.contains('/') {
            return Ok(None);
        }
        let is_head = method.eq_ignore_ascii_case("HEAD");
        let now = Utc::now();
        let renew = !download && !id.starts_with("i_");

        if !is_head {
            if let Some(header) = range_header {
                let metadata = self.storage.head(id).await.map_err(adapter_internal)?;
                let Some(metadata) = metadata else {
                    return Ok(None);
                };
                if self.expired(&metadata, now) {
                    return Ok(None);
                }
                match requested_byte_range(Some(header), metadata.size) {
                    RangeSelection::Unsatisfiable => {
                        return Ok(Some(RetrievedMedia {
                            status: 416,
                            content_range: Some(format!("bytes */{}", metadata.size)),
                            content_length: 0,
                            metadata,
                            body: Vec::new(),
                        }));
                    }
                    RangeSelection::Range(range) => {
                        let object = self
                            .storage
                            .get(id, Some(range))
                            .await
                            .map_err(adapter_internal)?;
                        let Some(object) = object else {
                            return Ok(None);
                        };
                        if renew && range.offset == 0 && self.aged(&metadata, now) {
                            self.refresh_if_current(id, &metadata, now).await;
                        }
                        let end = range.offset + range.length - 1;
                        return Ok(Some(RetrievedMedia {
                            status: 206,
                            content_range: Some(format!(
                                "bytes {}-{}/{}",
                                range.offset, end, metadata.size
                            )),
                            content_length: range.length,
                            metadata,
                            body: object.bytes,
                        }));
                    }
                    RangeSelection::Ignore => {}
                }
            }
        }

        let object = if is_head {
            let metadata = self.storage.head(id).await.map_err(adapter_internal)?;
            metadata.map(|metadata| StoredObject {
                metadata,
                bytes: Vec::new(),
            })
        } else {
            self.storage.get(id, None).await.map_err(adapter_internal)?
        };
        let Some(object) = object else {
            return Ok(None);
        };
        if self.expired(&object.metadata, now) {
            return Ok(None);
        }
        let metadata = object.metadata.clone();
        if !is_head && renew && self.aged(&metadata, now) {
            self.refresh_if_current(id, &metadata, now).await;
        }
        Ok(Some(RetrievedMedia {
            status: 200,
            content_range: None,
            content_length: metadata.size,
            metadata,
            body: if is_head { Vec::new() } else { object.bytes },
        }))
    }

    pub async fn metadata(&self, id: &str) -> Result<Option<MetadataLookup>, MediaError> {
        if id.contains('/') {
            return Ok(None);
        }
        let Some(metadata) = self.storage.head(id).await.map_err(adapter_internal)? else {
            return Ok(None);
        };
        if self.expired(&metadata, Utc::now()) {
            return Ok(None);
        }
        Ok(Some(MetadataLookup {
            response: MetadataResponse {
                id: id.to_string(),
                content_type: metadata.content_type.clone(),
                size: metadata.size,
                uploaded_at: metadata.stored_at.clone(),
            },
            metadata,
        }))
    }

    pub async fn gallery(
        &self,
        tag: &str,
        limit: usize,
        cursor: Option<Cursor>,
    ) -> Result<MediaPageResponse, MediaError> {
        let tag = tag.trim().to_lowercase();
        if tag.is_empty() {
            return Err(MediaError::BadRequest(
                "Invalid query (tag): must not be empty".to_string(),
            ));
        }
        let limit = limit.clamp(1, MAX_LIMIT);
        let mut items = self
            .catalog
            .list()
            .await
            .map_err(adapter_internal)?
            .into_iter()
            .filter(|item| item.source == MediaSource::Uploaded && item.tags.contains(&tag))
            .collect::<Vec<_>>();
        if let Some(cursor) = cursor.as_ref() {
            items.retain(|item| before_cursor(item, cursor));
        }
        newest_first(&mut items);
        let has_more = items.len() > limit;
        items.truncate(limit);
        let next_cursor = if has_more {
            items
                .last()
                .map(|item| encode_cursor(item.created_at, &item.id))
        } else {
            None
        };
        let items = items
            .into_iter()
            .map(|item| MediaItemResponse {
                id: item.id.clone(),
                url: self.media_url(&item.id),
                content_type: item.content_type,
                size: item.size,
                tags: item.tags,
                created_at: iso_time(item.created_at),
            })
            .collect();
        Ok(MediaPageResponse {
            items,
            next_cursor,
            has_more,
        })
    }

    pub async fn library(
        &self,
        auth: &AuthIdentity,
        options: LibraryOptions,
    ) -> Result<LibraryPageResponse, MediaError> {
        let user_id = self.owner(auth)?;
        let limit = if options.limit == 0 {
            DEFAULT_LIMIT
        } else {
            options.limit.min(LIBRARY_PAGE_SIZE)
        };
        let query = options.q.as_deref().map(str::trim).map(str::to_lowercase);
        let mut entries = Vec::new();
        for item in self
            .catalog
            .list_for_recipient(&user_id, auth.app_id.as_deref())
            .await
            .map_err(adapter_internal)?
        {
            if item.owner_user_id != user_id {
                continue;
            }
            if let Some(app_id) = auth.app_id.as_deref() {
                if item.app_key_id.as_deref() != Some(app_id) {
                    continue;
                }
            }
            if options.source.is_some_and(|source| source != item.source) {
                continue;
            }
            if !matches_library_query(&item, query.as_deref(), options.media_type.as_deref()) {
                continue;
            }
            let Some(metadata) = self
                .storage
                .head(&item.id)
                .await
                .map_err(adapter_internal)?
            else {
                continue;
            };
            if self.expired(&metadata, Utc::now()) {
                continue;
            }
            if item.stored_at.is_some() && item.stored_at != metadata.stored_at {
                continue;
            }
            let Some(stored_at) = metadata.stored_at.clone().or(item.stored_at.clone()) else {
                continue;
            };
            let storage_expiry = metadata.uploaded_at + self.retention_for(&item.id);
            let expires_at = if item.source == MediaSource::Generated {
                if metadata.key_type.as_deref() != Some("generation") {
                    continue;
                }
                item.expires_at
                    .unwrap_or(storage_expiry)
                    .min(storage_expiry)
            } else {
                storage_expiry
            };
            if expires_at <= Utc::now() {
                continue;
            }
            let model = if item.source == MediaSource::Generated {
                metadata
                    .extra_headers
                    .get("x-model-used")
                    .cloned()
                    .or(item.model.clone())
            } else {
                None
            };
            let name = if item.source == MediaSource::Uploaded {
                metadata
                    .original_name
                    .clone()
                    .or(item.name.clone())
                    .filter(|name| !name.is_empty())
            } else {
                None
            };
            let created_at = item.created_at;
            let response = LibraryItemResponse {
                id: item.id.clone(),
                url: self.media_url(&item.id),
                source: item.source,
                content_type: if metadata.content_type.is_empty() {
                    "application/octet-stream".to_string()
                } else {
                    metadata.content_type.clone()
                },
                size: Some(metadata.size),
                tags: if item.source == MediaSource::Uploaded {
                    item.tags.clone()
                } else {
                    Vec::new()
                },
                created_at: iso_time(created_at),
                name,
                model,
                can_delete: item.source == MediaSource::Uploaded,
                stored_at,
                expires_at: iso_time(expires_at),
            };
            entries.push((created_at, item.id.clone(), response));
        }
        entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        if let Some(cursor) = options.cursor.as_ref() {
            entries.retain(|(created_at, id, _)| {
                created_at.timestamp() < cursor.created_at
                    || (created_at.timestamp() == cursor.created_at
                        && id.as_str() < cursor.id.as_str())
            });
        }
        let has_more = entries.len() > limit;
        entries.truncate(limit);
        let next_cursor = if has_more {
            entries
                .last()
                .map(|(created_at, id, _)| encode_cursor(*created_at, id))
        } else {
            None
        };
        Ok(LibraryPageResponse {
            items: entries.into_iter().map(|(_, _, item)| item).collect(),
            next_cursor,
            has_more,
        })
    }

    pub async fn sync_generated_receipts(
        &self,
        auth: &AuthIdentity,
    ) -> Result<SyncReport, MediaError> {
        let user_id = self.owner(auth)?;
        let receipts = self
            .receipts
            .as_ref()
            .ok_or_else(|| MediaError::Internal("Receipt adapter unavailable".to_string()))?;
        ReceiptSynchronizer::new(
            self.storage.clone(),
            self.catalog.clone(),
            self.config.retention,
        )
        .sync(
            receipts.as_ref(),
            &user_id,
            auth.app_id.as_deref(),
            Utc::now(),
        )
        .await
        .map_err(adapter_internal)
    }

    pub async fn delete_upload(
        &self,
        auth: &AuthIdentity,
        id: &str,
    ) -> Result<DeleteResponse, MediaError> {
        let _ = self.owner(auth)?;
        let item = self.catalog.get(id).await.map_err(adapter_internal)?;
        let Some(item) = item else {
            return Err(MediaError::NotFound);
        };
        if item.source != MediaSource::Uploaded {
            return Err(MediaError::NotFound);
        }
        self.authorize_item(auth, &item)?;
        if id.starts_with("u_") {
            if let Some(metadata) = self.storage.head(id).await.map_err(adapter_internal)? {
                if item.stored_at.is_some() && item.stored_at != metadata.stored_at {
                    return Err(MediaError::NotFound);
                }
            }
        }
        self.storage.delete(id).await.map_err(adapter_internal)?;
        self.catalog.delete(id).await.map_err(adapter_internal)?;
        Ok(DeleteResponse {
            deleted: true,
            id: id.to_string(),
        })
    }

    pub async fn remove_from_library(
        &self,
        auth: &AuthIdentity,
        id: &str,
    ) -> Result<RemovedResponse, MediaError> {
        let user_id = self.owner(auth)?;
        let item = self
            .catalog
            .list_for_recipient(&user_id, auth.app_id.as_deref())
            .await
            .map_err(adapter_internal)?
            .into_iter()
            .filter(|item| item.id == id)
            .max_by(|a, b| a.created_at.cmp(&b.created_at));
        let Some(item) = item else {
            return Err(MediaError::NotFound);
        };
        if item.source != MediaSource::Generated {
            return Err(MediaError::NotFound);
        }
        self.authorize_item(auth, &item)?;
        if let Some(receipts) = self.receipts.as_ref() {
            receipts
                .remove(&user_id, auth.app_id.as_deref(), id)
                .await
                .map_err(adapter_internal)?;
        }
        self.catalog
            .delete_for_recipient(&user_id, auth.app_id.as_deref(), id)
            .await
            .map_err(adapter_internal)?;
        Ok(RemovedResponse {
            removed: true,
            id: id.to_string(),
        })
    }

    pub async fn extend(
        &self,
        auth: &AuthIdentity,
        id: &str,
        stored_at: &str,
    ) -> Result<ExtendResponse, MediaError> {
        let user_id = self.owner(auth)?;
        let item = self
            .catalog
            .list_for_recipient(&user_id, auth.app_id.as_deref())
            .await
            .map_err(adapter_internal)?
            .into_iter()
            .filter(|item| item.id == id)
            .max_by(|a, b| a.created_at.cmp(&b.created_at));
        let Some(mut item) = item else {
            return Err(MediaError::NotFound);
        };
        self.authorize_item(auth, &item)?;
        if item.stored_at.as_deref() != Some(stored_at) {
            return Err(MediaError::NotFound);
        }
        let mut metadata = self.storage.head(id).await.map_err(adapter_internal)?;
        let Some(current) = metadata.as_mut() else {
            return Err(MediaError::NotFound);
        };
        if current.stored_at.as_deref() != Some(stored_at) || self.expired(current, Utc::now()) {
            return Err(MediaError::NotFound);
        }
        let now = Utc::now();
        if self.aged(current, now) {
            if !self
                .storage
                .refresh_ttl(id, current.uploaded_at, now)
                .await
                .map_err(adapter_internal)?
            {
                return Err(MediaError::NotFound);
            }
            metadata = self.storage.head(id).await.map_err(adapter_internal)?;
            let Some(refreshed) = metadata.as_ref() else {
                return Err(MediaError::NotFound);
            };
            if refreshed.stored_at.as_deref() != Some(stored_at) {
                return Err(MediaError::NotFound);
            }
        }
        let current = metadata.as_ref().ok_or(MediaError::NotFound)?;
        let expires_at = current.uploaded_at + self.retention_for(id);
        if item.source == MediaSource::Generated {
            item.expires_at = Some(expires_at);
            self.catalog
                .upsert_for_recipient(item)
                .await
                .map_err(adapter_internal)?;
        }
        Ok(ExtendResponse {
            expires_at: iso_time(expires_at),
        })
    }

    fn upload_owner(&self, auth: &AuthIdentity) -> Result<String, MediaError> {
        if auth.key_type != "secret" {
            return Err(MediaError::Forbidden(
                "Uploading media requires a secret (sk_) API key".to_string(),
            ));
        }
        auth.user_id
            .clone()
            .ok_or_else(|| MediaError::Forbidden(PREPAID_KEY_REFUSAL.to_string()))
    }

    fn owner(&self, auth: &AuthIdentity) -> Result<String, MediaError> {
        if auth.key_type != "secret" {
            return Err(MediaError::Forbidden(
                "A user-owned secret (sk_) API key is required".to_string(),
            ));
        }
        auth.user_id
            .clone()
            .ok_or_else(|| MediaError::Forbidden(PREPAID_KEY_REFUSAL.to_string()))
    }

    fn authorize_item(&self, auth: &AuthIdentity, item: &CatalogItem) -> Result<(), MediaError> {
        let user_id = self.owner(auth)?;
        if item.owner_user_id != user_id {
            return Err(MediaError::Forbidden(
                "You do not own this media item".to_string(),
            ));
        }
        if let Some(app_id) = auth.app_id.as_deref() {
            if item.app_key_id.as_deref() != Some(app_id) {
                return Err(MediaError::Forbidden(
                    "This media item was uploaded by another app".to_string(),
                ));
            }
        }
        Ok(())
    }

    fn retention_for(&self, id: &str) -> Duration {
        if id.starts_with("i_") {
            Duration::days(2)
        } else {
            self.config.retention
        }
    }

    fn expired(&self, metadata: &ObjectMetadata, now: DateTime<Utc>) -> bool {
        now.signed_duration_since(metadata.uploaded_at) >= self.retention_for(&metadata.id)
    }

    fn aged(&self, metadata: &ObjectMetadata, now: DateTime<Utc>) -> bool {
        now.signed_duration_since(metadata.uploaded_at) >= self.config.refresh_age
    }

    async fn refresh_if_current(&self, id: &str, metadata: &ObjectMetadata, now: DateTime<Utc>) {
        let _ = self
            .storage
            .refresh_ttl(id, metadata.uploaded_at, now)
            .await;
    }
}

fn adapter_internal(error: AdapterError) -> MediaError {
    MediaError::Internal(error.0)
}

pub fn iso_time(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso_datetime(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|value| value.with_timezone(&Utc))
}

pub fn valid_custom_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    id.len() <= 128
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn namespaced_id(user_id: &str, requested: &str) -> String {
    let digest = Sha256::digest(user_id.as_bytes());
    let namespace = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("u_{namespace}_{requested}")
}

pub fn stored_file_name(name: Option<&str>) -> Option<String> {
    let name = name?;
    // R2 metadata is capped; count UTF-16 units for the first cut and Unicode
    // scalar values for the final cut so an emoji is never split.
    let mut utf16_units = 0;
    let mut prefix = String::new();
    for character in name.chars() {
        let width = character.len_utf16();
        if utf16_units + width > 506 {
            break;
        }
        utf16_units += width;
        prefix.push(character);
    }
    let stored = prefix.chars().take(253).collect::<String>();
    (!stored.is_empty()).then_some(stored)
}

pub fn is_image(content_type: &str) -> bool {
    content_type.to_lowercase().starts_with("image/")
}

pub fn requested_byte_range(header: Option<&str>, size: u64) -> RangeSelection {
    let Some(header) = header else {
        return RangeSelection::Ignore;
    };
    let header = header.trim();
    let Some(prefix) = header.get(..6) else {
        return RangeSelection::Ignore;
    };
    if !prefix.eq_ignore_ascii_case("bytes=") {
        return RangeSelection::Ignore;
    }
    let specification = &header[6..];
    if specification.contains(',') {
        return RangeSelection::Ignore;
    }
    let Some((start, end)) = specification.split_once('-') else {
        return RangeSelection::Ignore;
    };
    if start.is_empty() && end.is_empty() {
        return RangeSelection::Ignore;
    }
    if start.is_empty() {
        let Some(suffix) = parse_safe_number(end) else {
            return RangeSelection::Ignore;
        };
        if suffix == 0 || size == 0 {
            return RangeSelection::Unsatisfiable;
        }
        let length = suffix.min(size);
        return RangeSelection::Range(ByteRange {
            offset: size - length,
            length,
        });
    }
    let Some(start) = parse_safe_number(start) else {
        return RangeSelection::Ignore;
    };
    if start >= size {
        return RangeSelection::Unsatisfiable;
    }
    if end.is_empty() {
        return RangeSelection::Range(ByteRange {
            offset: start,
            length: size - start,
        });
    }
    let Some(end) = parse_safe_number(end) else {
        return RangeSelection::Ignore;
    };
    if end < start {
        return RangeSelection::Ignore;
    }
    RangeSelection::Range(ByteRange {
        offset: start,
        length: end.min(size - 1) - start + 1,
    })
}

fn parse_safe_number(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value
        .parse::<u64>()
        .ok()
        .filter(|number| *number <= 9_007_199_254_740_991)
}

fn matches_library_query(
    item: &CatalogItem,
    query: Option<&str>,
    media_type: Option<&str>,
) -> bool {
    if let Some(media_type) = media_type {
        let content_type = item.content_type.to_lowercase();
        let matches = match media_type {
            "other" => {
                !content_type.starts_with("image/")
                    && !content_type.starts_with("video/")
                    && !content_type.starts_with("audio/")
            }
            "image" | "video" | "audio" => content_type.starts_with(&format!("{media_type}/")),
            _ => true,
        };
        if !matches {
            return false;
        }
    }
    let Some(query) = query else {
        return true;
    };
    match item.source {
        MediaSource::Uploaded => {
            item.name
                .as_deref()
                .is_some_and(|name| name.to_lowercase().contains(query))
                || item.tags.iter().any(|tag| tag.contains(query))
        }
        MediaSource::Generated => item
            .model
            .as_deref()
            .is_some_and(|model| model.to_lowercase().contains(query)),
    }
}
