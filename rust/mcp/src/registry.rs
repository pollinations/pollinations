use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::dispatch::{RequestContext, ToolError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKind {
    All,
    Text,
    Image,
    Video,
    Audio,
    Embedding,
    Model3d,
}

impl ModelKind {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "all" => Some(Self::All),
            "text" => Some(Self::Text),
            "image" => Some(Self::Image),
            "video" => Some(Self::Video),
            "audio" => Some(Self::Audio),
            "embedding" => Some(Self::Embedding),
            "3d" => Some(Self::Model3d),
            _ => None,
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Self::All => "/models",
            Self::Text => "/text/models",
            Self::Image => "/image/models",
            Self::Video => "/video/models",
            Self::Audio => "/audio/models",
            Self::Embedding => "/embeddings/models",
            Self::Model3d => "/3d/models",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Text => "text",
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
            Self::Embedding => "embedding",
            Self::Model3d => "3D",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ModelInfo {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            aliases: None,
            extra: Map::new(),
        }
    }

    pub fn with_aliases(mut self, aliases: Vec<String>) -> Self {
        self.aliases = Some(aliases);
        self
    }

    pub fn matches(&self, name: &str) -> bool {
        self.name == name
            || self
                .aliases
                .as_ref()
                .map(|aliases| aliases.iter().any(|alias| alias == name))
                .unwrap_or(false)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistryView {
    Keyed,
    Public,
}

#[derive(Debug, Clone, Copy)]
pub struct RegistryRequest<'a> {
    pub kind: ModelKind,
    pub view: RegistryView,
    pub context: Option<&'a RequestContext>,
    pub reliability_all: bool,
}

pub trait RegistryAdapter {
    fn fetch_models(&self, request: RegistryRequest<'_>) -> Result<Vec<ModelInfo>, ToolError>;
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelValidation {
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<Vec<String>>,
    #[serde(
        rename = "availableCount",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub available_count: Option<usize>,
}

impl ModelValidation {
    pub fn valid(model: Option<ModelInfo>) -> Self {
        Self {
            valid: true,
            model,
            error: None,
            suggestions: None,
            available_count: None,
        }
    }

    pub fn invalid(
        kind: ModelKind,
        unknown: &str,
        suggestions: Vec<String>,
        available_count: usize,
    ) -> Self {
        Self {
            valid: false,
            model: None,
            error: Some(format!("Unknown {} model \"{}\".", kind.label(), unknown)),
            suggestions: Some(suggestions),
            available_count: Some(available_count),
        }
    }
}

pub fn validate_model(
    adapter: &dyn RegistryAdapter,
    kind: ModelKind,
    model_name: &str,
    context: Option<&RequestContext>,
) -> Result<ModelValidation, ToolError> {
    if model_name.is_empty() {
        return Ok(ModelValidation::valid(None));
    }

    let keyed = adapter.fetch_models(RegistryRequest {
        kind,
        view: RegistryView::Keyed,
        context,
        reliability_all: true,
    })?;
    let names = model_names(model_name);
    let mut unknown = names
        .iter()
        .filter(|name| find_model(&keyed, Some(name.as_str())).is_none())
        .cloned()
        .collect::<Vec<_>>();

    let public = if !unknown.is_empty() && context.is_some() {
        adapter.fetch_models(RegistryRequest {
            kind,
            view: RegistryView::Public,
            context: None,
            reliability_all: true,
        })?
    } else {
        Vec::new()
    };
    unknown.retain(|name| find_model(&public, Some(name.as_str())).is_none());

    if unknown.is_empty() {
        let first = names.first().map(String::as_str);
        let model = find_model(&keyed, first)
            .or_else(|| find_model(&public, first))
            .cloned();
        return Ok(ModelValidation::valid(model));
    }

    let mut all_names = Vec::new();
    for model in &keyed {
        all_names.push(model.name.clone());
        if let Some(aliases) = &model.aliases {
            all_names.extend(aliases.iter().cloned());
        }
    }
    let lower = unknown[0].to_lowercase();
    let mut suggestions = all_names
        .iter()
        .filter(|name| {
            let candidate = name.to_lowercase();
            candidate.contains(&lower) || lower.contains(&candidate)
        })
        .take(3)
        .cloned()
        .collect::<Vec<_>>();
    if suggestions.is_empty() {
        suggestions = all_names.iter().take(5).cloned().collect();
    }

    Ok(ModelValidation::invalid(
        kind,
        &unknown[0],
        suggestions,
        keyed.len(),
    ))
}

fn model_names(model_name: &str) -> Vec<String> {
    if model_name.contains(',') {
        model_name
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .collect()
    } else {
        vec![model_name.to_owned()]
    }
}

fn find_model<'a>(models: &'a [ModelInfo], name: Option<&str>) -> Option<&'a ModelInfo> {
    let name = name?;
    models.iter().find(|model| model.matches(name))
}
