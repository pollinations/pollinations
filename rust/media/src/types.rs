use serde::{Deserialize, Serialize};

/// Identity returned by an authentication adapter. The adapter, not the HTTP
/// request, attests these fields; request parameters can never override them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthIdentity {
    pub key_type: String,
    pub name: Option<String>,
    pub key_id: Option<String>,
    pub user_id: Option<String>,
    pub app_id: Option<String>,
}

impl AuthIdentity {
    pub fn secret(user_id: impl Into<String>) -> Self {
        Self {
            key_type: "secret".to_string(),
            name: None,
            key_id: None,
            user_id: Some(user_id.into()),
            app_id: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaSource {
    Uploaded,
    Generated,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResponse {
    pub id: String,
    pub url: String,
    pub content_type: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItemResponse {
    pub id: String,
    pub url: String,
    pub content_type: String,
    pub size: Option<u64>,
    pub tags: Vec<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItemResponse {
    pub id: String,
    pub url: String,
    pub source: MediaSource,
    pub content_type: String,
    pub size: Option<u64>,
    pub tags: Vec<String>,
    pub created_at: String,
    pub name: Option<String>,
    pub model: Option<String>,
    pub can_delete: bool,
    pub stored_at: String,
    pub expires_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageResponse<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

pub type MediaPageResponse = PageResponse<MediaItemResponse>;
pub type LibraryPageResponse = PageResponse<LibraryItemResponse>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataResponse {
    pub id: String,
    pub content_type: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploaded_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteResponse {
    pub deleted: bool,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemovedResponse {
    pub removed: bool,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtendResponse {
    pub expires_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorResponse {
    pub error: String,
}
