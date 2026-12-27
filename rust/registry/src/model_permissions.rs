use crate::permissions::{is_model_category, key_allows_model, registry_permission};
use crate::registry::Registry;
use crate::types::{Category, ModelDefinition, MODEL_CATEGORIES};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const COMMUNITY_MODEL_PREFIX: &str = "community/";
pub const COMMUNITY_ENDPOINT_CHANGE_DELAY_MS: i64 = 3 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommunityEndpointVisibility {
    Private,
    Unlisted,
    Public,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommunityEndpointModality {
    Text,
    Image,
    Video,
    Transcription,
    Speech,
    Embedding,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommunityModelParts {
    pub owner_github_username: String,
    pub model_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelMatch {
    pub category: Category,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommunityModelPermission {
    pub id: String,
    pub category: Category,
    pub aliases: Vec<String>,
}

/// The database fields needed by model-permission resolution. `pending_at`
/// and `ban_expires` are UTC epoch milliseconds; an adapter converts database
/// dates to this representation without exposing a database connection here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommunityEndpointRow {
    pub owner_github_username: String,
    pub owner_user_id: String,
    pub name: String,
    pub endpoint_type: String,
    pub payload: Option<String>,
    pub visibility: CommunityEndpointVisibility,
    pub pending_visibility: Option<CommunityEndpointVisibility>,
    pub pending_at: Option<i64>,
    pub banned: bool,
    pub ban_expires: Option<i64>,
}

/// Adapter boundary for community-endpoint storage. Implementations may use a
/// local mock, a test database, or a reviewed runtime repository; this crate
/// never opens a D1 connection itself.
pub trait PermissionStore {
    fn community_endpoint_rows(
        &self,
        ids: &[CommunityModelParts],
    ) -> Result<Vec<CommunityEndpointRow>, String>;
}

#[derive(Debug, Clone, Copy)]
pub struct PermissionContext<'a> {
    pub owner_user_id: Option<&'a str>,
    pub now_ms: i64,
}

impl<'a> PermissionContext<'a> {
    pub const fn new(now_ms: i64) -> Self {
        Self {
            owner_user_id: None,
            now_ms,
        }
    }
}

pub type ResolvedPermissions = IndexMap<String, Option<ModelMatch>>;

pub fn community_model_id(owner_github_username: &str, model_name: &str) -> String {
    format!("{COMMUNITY_MODEL_PREFIX}{owner_github_username}/{model_name}")
}

pub fn legacy_community_model_id(owner_github_username: &str, model_name: &str) -> String {
    format!("{owner_github_username}/{model_name}")
}

pub fn parse_community_model_id(model: &str) -> Option<CommunityModelParts> {
    let value = if let Some(value) = model.strip_prefix(COMMUNITY_MODEL_PREFIX) {
        value.trim()
    } else {
        model.trim()
    };
    let separator = value.find('/')?;
    if separator == 0 {
        return None;
    }
    let owner = value[..separator].trim();
    let name = value[separator + 1..].trim();
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    Some(CommunityModelParts {
        owner_github_username: owner.to_string(),
        model_name: name.to_string(),
    })
}

pub fn normalize_community_endpoint_modality(value: Option<&str>) -> CommunityEndpointModality {
    match value {
        Some("transcription") => CommunityEndpointModality::Transcription,
        Some("speech") => CommunityEndpointModality::Speech,
        Some("video") => CommunityEndpointModality::Video,
        Some("image") => CommunityEndpointModality::Image,
        Some("embedding") => CommunityEndpointModality::Embedding,
        _ => CommunityEndpointModality::Text,
    }
}

pub fn community_category_for_modality(modality: CommunityEndpointModality) -> Category {
    match modality {
        CommunityEndpointModality::Text => Category::Text,
        CommunityEndpointModality::Image => Category::Image,
        CommunityEndpointModality::Video => Category::Video,
        CommunityEndpointModality::Transcription | CommunityEndpointModality::Speech => {
            Category::Audio
        }
        CommunityEndpointModality::Embedding => Category::Embedding,
    }
}

pub fn can_access_community_model(
    visibility: CommunityEndpointVisibility,
    owner_user_id: &str,
    user_id: Option<&str>,
) -> bool {
    visibility != CommunityEndpointVisibility::Private || user_id == Some(owner_user_id)
}

pub fn pending_community_endpoint_change_is_ready(pending_at: Option<i64>, now_ms: i64) -> bool {
    pending_at.is_some_and(|pending_at| {
        now_ms >= pending_at.saturating_add(COMMUNITY_ENDPOINT_CHANGE_DELAY_MS)
    })
}

pub fn effective_community_endpoint_visibility(
    visibility: CommunityEndpointVisibility,
    pending_visibility: Option<CommunityEndpointVisibility>,
    pending_at: Option<i64>,
    now_ms: i64,
) -> CommunityEndpointVisibility {
    if pending_visibility.is_some()
        && pending_community_endpoint_change_is_ready(pending_at, now_ms)
    {
        pending_visibility.unwrap()
    } else {
        visibility
    }
}

pub fn is_user_banned(banned: bool, ban_expires: Option<i64>, now_ms: i64) -> bool {
    banned && ban_expires.is_none_or(|expires| expires > now_ms)
}

fn valid_advertised(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if !object
        .keys()
        .all(|key| matches!(key.as_str(), "capabilities" | "contextLength" | "streaming"))
    {
        return false;
    }
    if let Some(capabilities) = object.get("capabilities") {
        let Some(capabilities) = capabilities.as_array() else {
            return false;
        };
        if capabilities.len() > 2
            || capabilities.iter().any(|capability| {
                !matches!(capability.as_str(), Some("tool_calling" | "reasoning"))
            })
        {
            return false;
        }
    }
    if let Some(context_length) = object.get("contextLength") {
        if !context_length.as_f64().is_some_and(|value| {
            value.is_finite() && value > 0.0 && value.fract() == 0.0 && value <= 10_000_000.0
        }) {
            return false;
        }
    }
    if let Some(streaming) = object.get("streaming") {
        if !matches!(streaming, Value::Bool(false)) {
            return false;
        }
    }
    true
}

fn valid_prices(value: &Value) -> bool {
    let Some(prices) = value.as_object() else {
        return false;
    };
    const PRICE_KEYS: [&str; 10] = [
        "promptTextPrice",
        "promptCachedPrice",
        "promptCacheWritePrice",
        "promptAudioPrice",
        "promptImagePrice",
        "completionTextPrice",
        "completionReasoningPrice",
        "completionAudioPrice",
        "completionImagePrice",
        "completionVideoPrice",
    ];
    PRICE_KEYS.iter().all(|key| {
        prices.get(*key).is_none_or(|value| {
            value
                .as_f64()
                .is_some_and(|value| value.is_finite() && value >= 0.0)
        })
    })
}

fn parse_proxy_modality(raw: Option<&str>) -> Option<CommunityEndpointModality> {
    let value: Value = serde_json::from_str(raw?).ok()?;
    let object = value.as_object()?;
    if object.get("bearerTokenCiphertext")?.as_str()?.is_empty() {
        return None;
    }
    let api = match object.get("api") {
        None | Some(Value::Null) => None,
        Some(Value::String(api)) if matches!(api.as_str(), "chat_completions" | "responses") => {
            Some(api.as_str())
        }
        _ => return None,
    };
    if !object.get("paidOnly")?.is_boolean() {
        return None;
    }
    let modality = match object.get("modality")?.as_str()? {
        "text" => CommunityEndpointModality::Text,
        "image" => CommunityEndpointModality::Image,
        "video" => CommunityEndpointModality::Video,
        "transcription" => CommunityEndpointModality::Transcription,
        "speech" => CommunityEndpointModality::Speech,
        "embedding" => CommunityEndpointModality::Embedding,
        _ => return None,
    };
    if !matches!(object.get("imagePricing")?.as_str()?, "request" | "tokens") {
        return None;
    }
    let inputs = object.get("inputModalities")?.as_array()?;
    if inputs.is_empty()
        || inputs
            .iter()
            .any(|input| !matches!(input.as_str(), Some("text" | "image" | "audio" | "video")))
    {
        return None;
    }
    let rpm = object.get("perUserRpm")?;
    if !rpm.is_null()
        && !rpm
            .as_f64()
            .is_some_and(|value| value.is_finite() && value > 0.0)
    {
        return None;
    }
    let fallbacks = object.get("fallbacks")?.as_array()?;
    if fallbacks
        .iter()
        .any(|fallback| fallback.as_str().is_none_or(str::is_empty))
    {
        return None;
    }
    if !valid_prices(object.get("prices")?) {
        return None;
    }
    if object
        .get("advertised")
        .is_some_and(|advertised| !valid_advertised(advertised))
    {
        return None;
    }
    if (modality == CommunityEndpointModality::Text) != api.is_some() {
        return None;
    }
    Some(modality)
}

fn community_models(
    store: &dyn PermissionStore,
    parsed: &[(String, CommunityModelParts)],
    context: PermissionContext<'_>,
) -> Result<IndexMap<String, CommunityModelPermission>, String> {
    if parsed.is_empty() {
        return Ok(IndexMap::new());
    }
    let ids: Vec<CommunityModelParts> = parsed.iter().map(|(_, parts)| parts.clone()).collect();
    let rows = store.community_endpoint_rows(&ids)?;
    let mut models = IndexMap::new();
    for (requested_id, parts) in parsed {
        let Some(row) = rows.iter().find(|row| {
            row.owner_github_username == parts.owner_github_username && row.name == parts.model_name
        }) else {
            continue;
        };
        let visibility = effective_community_endpoint_visibility(
            row.visibility,
            row.pending_visibility,
            row.pending_at,
            context.now_ms,
        );
        if is_user_banned(row.banned, row.ban_expires, context.now_ms)
            || !can_access_community_model(visibility, &row.owner_user_id, context.owner_user_id)
        {
            continue;
        }
        let modality = if row.endpoint_type == "proxy" {
            parse_proxy_modality(row.payload.as_deref()).unwrap_or(CommunityEndpointModality::Text)
        } else {
            CommunityEndpointModality::Text
        };
        models.insert(
            requested_id.clone(),
            CommunityModelPermission {
                id: community_model_id(&parts.owner_github_username, &parts.model_name),
                category: community_category_for_modality(modality),
                aliases: vec![legacy_community_model_id(
                    &parts.owner_github_username,
                    &parts.model_name,
                )],
            },
        );
    }
    Ok(models)
}

fn unknown_permission_error(value: &str) -> String {
    format!(
        "Model permission '{value}' is not a model category ({}) or a model ID from /models.",
        MODEL_CATEGORIES
            .into_iter()
            .map(|category| category.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    )
}

pub fn resolve_model_permissions(
    registry: &Registry,
    store: &dyn PermissionStore,
    values: &[String],
    strict: bool,
    context: PermissionContext<'_>,
) -> Result<ResolvedPermissions, String> {
    let mut permissions = ResolvedPermissions::new();
    let mut community_ids = Vec::new();
    let mut parsed = Vec::new();
    for value in values {
        if let Some(permission) = registry_permission(registry, value) {
            if is_model_category(&permission) {
                permissions.insert(permission, None);
            } else {
                let definition = registry
                    .get_registry_model_definition(&permission)
                    .map_err(|error| error.to_string())?;
                permissions.insert(
                    permission,
                    Some(ModelMatch {
                        category: definition.category,
                        aliases: definition.aliases.clone(),
                    }),
                );
            }
        } else {
            community_ids.push(value.clone());
            if let Some(parts) = parse_community_model_id(value) {
                parsed.push((value.clone(), parts));
            }
        }
    }

    let community = community_models(store, &parsed, context)?;
    if strict {
        if let Some(unknown) = community_ids.iter().find(|id| !community.contains_key(*id)) {
            return Err(unknown_permission_error(unknown));
        }
    }
    for (_, model) in community {
        permissions.insert(
            model.id,
            Some(ModelMatch {
                category: model.category,
                aliases: model.aliases,
            }),
        );
    }
    Ok(permissions)
}

fn model_permissions(
    registry: &Registry,
    store: &dyn PermissionStore,
    values: &[String],
    strict: bool,
    context: PermissionContext<'_>,
) -> Result<Vec<String>, String> {
    let permissions = resolve_model_permissions(registry, store, values, strict, context)?;
    let mut categories = Vec::new();
    let mut models = Vec::new();
    for (permission, _) in permissions {
        if is_model_category(&permission) {
            categories.push(permission);
        } else {
            models.push(permission);
        }
    }
    let mut normalized: Vec<String> = MODEL_CATEGORIES
        .into_iter()
        .map(|category| category.as_str())
        .filter(|category| categories.iter().any(|allowed| allowed == category))
        .map(str::to_string)
        .collect();
    normalized.extend(models);
    Ok(normalized)
}

pub fn to_model_permissions(
    registry: &Registry,
    store: &dyn PermissionStore,
    values: &[String],
    context: PermissionContext<'_>,
) -> Result<Vec<String>, String> {
    model_permissions(registry, store, values, true, context)
}

pub fn filter_known_model_permissions(
    registry: &Registry,
    store: &dyn PermissionStore,
    values: &[String],
    context: PermissionContext<'_>,
) -> Result<Vec<String>, String> {
    model_permissions(registry, store, values, false, context)
}

fn category_from_name(value: &str) -> Option<Category> {
    MODEL_CATEGORIES
        .into_iter()
        .find(|category| category.as_str() == value)
}

pub fn key_allows_model_permissions(
    registry: &Registry,
    store: &dyn PermissionStore,
    models: Option<&[String]>,
    values: &[String],
    strict: bool,
    context: PermissionContext<'_>,
) -> Result<bool, String> {
    let permissions = resolve_model_permissions(registry, store, values, strict, context)?;
    for (value, model) in permissions {
        let definition = match model {
            Some(model) => ModelDefinition {
                category: model.category,
                aliases: model.aliases,
                ..Default::default()
            },
            None => ModelDefinition {
                category: category_from_name(&value)
                    .ok_or_else(|| unknown_permission_error(&value))?,
                ..Default::default()
            },
        };
        if !key_allows_model(models, &value, &definition, None) {
            return Ok(false);
        }
    }
    Ok(true)
}
