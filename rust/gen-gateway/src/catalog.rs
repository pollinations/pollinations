use std::{cmp::Ordering, collections::HashMap, str::FromStr};

use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use pollinations_registry::{
    is_free_model, is_visible_model_definition, model_info_from_definition, to_fixed_point,
    Category, ModelCapability, ModelDefinition, ModelHealth, ModelHealthStatus, ModelInfo,
    ModelInfoOptions, Registry, SafetyFeature, UsageType,
};
use rust_decimal::Decimal;
use serde_json::{json, Map, Value};

use crate::{middleware::request_origin, AppState};

const TEXT_ENDPOINTS: &[&str] = &["/v1/chat/completions", "/text", "/text/{prompt}"];
const IMAGE_ENDPOINTS: &[&str] = &[
    "/v1/images/generations",
    "/v1/images/edits",
    "/image/{prompt}",
];
const VIDEO_ENDPOINTS: &[&str] = &[
    "/v1/images/generations",
    "/image/{prompt}",
    "/video/{prompt}",
];
const AUDIO_ENDPOINTS: &[&str] = &["/audio/{text}", "/v1/audio/speech"];
const EMBEDDING_ENDPOINTS: &[&str] = &["/v1/embeddings"];
const REALTIME_ENDPOINTS: &[&str] = &["/realtime", "/v1/realtime"];
const MODEL3D_ENDPOINTS: &[&str] = &["/3d/{prompt}"];
const CAPABILITIES: [ModelCapability; 5] = [
    ModelCapability::ToolCalling,
    ModelCapability::Reasoning,
    ModelCapability::WebSearch,
    ModelCapability::CodeExecution,
    ModelCapability::PollinationsModels,
];

pub(crate) struct Catalog {
    entries: Vec<Entry>,
    by_id_or_alias: HashMap<String, usize>,
}

struct Entry {
    id: String,
    definition: ModelDefinition,
    info: ModelInfo,
    event_type: &'static str,
    supported_endpoints: Vec<String>,
    visible: bool,
    fallback_safety: Vec<SafetyFeature>,
    has_fallbacks: bool,
}

#[derive(Clone, Copy)]
enum CatalogView {
    All,
    Text,
    ImageAndVideo,
    Video,
    Model3d,
    Audio,
    Embedding,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Reliability {
    Reliable,
    All,
}

struct Filters {
    source: Option<bool>,
    query: Option<String>,
    category: Option<Category>,
    capabilities: Vec<ModelCapability>,
    agent: Option<bool>,
    free: Option<bool>,
    limit: Option<usize>,
    min_success_rate: Option<f64>,
    reliability: Reliability,
}

impl Catalog {
    pub(crate) fn new(registry: Registry) -> Self {
        let mut lookup_names: HashMap<String, String> = HashMap::new();
        for (id, _) in registry.entries() {
            lookup_names.entry(id.clone()).or_insert_with(|| id.clone());
        }
        for (id, definition) in registry.entries() {
            for alias in &definition.aliases {
                lookup_names
                    .entry(alias.clone())
                    .or_insert_with(|| id.clone());
            }
        }

        let mut entries: Vec<Entry> = registry
            .entries()
            .iter()
            .map(|(id, definition)| {
                let supported_endpoints = supported_endpoints(definition);
                let mut info =
                    model_info_from_definition(id, definition, ModelInfoOptions::default());
                info.supported_endpoints = Some(supported_endpoints.clone());
                info.health = Some(unknown_health());
                Entry {
                    id: id.clone(),
                    definition: definition.clone(),
                    info,
                    event_type: event_type(definition.category),
                    supported_endpoints,
                    visible: is_visible_model_definition(definition),
                    fallback_safety: Vec::new(),
                    has_fallbacks: false,
                }
            })
            .collect();
        entries.sort_by(compare_entries);

        let mut indices = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            indices.insert(entry.id.clone(), index);
        }
        let by_id_or_alias = lookup_names
            .into_iter()
            .filter_map(|(name, canonical)| indices.get(&canonical).map(|index| (name, *index)))
            .collect();

        let mut catalog = Self {
            entries,
            by_id_or_alias,
        };
        catalog.link_fallback_safety();
        catalog
    }

    fn link_fallback_safety(&mut self) {
        let linked: Vec<(Vec<SafetyFeature>, bool)> = self
            .entries
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let mut features = entry.definition.required_safety_features.clone();
                let mut has_fallbacks = false;
                for target in &entry.definition.fallbacks {
                    let Some(target_index) = self.by_id_or_alias.get(target).copied() else {
                        continue;
                    };
                    if target_index == index {
                        continue;
                    }
                    has_fallbacks = true;
                    features.extend(
                        self.entries[target_index]
                            .definition
                            .required_safety_features
                            .iter()
                            .copied(),
                    );
                }
                features.sort_by_key(|feature| safety_name(*feature));
                features.dedup();
                (features, has_fallbacks)
            })
            .collect();
        for (entry, (features, has_fallbacks)) in self.entries.iter_mut().zip(linked) {
            entry.fallback_safety = features;
            entry.has_fallbacks = has_fallbacks;
        }
    }

    fn resolve(&self, model: &str) -> Option<&Entry> {
        self.by_id_or_alias
            .get(model)
            .and_then(|index| self.entries.get(*index))
    }

    pub(crate) fn resolve_endpoint(&self, model: &str, endpoint: &str) -> Option<String> {
        let entry = self.resolve(model)?;
        if !entry.visible
            || !entry
                .supported_endpoints
                .iter()
                .any(|candidate| candidate == endpoint)
        {
            return None;
        }
        Some(entry.id.clone())
    }

    fn filtered<'a>(
        &'a self,
        request: &Request,
        view: CatalogView,
    ) -> Result<Vec<&'a Entry>, String> {
        let filters = Filters::parse(request)?;
        let words: Vec<String> = filters
            .query
            .as_deref()
            .unwrap_or_default()
            .to_lowercase()
            .split_whitespace()
            .map(str::to_owned)
            .collect();
        let mut entries: Vec<&Entry> = self
            .entries
            .iter()
            .filter(|entry| entry.visible && matches_view(entry, view))
            .filter(|entry| {
                if filters
                    .source
                    .is_some_and(|community| entry.info.community != community)
                {
                    return false;
                }
                if filters
                    .agent
                    .is_some_and(|agent| entry.info.agent.unwrap_or(false) != agent)
                {
                    return false;
                }
                if filters
                    .category
                    .is_some_and(|category| entry.definition.category != category)
                {
                    return false;
                }
                if filters
                    .free
                    .is_some_and(|free| is_free_entry(entry) != free)
                {
                    return false;
                }
                if !filters
                    .capabilities
                    .iter()
                    .all(|capability| entry.info.capabilities.contains(capability))
                {
                    return false;
                }
                if !words.is_empty() {
                    let text = format!(
                        "{} {} {} {} {}",
                        entry.info.name,
                        entry.info.aliases.join(" "),
                        entry.info.title,
                        entry.info.description.as_deref().unwrap_or_default(),
                        entry.info.publisher
                    )
                    .to_lowercase();
                    if !words.iter().all(|word| text.contains(word)) {
                        return false;
                    }
                }
                if filters.reliability == Reliability::Reliable
                    && entry.info.community
                    && !entry
                        .info
                        .health
                        .as_ref()
                        .is_some_and(|health| health.listed)
                {
                    return false;
                }
                if entry.info.community {
                    if let Some(minimum) = filters.min_success_rate {
                        let Some(health) = entry.info.health.as_ref() else {
                            return false;
                        };
                        if health.requests == 0
                            || health
                                .success_rate
                                .is_none_or(|success_rate| success_rate < minimum)
                        {
                            return false;
                        }
                    }
                }
                true
            })
            .collect();
        if let Some(limit) = filters.limit {
            entries.truncate(limit);
        }
        Ok(entries)
    }
}

impl Filters {
    fn parse(request: &Request) -> Result<Self, String> {
        let query = query_map(request);
        let source_query = parse_source(query.get("source").map(String::as_str))?;
        let community_query =
            parse_optional_bool(query.get("community").map(String::as_str), "community")?;
        let source_header = parse_source(
            request
                .headers()
                .get("pollinations-model-source")
                .and_then(|value| value.to_str().ok()),
        )?;
        let reliability_query = parse_reliability(query.get("reliability").map(String::as_str))?;
        let reliability_header = parse_reliability(
            request
                .headers()
                .get("pollinations-model-reliability")
                .and_then(|value| value.to_str().ok()),
        )?;
        let category_query = parse_category(query.get("category").map(String::as_str))?;
        let type_query = parse_category(query.get("type").map(String::as_str))?;
        let agent = parse_optional_bool(query.get("agent").map(String::as_str), "agent")?;
        let free = parse_optional_bool(query.get("free").map(String::as_str), "free")?;
        let capabilities = parse_capabilities(query.get("capabilities").map(String::as_str))?;
        let limit = parse_limit(query.get("limit").map(String::as_str))?;
        let min_success_rate =
            parse_min_success_rate(query.get("min_success_rate").map(String::as_str))?;

        Ok(Self {
            source: source_query.or(community_query).or(source_header),
            query: query.get("query").cloned(),
            category: category_query.or(type_query),
            capabilities,
            agent,
            free,
            limit,
            min_success_rate,
            reliability: reliability_query
                .or(reliability_header)
                .unwrap_or(Reliability::Reliable),
        })
    }
}

fn query_map(request: &Request) -> HashMap<String, String> {
    let mut result = HashMap::new();
    if let Some(query) = request.uri().query() {
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            result
                .entry(key.into_owned())
                .or_insert_with(|| value.into_owned());
        }
    }
    result
}

fn parse_source(value: Option<&str>) -> Result<Option<bool>, String> {
    match value {
        None => Ok(None),
        Some("official") => Ok(Some(false)),
        Some("community") => Ok(Some(true)),
        Some(_) => Err("source must be official or community".to_owned()),
    }
}

fn parse_reliability(value: Option<&str>) -> Result<Option<Reliability>, String> {
    match value {
        None => Ok(None),
        Some("reliable") => Ok(Some(Reliability::Reliable)),
        Some("all") => Ok(Some(Reliability::All)),
        Some(_) => Err("reliability must be reliable or all".to_owned()),
    }
}

fn parse_optional_bool(value: Option<&str>, name: &str) -> Result<Option<bool>, String> {
    match value {
        None => Ok(None),
        Some("true" | "1") => Ok(Some(true)),
        Some("false" | "0") => Ok(Some(false)),
        Some(_) => Err(format!("{name} must be true, false, 1, or 0")),
    }
}

fn parse_category(value: Option<&str>) -> Result<Option<Category>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    pollinations_registry::types::MODEL_CATEGORIES
        .into_iter()
        .find(|category| category.as_str() == value)
        .map(Some)
        .ok_or_else(|| format!("unknown model category: {value}"))
}

fn parse_capabilities(value: Option<&str>) -> Result<Vec<ModelCapability>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    value
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| {
            CAPABILITIES
                .into_iter()
                .find(|capability| capability_name(*capability) == item)
                .ok_or_else(|| format!("unknown capability: {item}"))
        })
        .collect()
}

fn capability_name(capability: ModelCapability) -> &'static str {
    match capability {
        ModelCapability::ToolCalling => "tool_calling",
        ModelCapability::Reasoning => "reasoning",
        ModelCapability::WebSearch => "web_search",
        ModelCapability::CodeExecution => "code_execution",
        ModelCapability::PollinationsModels => "pollinations_models",
    }
}

fn parse_limit(value: Option<&str>) -> Result<Option<usize>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let number = parse_number(value)
        .ok_or_else(|| "limit must be an integer between 1 and 500".to_owned())?;
    if number.fract() != 0.0 || !(1.0..=500.0).contains(&number) {
        return Err("limit must be an integer between 1 and 500".to_owned());
    }
    Ok(Some(number as usize))
}

fn parse_min_success_rate(value: Option<&str>) -> Result<Option<f64>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let number = parse_number(value)
        .ok_or_else(|| "min_success_rate must be between 0 and 100".to_owned())?;
    if !(0.0..=100.0).contains(&number) {
        return Err("min_success_rate must be between 0 and 100".to_owned());
    }
    Ok(Some(number))
}

fn parse_number(value: &str) -> Option<f64> {
    value
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
}

fn matches_view(entry: &Entry, view: CatalogView) -> bool {
    match view {
        CatalogView::All => true,
        CatalogView::Text => entry.event_type == "generate.text",
        CatalogView::ImageAndVideo => {
            entry.event_type == "generate.image" && entry.definition.category != Category::Model3d
        }
        CatalogView::Video => entry.definition.category == Category::Video,
        CatalogView::Model3d => entry.definition.category == Category::Model3d,
        CatalogView::Audio => entry.event_type == "generate.audio",
        CatalogView::Embedding => entry.event_type == "generate.embedding",
    }
}

fn is_free_entry(entry: &Entry) -> bool {
    is_free_model(&entry.definition)
        && !entry.info.paid_only
        && entry.info.agent != Some(true)
        && entry.fallback_safety.is_empty()
}

fn event_type(category: Category) -> &'static str {
    match category {
        Category::Audio => "generate.audio",
        Category::Embedding => "generate.embedding",
        Category::Realtime => "generate.realtime",
        Category::Text | Category::Decision | Category::Safety => "generate.text",
        Category::Image | Category::Video | Category::Model3d => "generate.image",
    }
}

fn supported_endpoints(definition: &ModelDefinition) -> Vec<String> {
    let mut endpoints: Vec<String> = definition.supported_endpoints.clone().unwrap_or_else(|| {
        default_endpoints(definition.category)
            .iter()
            .map(|endpoint| (*endpoint).to_owned())
            .collect()
    });
    let accepts_image = definition
        .input_modalities
        .as_ref()
        .is_some_and(|modalities| {
            modalities.contains(&pollinations_registry::ModelInputModality::Image)
        });
    if !accepts_image {
        endpoints.retain(|endpoint| endpoint != "/v1/images/edits");
    }

    let accepts_text = definition
        .input_modalities
        .as_ref()
        .is_some_and(|modalities| {
            modalities.contains(&pollinations_registry::ModelInputModality::Text)
        });
    let media_prompt_route = accepts_text
        && match definition.category {
            Category::Image | Category::Video => endpoints
                .iter()
                .any(|endpoint| endpoint == "/image/{prompt}"),
            Category::Audio => endpoints.iter().any(|endpoint| endpoint == "/audio/{text}"),
            Category::Model3d => true,
            _ => false,
        };
    if media_prompt_route {
        push_unique(&mut endpoints, "/v1/responses");
        push_unique(&mut endpoints, "/v1/chat/completions");
    } else if event_type(definition.category) == "generate.text"
        && endpoints
            .iter()
            .any(|endpoint| endpoint == "/v1/chat/completions")
    {
        push_unique(&mut endpoints, "/v1/responses");
        push_unique(&mut endpoints, "/v1/messages");
    }
    endpoints
}

fn default_endpoints(category: Category) -> &'static [&'static str] {
    match category {
        Category::Text | Category::Decision | Category::Safety => TEXT_ENDPOINTS,
        Category::Image => IMAGE_ENDPOINTS,
        Category::Video => VIDEO_ENDPOINTS,
        Category::Audio => AUDIO_ENDPOINTS,
        Category::Embedding => EMBEDDING_ENDPOINTS,
        Category::Realtime => REALTIME_ENDPOINTS,
        Category::Model3d => MODEL3D_ENDPOINTS,
    }
}

fn push_unique(values: &mut Vec<String>, value: &str) {
    if !values.iter().any(|candidate| candidate == value) {
        values.push(value.to_owned());
    }
}

fn compare_entries(left: &Entry, right: &Entry) -> Ordering {
    if left.info.community != right.info.community {
        return left.info.community.cmp(&right.info.community);
    }
    let category_order = |category| match category {
        Category::Text => 0,
        Category::Decision => 1,
        Category::Image => 2,
        Category::Video => 3,
        Category::Model3d => 4,
        Category::Audio => 5,
        Category::Realtime => 6,
        Category::Embedding => 7,
        Category::Safety => 8,
    };
    let category_ordering =
        category_order(left.definition.category).cmp(&category_order(right.definition.category));
    if category_ordering != Ordering::Equal {
        return category_ordering;
    }
    let left_default = default_model(left.definition.category) == Some(left.id.as_str());
    let right_default = default_model(right.definition.category) == Some(right.id.as_str());
    if left_default != right_default {
        return right_default.cmp(&left_default);
    }
    let left_alpha = left.definition.alpha == Some(true);
    let right_alpha = right.definition.alpha == Some(true);
    if left_alpha != right_alpha {
        return left_alpha.cmp(&right_alpha);
    }
    right
        .definition
        .added_date
        .cmp(&left.definition.added_date)
        .then_with(|| left.id.cmp(&right.id))
}

fn default_model(category: Category) -> Option<&'static str> {
    match category {
        Category::Text => Some("openai/gpt-5.4-nano"),
        Category::Decision => Some("typesafe/jev-1.14"),
        Category::Image => Some("tongyi-mai/z-image-turbo"),
        Category::Model3d => Some("microsoft/trellis-2"),
        Category::Audio => Some("openai/tts-1"),
        Category::Realtime => Some("openai/gpt-realtime-2.1"),
        Category::Embedding => Some("openai/text-embedding-3-small"),
        Category::Safety => Some("qwen/qwen3guard-gen-8b"),
        Category::Video => None,
    }
}

fn unknown_health() -> ModelHealth {
    ModelHealth {
        status: ModelHealthStatus::Unknown,
        success_rate: None,
        requests: 0,
        listed: true,
    }
}

fn safety_name(feature: SafetyFeature) -> &'static str {
    match feature {
        SafetyFeature::Privacy => "privacy",
        SafetyFeature::Secrets => "secrets",
        SafetyFeature::Sexual => "sexual",
        SafetyFeature::Violence => "violence",
        SafetyFeature::Shield => "shield",
    }
}

pub async fn list_openai_models(State(state): State<AppState>, request: Request) -> Response {
    catalog_response(&state, &request, CatalogView::All, true)
}

pub async fn retrieve_openai_model(
    State(state): State<AppState>,
    Path(model): Path<String>,
) -> Response {
    let Some(entry) = state.catalog.resolve(&model).filter(|entry| entry.visible) else {
        return error_response(StatusCode::NOT_FOUND, format!("Model '{model}' not found"));
    };
    json_response(StatusCode::OK, openai_model_json(entry))
}

pub async fn list_models(State(state): State<AppState>, request: Request) -> Response {
    let view = match request.uri().path() {
        "/text/models" => CatalogView::Text,
        "/image/models" => CatalogView::ImageAndVideo,
        "/video/models" => CatalogView::Video,
        "/3d/models" => CatalogView::Model3d,
        "/audio/models" => CatalogView::Audio,
        "/embeddings/models" => CatalogView::Embedding,
        _ => CatalogView::All,
    };
    catalog_response(&state, &request, view, false)
}

fn catalog_response(
    state: &AppState,
    request: &Request,
    view: CatalogView,
    openai: bool,
) -> Response {
    let entries = match state.catalog.filtered(request, view) {
        Ok(entries) => entries,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    if openai {
        let data: Vec<Value> = entries.into_iter().map(openai_model_json).collect();
        return json_response(StatusCode::OK, json!({ "object": "list", "data": data }));
    }

    let models: Vec<ModelInfo> = entries.into_iter().map(rich_info).collect();
    let accept = request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let mut response = if accepts_markdown(accept, "application/json") {
        let origin = request_origin(state, request);
        let mut response = Response::new(Body::from(model_list_markdown(&models, &origin)));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/markdown; charset=utf-8"),
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    } else {
        json_response(
            StatusCode::OK,
            Value::Array(models.iter().map(info_json).collect()),
        )
    };
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Accept"));
    response
}

fn rich_info(entry: &Entry) -> ModelInfo {
    let mut info = entry.info.clone();
    if entry.has_fallbacks {
        info.required_safety = Some(entry.fallback_safety.clone());
    }
    info
}

fn info_json(info: &ModelInfo) -> Value {
    let mut value = serde_json::to_value(info).unwrap_or(Value::Null);
    normalize_decimal_quantities(&mut value);
    strip_null_object_fields(&mut value);
    if let Some(health) = value.get_mut("health").and_then(Value::as_object_mut) {
        health.entry("success_rate").or_insert(Value::Null);
    }
    value
}

fn normalize_decimal_quantities(value: &mut Value) {
    if let Some(units) = value
        .get_mut("pricing_units")
        .and_then(Value::as_object_mut)
    {
        for unit in units.values_mut() {
            if let Some(quantity) = unit.get_mut("quantity") {
                normalize_decimal_quantity(quantity);
            }
        }
    }
    if let Some(adjustments) = value
        .get_mut("pricing_adjustments")
        .and_then(Value::as_array_mut)
    {
        for adjustment in adjustments {
            if let Some(quantity) = adjustment.get_mut("quantity") {
                normalize_decimal_quantity(quantity);
            }
        }
    }
}

fn normalize_decimal_quantity(value: &mut Value) {
    let Value::String(text) = value else {
        return;
    };
    if let Ok(number) = serde_json::from_str::<Value>(text) {
        if number.is_number() {
            *value = number;
        }
    }
}

fn strip_null_object_fields(value: &mut Value) {
    match value {
        Value::Object(object) => {
            object.retain(|_, value| !value.is_null());
            for value in object.values_mut() {
                strip_null_object_fields(value);
            }
        }
        Value::Array(values) => {
            for value in values {
                strip_null_object_fields(value);
            }
        }
        _ => {}
    }
}

fn openai_model_json(entry: &Entry) -> Value {
    let mut info = entry.info.clone();
    info.required_safety = Some(entry.fallback_safety.clone());
    let info_value = info_json(&info);
    let source = info_value.as_object().cloned().unwrap_or_default();
    let mut output = Map::new();
    output.insert(
        "id".to_owned(),
        source.get("name").cloned().unwrap_or(Value::Null),
    );
    output.insert("object".to_owned(), json!("model"));
    output.insert(
        "created".to_owned(),
        json!(entry.definition.added_date.div_euclid(1000)),
    );
    output.insert(
        "owned_by".to_owned(),
        source.get("publisher").cloned().unwrap_or(Value::Null),
    );
    for key in [
        "aliases",
        "category",
        "community",
        "title",
        "description",
        "input_modalities",
        "output_formats",
        "output_modalities",
        "paid_only",
        "pricing",
        "pricing_units",
        "pricing_variants",
        "pricing_default_label",
        "pricing_dimensions",
        "pricing_adjustments",
        "supported_parameters",
        "video_capabilities",
        "min_duration",
        "max_duration",
        "default_duration",
        "allowed_durations",
        "resolutions",
        "aspect_ratios",
        "sizes",
        "voices",
        "max_reference_images",
        "max_reference_videos",
        "max_reference_audios",
        "audio_input_constraints",
        "transcription_options",
        "per_user_rpm",
        "flat_rate",
        "health",
    ] {
        copy_field(&mut output, &source, key);
    }

    let mut tags = vec![json!({ "name": source.get("category").cloned().unwrap_or(Value::Null) })];
    if source.get("community").and_then(Value::as_bool) == Some(true) {
        tags.push(json!({ "name": "community" }));
    }
    if source.get("agent").and_then(Value::as_bool) == Some(true) {
        tags.push(json!({ "name": "agent" }));
    }
    output.insert("tags".to_owned(), Value::Array(tags));
    output.insert(
        "required_safety".to_owned(),
        source
            .get("required_safety")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    output.insert(
        "supported_endpoints".to_owned(),
        json!(entry.supported_endpoints),
    );
    for key in [
        "agent",
        "base_model",
        "mcp_servers",
        "is_specialized",
        "tools",
        "reasoning",
        "alpha",
    ] {
        if source.get(key).is_some_and(truthy) {
            copy_field(&mut output, &source, key);
        }
    }
    if source.get("supports_streaming").and_then(Value::as_bool) == Some(false) {
        copy_field(&mut output, &source, "supports_streaming");
    }
    if source.get("context_length").is_some_and(truthy) {
        copy_field(&mut output, &source, "context_length");
    }
    output.insert(
        "top_provider".to_owned(),
        json!({
            "max_completion_tokens": source.get("max_completion_tokens").cloned().unwrap_or(Value::Null)
        }),
    );
    output.insert(
        "capabilities".to_owned(),
        source
            .get("capabilities")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    Value::Object(output)
}

fn copy_field(output: &mut Map<String, Value>, source: &Map<String, Value>, key: &str) {
    if let Some(value) = source.get(key) {
        output.insert(key.to_owned(), value.clone());
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let mut response = Json(value).into_response();
    *response.status_mut() = status;
    response
}

fn error_response(status: StatusCode, message: String) -> Response {
    json_response(status, json!({ "error": { "message": message } }))
}

fn accepts_markdown(accept: &str, alternative: &str) -> bool {
    let mut weights: HashMap<String, f64> = HashMap::new();
    for range in accept.to_lowercase().split(',') {
        let mut parts = range.split(';').map(str::trim);
        let media_type = parts.next().unwrap_or_default();
        let quality = parts
            .find(|part| part.starts_with("q="))
            .map(|part| {
                let value = &part[2..];
                if value.is_empty() {
                    0.0
                } else {
                    value.parse::<f64>().unwrap_or(f64::NAN)
                }
            })
            .unwrap_or(1.0);
        if (0.0..=1.0).contains(&quality) {
            weights
                .entry(media_type.to_owned())
                .and_modify(|current| *current = current.max(quality))
                .or_insert(quality);
        }
    }
    let markdown = weights.get("text/markdown").copied().unwrap_or(0.0);
    let other = weights
        .get(alternative)
        .or_else(|| weights.get("application/*"))
        .or_else(|| weights.get("*/*"))
        .copied()
        .unwrap_or(0.0);
    markdown > 0.0 && markdown >= other
}

fn model_list_markdown(models: &[ModelInfo], origin: &str) -> String {
    let mut lines = vec![
        "# Pollinations models".to_owned(),
        String::new(),
        format!("> {} models. Prices are in US dollars, one entry per billed unit, as the model's registry entry gives them. `free` means the model bills nothing; `varies` means it has no base rate. Pricing variants and extra fees are only in the JSON catalog.", models.len()),
        String::new(),
        format!("The full JSON catalog is at {origin}/models. Narrow it with `?community=false`, `?community=true`, or `?reliability=all` to keep models the reliability filter removed."),
        String::new(),
    ];
    if models.is_empty() {
        lines.push("No models matched this request.".to_owned());
        lines.push(String::new());
        return lines.join("\n");
    }

    let mut groups: Vec<(Category, Vec<&ModelInfo>)> = Vec::new();
    for info in models {
        if let Some((_, group)) = groups
            .iter_mut()
            .find(|(category, _)| *category == info.category)
        {
            group.push(info);
        } else {
            groups.push((info.category, vec![info]));
        }
    }
    for (category, group) in groups {
        lines.push(format!("## {} ({})", category.as_str(), group.len()));
        lines.push(String::new());
        lines.push("| model | aliases | publisher | rpm | pricing | flags |".to_owned());
        lines.push("| --- | --- | --- | --- | --- | --- |".to_owned());
        for info in group {
            lines.push(format!(
                "| {} | {} | {} | {} | {} | {} |",
                cell(&info.name),
                cell(&info.aliases.join(", ")),
                cell(&info.publisher),
                info.per_user_rpm
                    .map(|rpm| rpm.to_string())
                    .unwrap_or_default(),
                price_cell(info),
                flag_cell(info),
            ));
        }
        lines.push(String::new());
    }
    lines.join("\n")
}

fn cell(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('|', "\\|");
    escaped
        .split('\n')
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(" ")
}

fn price_cell(info: &ModelInfo) -> String {
    let mut entries = Vec::new();
    for (field, value) in &info.pricing {
        if field == "currency" {
            continue;
        }
        let unit = info
            .pricing_units
            .as_ref()
            .and_then(|units| UsageType::from_name(field).and_then(|kind| units.get(&kind)));
        if let Some(unit) = unit {
            let rate = Decimal::from_str(value)
                .or_else(|_| Decimal::from_scientific(value))
                .map(|value| value * unit.quantity.unwrap_or(Decimal::ONE))
                .map(to_fixed_point)
                .unwrap_or_else(|_| value.clone());
            let unit_name = match unit.unit {
                pollinations_registry::PriceUnit::Megapixel => "megapixel",
                pollinations_registry::PriceUnit::Token => "token",
                pollinations_registry::PriceUnit::Byte => "byte",
            };
            entries.push(format!("{field}={rate}/{unit_name}"));
        } else {
            entries.push(format!("{field}={value}"));
        }
    }
    if !entries.is_empty() {
        return cell(&entries.join(" "));
    }
    if pollinations_registry::has_free_pricing(info) {
        "free".to_owned()
    } else {
        "varies".to_owned()
    }
}

fn flag_cell(info: &ModelInfo) -> String {
    let mut flags = Vec::new();
    if info.community {
        flags.push("community");
    }
    if info.paid_only {
        flags.push("paid-only");
    }
    if info.agent == Some(true) {
        flags.push("agent");
    }
    flags.join(", ")
}
