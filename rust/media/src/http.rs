use std::{collections::HashMap, time::Duration as StdDuration};

use axum::{
    body::{to_bytes, Body},
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD as BASE64, STANDARD_NO_PAD},
    Engine as _,
};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower_http::cors::{Any, CorsLayer};
use uuid::Uuid;

use crate::{
    adapters::{RateLimitDecision, StorageAdapter},
    catalog::{decode_cursor, DEFAULT_LIMIT, LIBRARY_PAGE_SIZE, MAX_LIMIT},
    key_guessing::{hash_api_key, KEY_GUESSING_BLOCK_SECONDS},
    service::{
        parse_iso_datetime, LibraryOptions, MediaError, MediaService, ServiceConfig, StagedFile,
        StagedUploadInput, UploadInput, DELETABLE_CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL,
        PREPAID_KEY_REFUSAL,
    },
    types::{AuthIdentity, ErrorResponse, MediaSource},
};

const API_KEY_REQUIRED: &str =
    "API key required. Pass via Authorization: Bearer <key> or ?key=<key>";
const INVALID_KEY: &str = "Invalid or expired API key";
const KEY_CHECK_UNAVAILABLE: &str = "API key check unavailable. Please retry.";
const SAFETY_HEADER: &str = "pollinations-safe";

pub fn router(service: MediaService) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            HeaderName::from_static("x-file-name"),
            header::CONTENT_DISPOSITION,
            HeaderName::from_static(SAFETY_HEADER),
        ])
        .expose_headers([
            HeaderName::from_static("x-content-id"),
            HeaderName::from_static("x-content-size"),
            HeaderName::from_static("x-safety-applied"),
            header::LINK,
            header::RETRY_AFTER,
        ]);

    Router::new()
        .route("/", get(service_info))
        .route("/openapi.json", get(openapi))
        .route("/upload", post(upload))
        .route("/media", get(gallery))
        .route("/media/mine", get(mine))
        .route("/media/mine/{id}", delete(remove_library))
        .route("/media/{id}/extend", post(extend))
        .route("/media/{id}", delete(delete_media))
        .route("/{id}/metadata", get(metadata))
        .route("/{id}", get(retrieve).head(retrieve))
        .with_state(service)
        .layer(cors)
}

async fn service_info() -> Json<Value> {
    Json(json!({
        "service": "media.pollinations.ai",
        "version": "1.0.0",
        "endpoints": {
            "upload": "POST /upload (requires API key; optional tags — tags publish to public galleries)",
            "retrieve": "GET /:id",
            "metadata": "GET /:id/metadata",
            "listMedia": "GET /media?tag=<tag> (public tag gallery; no auth)",
            "listMyMedia": "GET /media/mine (your uploads and generations; secret sk_ API key)",
            "deleteMedia": "DELETE /media/:id (owner's secret sk_ API key required)",
            "removeMyMedia": "DELETE /media/mine/:id (hide a generated file from your list; secret sk_ API key)",
            "docs": "GET /openapi.json"
        },
        "limits": {
            "maxFileSize": "400 MiB (multipart or raw upload); 25 MiB (JSON)"
        }
    }))
}

async fn openapi(State(service): State<MediaService>) -> Json<Value> {
    Json(crate::openapi::document(&service.origin))
}

#[derive(Default)]
struct Params {
    values: HashMap<String, Vec<String>>,
}

impl Params {
    fn parse(query: Option<&str>) -> Self {
        let mut values: HashMap<String, Vec<String>> = HashMap::new();
        for (key, value) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
            values
                .entry(key.into_owned())
                .or_default()
                .push(value.into_owned());
        }
        Self { values }
    }

    fn scalar(&self, key: &str) -> Result<Option<String>, String> {
        match self.values.get(key) {
            None => Ok(None),
            Some(values) if values.len() == 1 => Ok(Some(values[0].clone())),
            Some(_) => Err(format!("Invalid query ({key}): repeated values")),
        }
    }
}

struct Caller {
    identity: AuthIdentity,
    api_key: String,
}

async fn authenticate(
    service: &MediaService,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<Caller, Response> {
    let Some(api_key) = extract_api_key(headers, query) else {
        return Err(error(StatusCode::UNAUTHORIZED, API_KEY_REQUIRED));
    };
    let ip = headers
        .get("cf-connecting-ip")
        .and_then(|value| value.to_str().ok());
    let key_hash = (service.key_guessing.is_some() && ip.is_some()).then(|| hash_api_key(&api_key));

    if let (Some(cache), Some(ip), Some(hash)) =
        (service.key_guessing.as_ref(), ip, key_hash.as_deref())
    {
        if cache
            .address_blocked(ip)
            .await
            .map_err(|_| key_guessing_unavailable())?
        {
            return Err(key_guessing_blocked());
        }
        if cache
            .key_refused(ip, hash)
            .await
            .map_err(|_| key_guessing_unavailable())?
        {
            return Err(error(StatusCode::UNAUTHORIZED, INVALID_KEY));
        }
    }

    match service.auth.verify(&api_key).await {
        Ok(identity) => Ok(Caller { identity, api_key }),
        Err(crate::adapters::AuthError::Invalid) => {
            if let (Some(cache), Some(ip), Some(hash)) =
                (service.key_guessing.as_ref(), ip, key_hash.as_deref())
            {
                cache
                    .refuse_key(ip, hash)
                    .await
                    .map_err(|_| key_guessing_unavailable())?;
            }
            if let Some(ip) = ip {
                let decision = rate_limit_decision(
                    service,
                    &format!("invalid-key:{ip}"),
                    120,
                    StdDuration::from_secs(60),
                )
                .await?;
                if !decision.allowed {
                    if let Some(cache) = service.key_guessing.as_ref() {
                        cache
                            .block_address(ip)
                            .await
                            .map_err(|_| key_guessing_unavailable())?;
                    }
                }
            }
            Err(error(StatusCode::UNAUTHORIZED, INVALID_KEY))
        }
        Err(crate::adapters::AuthError::Unavailable) => Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            KEY_CHECK_UNAVAILABLE,
        )),
        Err(crate::adapters::AuthError::RateLimited { retry_after }) => {
            let mut response = error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many requests. Please slow down.",
            );
            set_header(
                response.headers_mut(),
                header::RETRY_AFTER.as_str(),
                &retry_after.to_string(),
            );
            Err(response)
        }
    }
}

fn key_guessing_unavailable() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, KEY_CHECK_UNAVAILABLE)
}

fn key_guessing_blocked() -> Response {
    let mut response = error(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many invalid API keys from this address. Retry in a minute.",
    );
    set_header(
        response.headers_mut(),
        header::RETRY_AFTER.as_str(),
        &KEY_GUESSING_BLOCK_SECONDS.to_string(),
    );
    response
}

fn require_owner(caller: &Caller, action: &str) -> Result<(), Response> {
    if caller.identity.key_type != "secret" || caller.api_key.starts_with("ag_") {
        return Err(error(
            StatusCode::FORBIDDEN,
            format!("{action} requires a secret (sk_) API key"),
        ));
    }
    if caller.identity.user_id.is_none() {
        return Err(error(StatusCode::FORBIDDEN, PREPAID_KEY_REFUSAL));
    }
    Ok(())
}

async fn rate_limit_decision(
    service: &MediaService,
    key: &str,
    limit: u32,
    window: StdDuration,
) -> Result<RateLimitDecision, Response> {
    let Some(limiter) = service.rate_limit.as_ref() else {
        return Ok(RateLimitDecision {
            allowed: true,
            retry_after: 0,
        });
    };
    limiter.check(key, limit, window).await.map_err(|_| {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Rate limit unavailable. Please retry.",
        )
    })
}

fn rate_limit_response(decision: RateLimitDecision) -> Response {
    let mut response = error(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many requests. Please slow down.",
    );
    set_header(
        response.headers_mut(),
        header::RETRY_AFTER.as_str(),
        &decision.retry_after.to_string(),
    );
    response
}

async fn check_rate_limit(
    service: &MediaService,
    key: &str,
    limit: u32,
    window: StdDuration,
) -> Result<(), Response> {
    let decision = rate_limit_decision(service, key, limit, window).await?;
    if decision.allowed {
        Ok(())
    } else {
        Err(rate_limit_response(decision))
    }
}

async fn check_library_rate_limit(service: &MediaService, user_id: &str) -> Result<(), Response> {
    if let Err(mut response) = check_rate_limit(
        service,
        &format!("library:{user_id}"),
        60,
        StdDuration::from_secs(60),
    )
    .await
    {
        set_header(
            response.headers_mut(),
            header::CACHE_CONTROL.as_str(),
            "private, no-store",
        );
        return Err(response);
    }
    Ok(())
}

fn extract_api_key(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    if let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let mut parts = value.split_whitespace();
        if parts
            .next()
            .is_some_and(|part| part.eq_ignore_ascii_case("bearer"))
        {
            if let (Some(key), None) = (parts.next(), parts.next()) {
                return Some(key.to_string());
            }
        }
    }
    if let Some(key) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        return Some(key.to_string());
    }
    let key = Params::parse(query).scalar("key").ok().flatten()?;
    if key.starts_with("ag_") || key.starts_with("st_") {
        None
    } else {
        Some(key)
    }
}

enum ParsedUpload {
    Buffered(UploadInput),
    Staged(StagedUploadInput),
}

async fn upload(State(service): State<MediaService>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let caller = match authenticate(&service, &parts.headers, parts.uri.query()).await {
        Ok(caller) => caller,
        Err(response) => return response,
    };
    if caller.identity.key_type != "secret" {
        return error(
            StatusCode::FORBIDDEN,
            "Uploading media requires a secret (sk_) API key",
        );
    }
    if caller.identity.user_id.is_none() {
        return error(StatusCode::FORBIDDEN, PREPAID_KEY_REFUSAL);
    }
    if let Err(response) = check_rate_limit(
        &service,
        &format!(
            "upload:{}",
            caller.identity.user_id.as_deref().unwrap_or_default()
        ),
        60,
        StdDuration::from_secs(60),
    )
    .await
    {
        return response;
    }

    let params = Params::parse(parts.uri.query());
    let privacy = match privacy_requested(&params, &parts.headers) {
        Ok(privacy) => privacy,
        Err(response) => return response,
    };
    let request_content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let essence = request_content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();

    let parsed = if essence == "application/json" {
        match parse_json_upload(body, &service.config).await {
            Ok(input) => ParsedUpload::Buffered(input),
            Err(response) => return response,
        }
    } else if essence == "multipart/form-data" {
        match parse_multipart_upload(
            body,
            &request_content_type,
            service.config.max_file_size,
            service.storage.as_ref(),
        )
        .await
        {
            Ok(input) => input,
            Err(response) => return response,
        }
    } else {
        match parse_raw_upload(
            parts.headers,
            body,
            &request_content_type,
            service.config.max_file_size,
        )
        .await
        {
            Ok(input) => ParsedUpload::Buffered(input),
            Err(response) => return response,
        }
    };

    let result = match parsed {
        ParsedUpload::Buffered(mut input) => {
            input.privacy = privacy;
            service.upload(&caller.identity, input).await
        }
        ParsedUpload::Staged(mut input) => {
            input.privacy = privacy;
            service.upload_staged(&caller.identity, input).await
        }
    };
    match result {
        Ok(output) => {
            let status = if output.publication_pending {
                StatusCode::ACCEPTED
            } else {
                StatusCode::OK
            };
            let mut response = (status, Json(output.response)).into_response();
            if output.privacy_applied {
                set_header(response.headers_mut(), "x-safety-applied", "privacy");
            }
            response
        }
        Err(error) => media_error(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonUpload {
    id: Option<String>,
    data: String,
    content_type: Option<String>,
    name: Option<String>,
    tags: Option<TagInput>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TagInput {
    One(String),
    Many(Vec<String>),
}

async fn parse_json_upload(body: Body, config: &ServiceConfig) -> Result<UploadInput, Response> {
    let wire_limit =
        (config.max_json_size.saturating_mul(4).saturating_add(2) / 3).saturating_add(1024 * 1024);
    let bytes = to_bytes(body, wire_limit.try_into().unwrap_or(usize::MAX))
        .await
        .map_err(|_| {
            error(
                StatusCode::PAYLOAD_TOO_LARGE,
                file_too_large(config.max_json_size),
            )
        })?;
    let upload: JsonUpload = serde_json::from_slice(&bytes)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid JSON body"))?;
    if upload.data.is_empty() {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Invalid JSON body: data is required",
        ));
    }
    let comma = upload.data.find(',');
    let (base64_data, data_type) = match comma {
        Some(index) => (
            &upload.data[index + 1..],
            image_data_url_type(&upload.data[..index]),
        ),
        None => (upload.data.as_str(), None),
    };
    let content_type = upload
        .content_type
        .or(data_type)
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let compact = base64_data
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>();
    let bytes = BASE64
        .decode(compact.as_bytes())
        .or_else(|_| STANDARD_NO_PAD.decode(compact.as_bytes()))
        .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid base64 data"))?;
    if bytes.is_empty() {
        return Err(error(StatusCode::BAD_REQUEST, "Empty file"));
    }
    if bytes.len() as u64 > config.max_json_size {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            file_too_large(config.max_json_size),
        ));
    }
    let tags = match upload.tags {
        Some(TagInput::One(tags)) => vec![tags],
        Some(TagInput::Many(tags)) => tags,
        None => Vec::new(),
    };
    Ok(UploadInput {
        requested_id: upload.id,
        bytes: bytes.to_vec(),
        content_type,
        name: upload.name,
        tags,
        privacy: false,
    })
}

fn image_data_url_type(prefix: &str) -> Option<String> {
    if !prefix
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        return None;
    }
    let rest = &prefix[5..];
    let essence = rest.split([';', ',']).next()?;
    if essence
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
    {
        Some(essence.to_string())
    } else {
        None
    }
}

async fn parse_raw_upload(
    headers: HeaderMap,
    body: Body,
    content_type: &str,
    max_size: u64,
) -> Result<UploadInput, Response> {
    if content_type.is_empty() {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Unsupported content type. Use multipart/form-data (field `file`) or application/json (base64 `data`).",
        ));
    }
    let length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    let Some(length) = length.filter(|length| *length > 0) else {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Raw uploads require a positive Content-Length and a body",
        ));
    };
    if length > max_size {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            file_too_large(max_size),
        ));
    }
    let bytes = to_bytes(
        body,
        max_size.saturating_add(1).try_into().unwrap_or(usize::MAX),
    )
    .await
    .map_err(|_| error(StatusCode::PAYLOAD_TOO_LARGE, file_too_large(max_size)))?;
    if bytes.is_empty() {
        return Err(error(StatusCode::BAD_REQUEST, "Empty file"));
    }
    if bytes.len() as u64 != length {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Raw upload body length does not match Content-Length",
        ));
    }
    if bytes.len() as u64 > max_size {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            file_too_large(max_size),
        ));
    }
    Ok(UploadInput {
        requested_id: None,
        bytes: bytes.to_vec(),
        content_type: content_type.to_string(),
        name: raw_upload_file_name(&headers),
        tags: Vec::new(),
        privacy: false,
    })
}

async fn parse_multipart_upload(
    body: Body,
    content_type: &str,
    max_size: u64,
    storage: &dyn StorageAdapter,
) -> Result<ParsedUpload, Response> {
    let Some(boundary) = multipart_boundary(content_type) else {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid multipart body"));
    };
    let temporary_key = format!("pending/upload/{}", Uuid::new_v4());
    if storage.create_stage(&temporary_key).await.is_err() {
        return Err(error(StatusCode::INTERNAL_SERVER_ERROR, "Upload failed"));
    }

    let result = async {
        let mut multipart = multer::Multipart::new(body.into_data_stream(), boundary);
        let mut file = None;
        let mut fields = Vec::new();
        loop {
            let field = multipart
                .next_field()
                .await
                .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid multipart body"))?;
            let Some(mut field) = field else {
                break;
            };
            let name = field.name().unwrap_or_default().to_string();
            if name.is_empty() {
                return Err(error(
                    StatusCode::BAD_REQUEST,
                    "Multipart part has no field name",
                ));
            }
            if name == "file" {
                if file.is_some() {
                    return Err(error(StatusCode::BAD_REQUEST, "Only one file is supported"));
                }
                let file_name = field.file_name().unwrap_or_default().to_string();
                let part_type = field
                    .content_type()
                    .map(|mime| mime.to_string())
                    .unwrap_or_else(|| "text/plain".to_string());
                let mut hash = Sha256::new();
                let mut size = 0u64;
                let mut head = Vec::new();
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid multipart body"))?
                {
                    size = size.saturating_add(chunk.len() as u64);
                    if size > max_size {
                        return Err(error(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            file_too_large(max_size),
                        ));
                    }
                    hash.update(chunk.as_ref());
                    let needed = 32usize.saturating_sub(head.len());
                    let end = chunk.len().min(needed);
                    head.extend_from_slice(&chunk[..end]);
                    storage
                        .write_stage(&temporary_key, chunk.as_ref())
                        .await
                        .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Upload failed"))?;
                }
                if size == 0 {
                    return Err(error(StatusCode::BAD_REQUEST, "Empty file"));
                }
                storage
                    .finish_stage(&temporary_key)
                    .await
                    .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Upload failed"))?;
                file = Some((
                    size,
                    hex_bytes(&hash.finalize()),
                    head,
                    file_name,
                    part_type,
                ));
            } else {
                let value = field
                    .text()
                    .await
                    .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid multipart body"))?;
                if value.len() > 8192 {
                    return Err(error(
                        StatusCode::BAD_REQUEST,
                        "Multipart field is too large",
                    ));
                }
                fields.push((name, value));
            }
        }
        let Some((size, sha256, head, file_name, part_type)) = file else {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "No file provided. Use 'file' field in form-data.",
            ));
        };
        let content_type = if part_type.is_empty() || part_type == "text/plain" {
            detect_content_type(&file_name, Some(&part_type))
        } else {
            part_type
        };
        let requested_id = fields
            .iter()
            .find(|(name, _)| name == "id")
            .map(|(_, value)| value.clone());
        let tags = fields
            .iter()
            .filter(|(name, _)| name == "tags")
            .map(|(_, value)| value.clone())
            .collect();
        Ok(ParsedUpload::Staged(StagedUploadInput {
            file: StagedFile {
                temporary_key: temporary_key.clone(),
                size,
                sha256,
                head,
            },
            requested_id,
            content_type,
            name: Some(file_name),
            tags,
            privacy: false,
        }))
    }
    .await;
    if result.is_err() {
        let _ = storage.abort_stage(&temporary_key).await;
    }
    result
}

fn hex_bytes(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn multipart_boundary(content_type: &str) -> Option<String> {
    content_type.split(';').skip(1).find_map(|part| {
        let (name, value) = part.trim().split_once('=')?;
        if !name.trim().eq_ignore_ascii_case("boundary") {
            return None;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .unwrap_or(value);
        (!value.is_empty()).then(|| value.to_string())
    })
}

fn detect_content_type(file_name: &str, fallback: Option<&str>) -> String {
    let extension = file_name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_lowercase();
    let detected = match extension.as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "avi" => Some("video/x-msvideo"),
        "mkv" => Some("video/x-matroska"),
        _ => None,
    };
    detected
        .map(str::to_string)
        .or_else(|| fallback.map(str::to_string))
        .unwrap_or_else(|| "application/octet-stream".to_string())
}

fn raw_upload_file_name(headers: &HeaderMap) -> Option<String> {
    if let Some(disposition) = headers
        .get(header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
    {
        for part in disposition.split(';') {
            let Some((name, value)) = part.trim().split_once('=') else {
                continue;
            };
            if !name.trim().eq_ignore_ascii_case("filename*") {
                continue;
            }
            let value = value.trim();
            let Some(encoded) = value
                .get(..7)
                .filter(|prefix| prefix.eq_ignore_ascii_case("utf-8''"))
                .map(|_| &value[7..])
            else {
                continue;
            };
            if let Ok(name) = percent_decode_str(encoded).decode_utf8() {
                return Some(name.into_owned());
            }
        }
    }
    headers
        .get("x-file-name")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

fn privacy_requested(params: &Params, headers: &HeaderMap) -> Result<bool, Response> {
    let query = params.scalar("safe").map_err(|_| {
        error(
            StatusCode::BAD_REQUEST,
            "Invalid query (safe): repeated values",
        )
    })?;
    let value = match query {
        Some(value) => Some(value),
        None => headers
            .get(SAFETY_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
    };
    let Some(value) = value else {
        return Ok(false);
    };
    const VALID: &[&str] = &[
        "privacy", "secrets", "sexual", "violence", "shield", "true", "nsfw", "false", "0",
    ];
    let mut privacy = false;
    let mut invalid = Vec::new();
    for token in value.split(',').map(|part| part.trim().to_lowercase()) {
        if token.is_empty() {
            continue;
        }
        if !VALID.contains(&token.as_str()) {
            invalid.push(token);
        } else if token == "privacy" || token == "true" {
            privacy = true;
        }
    }
    if !invalid.is_empty() {
        return Err(error(
            StatusCode::BAD_REQUEST,
            format!("Unknown safe feature: {}", invalid.join(", ")),
        ));
    }
    Ok(privacy)
}

async fn gallery(State(service): State<MediaService>, request: Request) -> Response {
    let params = Params::parse(request.uri().query());
    let tag = match params.scalar("tag") {
        Ok(Some(tag)) => tag,
        Ok(None) => return error(StatusCode::BAD_REQUEST, "Invalid query (tag): Required"),
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let limit = match page_limit(&params, MAX_LIMIT, DEFAULT_LIMIT) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let cursor = match optional_cursor(&params) {
        Ok(cursor) => cursor,
        Err(response) => return response,
    };
    if let Err(response) =
        check_rate_limit(&service, "gallery", 60, StdDuration::from_secs(60)).await
    {
        return response;
    }
    match service.gallery(&tag, limit, cursor).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => media_error(error),
    }
}

async fn mine(State(service): State<MediaService>, request: Request) -> Response {
    let caller = match authenticate(&service, request.headers(), request.uri().query()).await {
        Ok(caller) => caller,
        Err(response) => return response,
    };
    if let Err(response) = require_owner(&caller, "Listing your media") {
        return response;
    }
    if let Err(response) = check_library_rate_limit(
        &service,
        caller.identity.user_id.as_deref().unwrap_or_default(),
    )
    .await
    {
        return response;
    }
    let params = Params::parse(request.uri().query());
    let limit = match page_limit(&params, LIBRARY_PAGE_SIZE, DEFAULT_LIMIT) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let cursor = match optional_cursor(&params) {
        Ok(cursor) => cursor,
        Err(response) => return response,
    };
    let q = match params.scalar("q") {
        Ok(Some(q)) => {
            let q = q.trim().to_string();
            if q.is_empty() || q.chars().count() > 100 {
                return error(StatusCode::BAD_REQUEST, "Invalid query (q)");
            }
            Some(q)
        }
        Ok(None) => None,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let source = match params.scalar("source") {
        Ok(Some(source)) => match source.as_str() {
            "uploaded" => Some(MediaSource::Uploaded),
            "generated" => Some(MediaSource::Generated),
            _ => return error(StatusCode::BAD_REQUEST, "Invalid query (source)"),
        },
        Ok(None) => None,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let media_type = match params.scalar("type") {
        Ok(Some(value)) => {
            if !matches!(value.as_str(), "image" | "video" | "audio" | "other") {
                return error(StatusCode::BAD_REQUEST, "Invalid query (type)");
            }
            Some(value)
        }
        Ok(None) => None,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let options = LibraryOptions {
        limit,
        cursor,
        q,
        source,
        media_type,
    };
    match service.library(&caller.identity, options).await {
        Ok(page) => {
            let mut response = Json(page).into_response();
            set_header(
                response.headers_mut(),
                header::CACHE_CONTROL.as_str(),
                "private, no-store",
            );
            response
        }
        Err(error) => media_error(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtendRequest {
    stored_at: String,
}

async fn extend(
    State(service): State<MediaService>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 4096).await {
        Ok(bytes) => bytes,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
    };
    let request: ExtendRequest = match serde_json::from_slice(&bytes) {
        Ok(request) => request,
        Err(_) => return error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    if parse_iso_datetime(&request.stored_at).is_none() {
        return error(
            StatusCode::BAD_REQUEST,
            "Invalid JSON body (storedAt): Invalid ISO datetime",
        );
    }
    let caller = match authenticate(&service, &parts.headers, parts.uri.query()).await {
        Ok(caller) => caller,
        Err(response) => return response,
    };
    if let Err(response) = require_owner(&caller, "Extending media") {
        return response;
    }
    if let Err(response) = check_library_rate_limit(
        &service,
        caller.identity.user_id.as_deref().unwrap_or_default(),
    )
    .await
    {
        return response;
    }
    match service
        .extend(&caller.identity, &id, &request.stored_at)
        .await
    {
        Ok(response) => Json(response).into_response(),
        Err(error) => media_error(error),
    }
}

async fn delete_media(
    State(service): State<MediaService>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let caller = match authenticate(&service, request.headers(), request.uri().query()).await {
        Ok(caller) => caller,
        Err(response) => return response,
    };
    if let Err(response) = require_owner(&caller, "Deleting media") {
        return response;
    }
    if let Err(response) = check_rate_limit(
        &service,
        &format!(
            "delete:{}",
            caller.identity.user_id.as_deref().unwrap_or_default()
        ),
        60,
        StdDuration::from_secs(60),
    )
    .await
    {
        return response;
    }
    match service.delete_upload(&caller.identity, &id).await {
        Ok(response) => Json(response).into_response(),
        Err(error) => media_error(error),
    }
}

async fn remove_library(
    State(service): State<MediaService>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let caller = match authenticate(&service, request.headers(), request.uri().query()).await {
        Ok(caller) => caller,
        Err(response) => return response,
    };
    if let Err(response) = require_owner(&caller, "Removing media") {
        return response;
    }
    if let Err(response) = check_library_rate_limit(
        &service,
        caller.identity.user_id.as_deref().unwrap_or_default(),
    )
    .await
    {
        return response;
    }
    match service.remove_from_library(&caller.identity, &id).await {
        Ok(response) => {
            let mut response = Json(response).into_response();
            set_header(
                response.headers_mut(),
                header::CACHE_CONTROL.as_str(),
                "private, no-store",
            );
            response
        }
        Err(error) => media_error(error),
    }
}

async fn metadata(State(service): State<MediaService>, Path(id): Path<String>) -> Response {
    match service.metadata(&id).await {
        Ok(Some(lookup)) => {
            let mut response = Json(lookup.response).into_response();
            set_header(
                response.headers_mut(),
                header::CACHE_CONTROL.as_str(),
                &served_cache_control(&lookup.metadata),
            );
            response
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "Not found"),
        Err(error) => media_error(error),
    }
}

async fn retrieve(
    State(service): State<MediaService>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let method = request.method().clone();
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let download = Params::parse(request.uri().query())
        .scalar("download")
        .ok()
        .flatten()
        .as_deref()
        == Some("1");
    match service
        .retrieve(&id, method.as_str(), range.as_deref(), download)
        .await
    {
        Ok(Some(media)) => media_response(&service, media, download),
        Ok(None) => error(StatusCode::NOT_FOUND, "Not found"),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "Retrieval failed"),
    }
}

fn media_response(
    service: &MediaService,
    media: crate::service::RetrievedMedia,
    download: bool,
) -> Response {
    let metadata = media.metadata;
    let status = StatusCode::from_u16(media.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut response = Response::new(Body::from(media.body));
    *response.status_mut() = status;
    let content_type = if metadata.content_type.is_empty() {
        "application/octet-stream"
    } else {
        metadata.content_type.as_str()
    };
    let inline = inline_media_type(content_type);
    let mut disposition = if inline.is_some() {
        "inline"
    } else {
        "attachment"
    };
    if download {
        disposition = "attachment";
    }
    let content_disposition = match metadata.original_name.as_deref() {
        Some(name) if !name.is_empty() => {
            format!("{disposition}; filename*=UTF-8''{}", encode_ext_value(name))
        }
        _ => disposition.to_string(),
    };

    set_header(
        response.headers_mut(),
        header::CONTENT_TYPE.as_str(),
        content_type,
    );
    set_header(
        response.headers_mut(),
        header::CACHE_CONTROL.as_str(),
        &served_cache_control(&metadata),
    );
    set_header(
        response.headers_mut(),
        header::ACCEPT_RANGES.as_str(),
        "bytes",
    );
    set_header(response.headers_mut(), "x-content-id", &metadata.id);
    set_header(
        response.headers_mut(),
        "x-content-size",
        &metadata.size.to_string(),
    );
    set_header(
        response.headers_mut(),
        header::LINK.as_str(),
        &format!("<{}>; rel=\"enclosure\"", service.media_url(&metadata.id)),
    );
    set_header(
        response.headers_mut(),
        header::CONTENT_DISPOSITION.as_str(),
        &content_disposition,
    );
    for (name, value) in &metadata.extra_headers {
        set_header(response.headers_mut(), name, value);
    }
    if metadata.key_type.as_deref() == Some("generation") {
        if let Some(stored_at) = metadata.stored_at.as_deref() {
            set_header(response.headers_mut(), "x-media-stored-at", stored_at);
        }
    }
    set_header(
        response.headers_mut(),
        header::CONTENT_LENGTH.as_str(),
        &media.content_length.to_string(),
    );
    if let Some(content_range) = media.content_range {
        set_header(
            response.headers_mut(),
            header::CONTENT_RANGE.as_str(),
            &content_range,
        );
    }
    set_header(response.headers_mut(), "x-content-type-options", "nosniff");
    let sandbox = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    let policy = if !download && matches!(inline, Some("audio" | "video")) {
        format!("{sandbox}; media-src 'self'")
    } else {
        sandbox.to_string()
    };
    set_header(
        response.headers_mut(),
        header::CONTENT_SECURITY_POLICY.as_str(),
        &policy,
    );
    response
}

fn served_cache_control(metadata: &crate::adapters::ObjectMetadata) -> String {
    if metadata.cache_control == IMMUTABLE_CACHE_CONTROL && metadata.owner_user_id.is_some() {
        DELETABLE_CACHE_CONTROL.to_string()
    } else if metadata.cache_control.is_empty() {
        IMMUTABLE_CACHE_CONTROL.to_string()
    } else {
        metadata.cache_control.clone()
    }
}

fn inline_media_type(content_type: &str) -> Option<&'static str> {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if content_type.contains(',') || essence.ends_with("xml") {
        return None;
    }
    if essence.starts_with("image/") {
        Some("image")
    } else if essence.starts_with("audio/") {
        Some("audio")
    } else if essence.starts_with("video/") {
        Some("video")
    } else {
        None
    }
}

fn encode_ext_value(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'!' | b'~') {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn page_limit(params: &Params, maximum: usize, default: usize) -> Result<usize, Response> {
    match params.scalar("limit") {
        Ok(None) => Ok(default),
        Ok(Some(value)) => value
            .parse::<usize>()
            .ok()
            .filter(|limit| (1..=maximum).contains(limit))
            .ok_or_else(|| {
                error(
                    StatusCode::BAD_REQUEST,
                    format!("Invalid query (limit): must be between 1 and {maximum}"),
                )
            }),
        Err(message) => Err(error(StatusCode::BAD_REQUEST, message)),
    }
}

fn optional_cursor(params: &Params) -> Result<Option<crate::catalog::Cursor>, Response> {
    match params.scalar("cursor") {
        Ok(None) => Ok(None),
        Ok(Some(cursor)) => decode_cursor(&cursor)
            .map(Some)
            .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid cursor")),
        Err(message) => Err(error(StatusCode::BAD_REQUEST, message)),
    }
}

fn file_too_large(max_size: u64) -> String {
    format!(
        "File too large. Max size: {}MB",
        max_size as f64 / 1024.0 / 1024.0
    )
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (
        status,
        Json(ErrorResponse {
            error: message.into(),
        }),
    )
        .into_response()
}

fn media_error(err: MediaError) -> Response {
    match err {
        MediaError::BadRequest(message) => error(StatusCode::BAD_REQUEST, message),
        MediaError::PayloadTooLarge(max) => {
            error(StatusCode::PAYLOAD_TOO_LARGE, file_too_large(max))
        }
        MediaError::Conflict(message) => error(StatusCode::CONFLICT, message),
        MediaError::NotFound => error(StatusCode::NOT_FOUND, "Media item not found"),
        MediaError::Forbidden(message) => error(StatusCode::FORBIDDEN, message),
        MediaError::Unauthorized(message) => error(StatusCode::UNAUTHORIZED, message),
        MediaError::Internal(_) => {
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        }
    }
}

fn set_header(headers: &mut HeaderMap, name: &str, value: &str) {
    if let (Ok(name), Ok(value)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(name, value);
    }
}
