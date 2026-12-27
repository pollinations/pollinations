use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use super::{
    normalize_community_endpoint_advertised, normalize_community_endpoint_input_modalities,
    CommunityEndpointAdvertised, CommunityEndpointApi, CommunityEndpointImagePricing,
    CommunityEndpointModality, CommunityEndpointPriceKey, CommunityEndpointPrices,
    EndpointAgentCapability, ListingType,
};
use crate::domain::{ModelCategory, ModelInputModality, ModelOutputModality};
use crate::openapi::McpServerId;
use crate::registry::UsageType;
use crate::{require, Field, ValidationError, ValidationResult};

pub const MAX_FALLBACK_TARGETS: usize = 3;
pub const PROMPT_AGENT_BASE_URL_PLACEHOLDER: &str =
    "https://agent-runtime.invalid/api/agent-runtime/v1";
pub const CODE_AGENT_BASE_URL_PLACEHOLDER: &str = "https://code-agent-runtime.invalid/v1/responses";

pub type BuiltinMcpServerId = McpServerId;

pub const LISTING_TYPES: [ListingType; 4] = [
    ListingType::Proxy,
    ListingType::PromptAgent,
    ListingType::CodeAgent,
    ListingType::EndpointAgent,
];

pub const MCP_SERVER_IDS: [McpServerId; 15] = [
    McpServerId::Pollinations,
    McpServerId::AskJev,
    McpServerId::Ffmpeg,
    McpServerId::Exa,
    McpServerId::Composio,
    McpServerId::Computer,
    McpServerId::Machines,
    McpServerId::Calculators,
    McpServerId::Network,
    McpServerId::Packages,
    McpServerId::News,
    McpServerId::Research,
    McpServerId::PollinationsCode,
    McpServerId::Repo,
    McpServerId::Visuals,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommunityEndpointPriceField {
    pub key: CommunityEndpointPriceKey,
    pub usage_type: UsageType,
    pub label: &'static str,
    pub price_unit: &'static str,
    pub raw_usage_paths: &'static [&'static str],
}

pub const COMMUNITY_TEXT_PRICE_FIELDS: [CommunityEndpointPriceField; 8] = [
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptTextPrice,
        usage_type: UsageType::PromptTextTokens,
        label: "Prompt text",
        price_unit: "million",
        raw_usage_paths: &["prompt_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptCachedPrice,
        usage_type: UsageType::PromptCachedTokens,
        label: "Prompt cached",
        price_unit: "million",
        raw_usage_paths: &[
            "prompt_tokens_details.cached_tokens",
            "cache_read_input_tokens",
        ],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptCacheWritePrice,
        usage_type: UsageType::PromptCacheWriteTokens,
        label: "Prompt cache write",
        price_unit: "million",
        raw_usage_paths: &[
            "prompt_tokens_details.cache_write_tokens",
            "prompt_tokens_details.cache_creation_input_tokens",
            "cache_creation_input_tokens",
        ],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptAudioPrice,
        usage_type: UsageType::PromptAudioTokens,
        label: "Prompt audio",
        price_unit: "million",
        raw_usage_paths: &["prompt_tokens_details.audio_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptImagePrice,
        usage_type: UsageType::PromptImageTokens,
        label: "Prompt image",
        price_unit: "million",
        raw_usage_paths: &["prompt_tokens_details.image_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::CompletionTextPrice,
        usage_type: UsageType::CompletionTextTokens,
        label: "Completion text",
        price_unit: "million",
        raw_usage_paths: &["completion_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::CompletionReasoningPrice,
        usage_type: UsageType::CompletionReasoningTokens,
        label: "Completion reasoning",
        price_unit: "million",
        raw_usage_paths: &["completion_tokens_details.reasoning_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::CompletionAudioPrice,
        usage_type: UsageType::CompletionAudioTokens,
        label: "Completion audio",
        price_unit: "million",
        raw_usage_paths: &["completion_tokens_details.audio_tokens"],
    },
];

pub const COMMUNITY_IMAGE_PRICE_FIELD: CommunityEndpointPriceField = CommunityEndpointPriceField {
    key: CommunityEndpointPriceKey::CompletionImagePrice,
    usage_type: UsageType::CompletionImageTokens,
    label: "Generated image",
    price_unit: "image",
    raw_usage_paths: &["images"],
};

pub const COMMUNITY_IMAGE_TOKEN_PRICE_FIELDS: [CommunityEndpointPriceField; 3] = [
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptTextPrice,
        usage_type: UsageType::PromptTextTokens,
        label: "Prompt text",
        price_unit: "million",
        raw_usage_paths: &["input_tokens_details.text_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptImagePrice,
        usage_type: UsageType::PromptImageTokens,
        label: "Prompt image",
        price_unit: "million",
        raw_usage_paths: &["input_tokens_details.image_tokens"],
    },
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::CompletionImagePrice,
        usage_type: UsageType::CompletionImageTokens,
        label: "Generated image",
        price_unit: "million",
        raw_usage_paths: &["output_tokens"],
    },
];

pub const COMMUNITY_TRANSCRIPTION_PRICE_FIELD: CommunityEndpointPriceField =
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptAudioPrice,
        usage_type: UsageType::PromptAudioSeconds,
        label: "Prompt audio",
        price_unit: "second",
        raw_usage_paths: &["duration"],
    };

pub const COMMUNITY_VIDEO_PRICE_FIELD: CommunityEndpointPriceField = CommunityEndpointPriceField {
    key: CommunityEndpointPriceKey::CompletionVideoPrice,
    usage_type: UsageType::CompletionVideoSeconds,
    label: "Generated video",
    price_unit: "video_second",
    raw_usage_paths: &["duration"],
};

pub const COMMUNITY_SPEECH_PRICE_FIELD: CommunityEndpointPriceField = CommunityEndpointPriceField {
    key: CommunityEndpointPriceKey::CompletionAudioPrice,
    usage_type: UsageType::CompletionAudioTokens,
    label: "Generated audio",
    price_unit: "million",
    raw_usage_paths: &["completionAudioTokens"],
};

pub const COMMUNITY_EMBEDDING_PRICE_FIELD: CommunityEndpointPriceField =
    CommunityEndpointPriceField {
        key: CommunityEndpointPriceKey::PromptTextPrice,
        usage_type: UsageType::PromptTextTokens,
        label: "Prompt text",
        price_unit: "million",
        raw_usage_paths: &["prompt_tokens"],
    };

pub const COMMUNITY_IMAGE_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 1] =
    [COMMUNITY_IMAGE_PRICE_FIELD];
pub const COMMUNITY_TRANSCRIPTION_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 1] =
    [COMMUNITY_TRANSCRIPTION_PRICE_FIELD];
pub const COMMUNITY_VIDEO_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 1] =
    [COMMUNITY_VIDEO_PRICE_FIELD];
pub const COMMUNITY_SPEECH_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 1] =
    [COMMUNITY_SPEECH_PRICE_FIELD];
pub const COMMUNITY_EMBEDDING_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 1] =
    [COMMUNITY_EMBEDDING_PRICE_FIELD];

/// The complete stored-field list has eleven entries because transcription
/// reuses `promptAudioPrice`; the public price record itself has ten keys.
pub const COMMUNITY_ENDPOINT_PRICE_FIELDS: [CommunityEndpointPriceField; 11] = [
    COMMUNITY_TEXT_PRICE_FIELDS[0],
    COMMUNITY_TEXT_PRICE_FIELDS[1],
    COMMUNITY_TEXT_PRICE_FIELDS[2],
    COMMUNITY_TEXT_PRICE_FIELDS[3],
    COMMUNITY_TEXT_PRICE_FIELDS[4],
    COMMUNITY_TEXT_PRICE_FIELDS[5],
    COMMUNITY_TEXT_PRICE_FIELDS[6],
    COMMUNITY_TEXT_PRICE_FIELDS[7],
    COMMUNITY_IMAGE_PRICE_FIELD,
    COMMUNITY_TRANSCRIPTION_PRICE_FIELD,
    COMMUNITY_VIDEO_PRICE_FIELD,
];

pub fn community_endpoint_price_fields_for_modality(
    modality: CommunityEndpointModality,
    image_pricing: CommunityEndpointImagePricing,
) -> &'static [CommunityEndpointPriceField] {
    match modality {
        CommunityEndpointModality::Text => &COMMUNITY_TEXT_PRICE_FIELDS,
        CommunityEndpointModality::Image
            if image_pricing == CommunityEndpointImagePricing::Tokens =>
        {
            &COMMUNITY_IMAGE_TOKEN_PRICE_FIELDS
        }
        CommunityEndpointModality::Image => &COMMUNITY_IMAGE_ENDPOINT_PRICE_FIELDS,
        CommunityEndpointModality::Video => &COMMUNITY_VIDEO_ENDPOINT_PRICE_FIELDS,
        CommunityEndpointModality::Transcription => &COMMUNITY_TRANSCRIPTION_ENDPOINT_PRICE_FIELDS,
        CommunityEndpointModality::Speech => &COMMUNITY_SPEECH_ENDPOINT_PRICE_FIELDS,
        CommunityEndpointModality::Embedding => &COMMUNITY_EMBEDDING_ENDPOINT_PRICE_FIELDS,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommunityModalitySpec {
    pub category: ModelCategory,
    pub input_modalities: &'static [ModelInputModality],
    pub output_modalities: &'static [ModelOutputModality],
    pub supported_endpoints: &'static [&'static str],
    pub restrict_definition_endpoints: bool,
}

const ALL_INPUT_MODALITIES: [ModelInputModality; 4] = [
    ModelInputModality::Text,
    ModelInputModality::Image,
    ModelInputModality::Audio,
    ModelInputModality::Video,
];
const IMAGE_INPUT_MODALITIES: [ModelInputModality; 2] =
    [ModelInputModality::Text, ModelInputModality::Image];
const AUDIO_INPUT_MODALITIES: [ModelInputModality; 1] = [ModelInputModality::Audio];
const TEXT_INPUT_MODALITIES: [ModelInputModality; 1] = [ModelInputModality::Text];
const TEXT_OUTPUT_MODALITIES: [ModelOutputModality; 1] = [ModelOutputModality::Text];
const IMAGE_OUTPUT_MODALITIES: [ModelOutputModality; 1] = [ModelOutputModality::Image];
const VIDEO_OUTPUT_MODALITIES: [ModelOutputModality; 1] = [ModelOutputModality::Video];
const AUDIO_OUTPUT_MODALITIES: [ModelOutputModality; 1] = [ModelOutputModality::Audio];
const EMBEDDING_OUTPUT_MODALITIES: [ModelOutputModality; 1] = [ModelOutputModality::Embedding];

static TEXT_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Text,
    input_modalities: &ALL_INPUT_MODALITIES,
    output_modalities: &TEXT_OUTPUT_MODALITIES,
    supported_endpoints: &["/v1/chat/completions", "/text", "/text/{prompt}"],
    restrict_definition_endpoints: false,
};
static IMAGE_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Image,
    input_modalities: &IMAGE_INPUT_MODALITIES,
    output_modalities: &IMAGE_OUTPUT_MODALITIES,
    supported_endpoints: &["/v1/images/generations", "/image/{prompt}"],
    restrict_definition_endpoints: false,
};
static VIDEO_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Video,
    input_modalities: &ALL_INPUT_MODALITIES,
    output_modalities: &VIDEO_OUTPUT_MODALITIES,
    supported_endpoints: &[
        "/v1/images/generations",
        "/image/{prompt}",
        "/video/{prompt}",
    ],
    restrict_definition_endpoints: false,
};
static TRANSCRIPTION_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Audio,
    input_modalities: &AUDIO_INPUT_MODALITIES,
    output_modalities: &TEXT_OUTPUT_MODALITIES,
    supported_endpoints: &["/v1/audio/transcriptions"],
    restrict_definition_endpoints: true,
};
static SPEECH_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Audio,
    input_modalities: &TEXT_INPUT_MODALITIES,
    output_modalities: &AUDIO_OUTPUT_MODALITIES,
    supported_endpoints: &["/v1/audio/speech"],
    restrict_definition_endpoints: true,
};
static EMBEDDING_SPEC: CommunityModalitySpec = CommunityModalitySpec {
    category: ModelCategory::Embedding,
    input_modalities: &TEXT_INPUT_MODALITIES,
    output_modalities: &EMBEDDING_OUTPUT_MODALITIES,
    supported_endpoints: &["/v1/embeddings"],
    restrict_definition_endpoints: false,
};

pub fn community_modality_spec(
    modality: CommunityEndpointModality,
) -> &'static CommunityModalitySpec {
    match modality {
        CommunityEndpointModality::Text => &TEXT_SPEC,
        CommunityEndpointModality::Image => &IMAGE_SPEC,
        CommunityEndpointModality::Video => &VIDEO_SPEC,
        CommunityEndpointModality::Transcription => &TRANSCRIPTION_SPEC,
        CommunityEndpointModality::Speech => &SPEECH_SPEC,
        CommunityEndpointModality::Embedding => &EMBEDDING_SPEC,
    }
}

pub fn community_endpoint_supported_endpoints(
    modality: CommunityEndpointModality,
    input_modalities: &[ModelInputModality],
) -> Vec<String> {
    let spec = community_modality_spec(modality);
    let mut endpoints: Vec<String> = spec
        .supported_endpoints
        .iter()
        .map(|endpoint| (*endpoint).to_string())
        .collect();
    if modality == CommunityEndpointModality::Image
        && input_modalities.contains(&ModelInputModality::Image)
    {
        endpoints.push("/v1/images/edits".to_string());
    }
    endpoints
}

pub fn community_endpoint_prices_for_modality(
    source: &BTreeMap<CommunityEndpointPriceKey, f64>,
    modality: CommunityEndpointModality,
    image_pricing: CommunityEndpointImagePricing,
) -> CommunityEndpointPrices {
    let allowed: Vec<_> = community_endpoint_price_fields_for_modality(modality, image_pricing)
        .iter()
        .map(|field| field.key)
        .collect();
    let mut result = super::community_endpoint_prices(source);
    for key in CommunityEndpointPriceKey::ALL {
        if !allowed.contains(&key) {
            result.set(key, 0.0);
        }
    }
    result
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCommunityEndpointPricesRaw {
    #[serde(default)]
    prompt_text_price: Field<f64>,
    #[serde(default)]
    prompt_cached_price: Field<f64>,
    #[serde(default)]
    prompt_cache_write_price: Field<f64>,
    #[serde(default)]
    prompt_audio_price: Field<f64>,
    #[serde(default)]
    prompt_image_price: Field<f64>,
    #[serde(default)]
    completion_text_price: Field<f64>,
    #[serde(default)]
    completion_reasoning_price: Field<f64>,
    #[serde(default)]
    completion_audio_price: Field<f64>,
    #[serde(default)]
    completion_image_price: Field<f64>,
    #[serde(default)]
    completion_video_price: Field<f64>,
}

impl StoredCommunityEndpointPricesRaw {
    fn get(&self, key: CommunityEndpointPriceKey) -> &Field<f64> {
        match key {
            CommunityEndpointPriceKey::PromptTextPrice => &self.prompt_text_price,
            CommunityEndpointPriceKey::PromptCachedPrice => &self.prompt_cached_price,
            CommunityEndpointPriceKey::PromptCacheWritePrice => &self.prompt_cache_write_price,
            CommunityEndpointPriceKey::PromptAudioPrice => &self.prompt_audio_price,
            CommunityEndpointPriceKey::PromptImagePrice => &self.prompt_image_price,
            CommunityEndpointPriceKey::CompletionTextPrice => &self.completion_text_price,
            CommunityEndpointPriceKey::CompletionReasoningPrice => &self.completion_reasoning_price,
            CommunityEndpointPriceKey::CompletionAudioPrice => &self.completion_audio_price,
            CommunityEndpointPriceKey::CompletionImagePrice => &self.completion_image_price,
            CommunityEndpointPriceKey::CompletionVideoPrice => &self.completion_video_price,
        }
    }

    fn into_prices(self) -> Result<CommunityEndpointPrices, ValidationError> {
        let mut result = CommunityEndpointPrices::default();
        for key in CommunityEndpointPriceKey::ALL {
            let value = match self.get(key) {
                Field::Undefined => 0.0,
                Field::Value(value) if value.is_finite() && *value >= 0.0 => *value,
                Field::Value(_) | Field::Null => {
                    return Err(ValidationError::new(format!(
                        "{key:?} must be a finite nonnegative number"
                    )))
                }
            };
            result.set(key, value);
        }
        Ok(result)
    }
}

fn null_api() -> Field<CommunityEndpointApi> {
    Field::Null
}

fn null_rpm() -> Field<f64> {
    Field::Null
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProxyListingPayloadRaw {
    bearer_token_ciphertext: String,
    #[serde(default = "null_api")]
    api: Field<CommunityEndpointApi>,
    paid_only: bool,
    modality: CommunityEndpointModality,
    image_pricing: CommunityEndpointImagePricing,
    input_modalities: Vec<ModelInputModality>,
    per_user_rpm: Field<f64>,
    fallbacks: Vec<String>,
    #[serde(default)]
    advertised: Field<CommunityEndpointAdvertised>,
    prices: StoredCommunityEndpointPricesRaw,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyListingPayload {
    pub bearer_token_ciphertext: String,
    pub api: Field<CommunityEndpointApi>,
    pub paid_only: bool,
    pub modality: CommunityEndpointModality,
    pub image_pricing: CommunityEndpointImagePricing,
    pub input_modalities: Vec<ModelInputModality>,
    pub per_user_rpm: Field<f64>,
    pub fallbacks: Vec<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub advertised: Field<CommunityEndpointAdvertised>,
    pub prices: CommunityEndpointPrices,
}

fn advertised_is_empty(advertised: &CommunityEndpointAdvertised) -> bool {
    advertised.capabilities.is_undefined()
        && advertised.context_length.is_undefined()
        && advertised.streaming.is_undefined()
}

impl ProxyListingPayload {
    fn from_raw(raw: ProxyListingPayloadRaw) -> Result<Self, ValidationError> {
        if raw.bearer_token_ciphertext.is_empty() {
            return Err(ValidationError::new(
                "bearerTokenCiphertext must not be empty",
            ));
        }
        if raw.input_modalities.is_empty() {
            return Err(ValidationError::new("inputModalities must not be empty"));
        }
        if raw.fallbacks.iter().any(|fallback| fallback.is_empty()) {
            return Err(ValidationError::new(
                "fallbacks must not contain empty model IDs",
            ));
        }
        if matches!(&raw.per_user_rpm, Field::Undefined) {
            return Err(ValidationError::new("perUserRpm is required"));
        }
        if let Field::Value(rpm) = &raw.per_user_rpm {
            if !rpm.is_finite() || *rpm <= 0.0 {
                return Err(ValidationError::new("perUserRpm must be positive"));
            }
        }
        if matches!(&raw.advertised, Field::Null) {
            return Err(ValidationError::new("advertised must not be null"));
        }
        if let Field::Value(advertised) = &raw.advertised {
            advertised.validate()?;
        }
        let has_api = matches!(&raw.api, Field::Value(_));
        if (raw.modality == CommunityEndpointModality::Text) != has_api {
            return Err(ValidationError::new(
                "Text models require an API; other modalities do not accept one",
            ));
        }
        let advertised = normalize_community_endpoint_advertised(
            match &raw.advertised {
                Field::Value(advertised) => Some(advertised),
                _ => None,
            },
            raw.modality,
        );
        let advertised = if advertised_is_empty(&advertised) {
            Field::Undefined
        } else {
            Field::Value(advertised)
        };
        Ok(Self {
            bearer_token_ciphertext: raw.bearer_token_ciphertext,
            api: raw.api,
            paid_only: raw.paid_only,
            modality: raw.modality,
            image_pricing: raw.image_pricing,
            input_modalities: normalize_community_endpoint_input_modalities(
                Some(&raw.input_modalities),
                raw.modality,
            ),
            per_user_rpm: raw.per_user_rpm,
            fallbacks: raw
                .fallbacks
                .into_iter()
                .take(MAX_FALLBACK_TARGETS)
                .collect(),
            advertised,
            prices: raw.prices.into_prices()?,
        })
    }

    pub fn validate(&self) -> ValidationResult {
        require(
            !self.bearer_token_ciphertext.is_empty(),
            "bearerTokenCiphertext must not be empty",
        )?;
        require(
            !self.input_modalities.is_empty(),
            "inputModalities must not be empty",
        )?;
        require(
            self.fallbacks.len() <= MAX_FALLBACK_TARGETS,
            "too many fallbacks",
        )?;
        require(
            self.fallbacks.iter().all(|fallback| !fallback.is_empty()),
            "fallbacks must not contain empty model IDs",
        )?;
        require(
            !matches!(&self.per_user_rpm, Field::Undefined),
            "perUserRpm is required",
        )?;
        if let Field::Value(rpm) = &self.per_user_rpm {
            require(rpm.is_finite() && *rpm > 0.0, "perUserRpm must be positive")?;
        }
        require(
            (self.modality == CommunityEndpointModality::Text)
                == matches!(&self.api, Field::Value(_)),
            "Text models require an API; other modalities do not accept one",
        )?;
        require(
            !matches!(&self.advertised, Field::Null),
            "advertised must not be null",
        )?;
        if let Field::Value(advertised) = &self.advertised {
            advertised.validate()?;
        }
        self.prices.validate()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptAgentListingPayloadRaw {
    system_prompt: String,
    base_model: String,
    #[serde(default)]
    mcp_servers: Vec<McpServerId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAgentListingPayload {
    pub system_prompt: String,
    pub base_model: String,
    pub mcp_servers: Vec<McpServerId>,
}

fn js_string_length(value: &str) -> usize {
    value.encode_utf16().count()
}

impl PromptAgentListingPayload {
    fn from_raw(raw: PromptAgentListingPayloadRaw) -> Result<Self, ValidationError> {
        let payload = Self {
            system_prompt: raw.system_prompt.trim().to_string(),
            base_model: raw.base_model.trim().to_string(),
            mcp_servers: raw.mcp_servers,
        };
        payload.validate()?;
        Ok(payload)
    }

    pub fn validate(&self) -> ValidationResult {
        require(
            (1..=8000).contains(&js_string_length(self.system_prompt.trim())),
            "systemPrompt must contain 1-8000 characters",
        )?;
        require(
            (1..=253).contains(&js_string_length(self.base_model.trim())),
            "baseModel must contain 1-253 characters",
        )?;
        require(
            self.mcp_servers.len() <= MCP_SERVER_IDS.len(),
            "too many MCP servers",
        )?;
        require(
            !self
                .mcp_servers
                .iter()
                .enumerate()
                .any(|(index, server)| self.mcp_servers[..index].contains(server)),
            "Duplicate MCP servers are not allowed",
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodeAgentListingPayloadRaw {
    repository: String,
    deployed_commit_sha: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeAgentListingPayload {
    pub repository: String,
    pub deployed_commit_sha: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeAgentInput {
    pub repository: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodeAgentInputRaw {
    repository: String,
}

pub fn normalize_github_repository(value: &str) -> Result<String, ValidationError> {
    let url = Url::parse(value.trim())
        .map_err(|_| ValidationError::new("Repository must be an HTTPS GitHub repository URL"))?;
    let path = url.path().strip_suffix(".git").unwrap_or(url.path());
    let parts: Vec<_> = path.split('/').filter(|part| !part.is_empty()).collect();
    let valid = url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none_or(|query| query.is_empty())
        && url.fragment().is_none_or(|fragment| fragment.is_empty())
        && parts.len() == 2;
    if !valid {
        return Err(ValidationError::new(
            "Repository must be an HTTPS GitHub repository URL",
        ));
    }
    Ok(format!("https://github.com/{}/{}", parts[0], parts[1]))
}

impl CodeAgentListingPayload {
    fn from_raw(raw: CodeAgentListingPayloadRaw) -> Result<Self, ValidationError> {
        let payload = Self {
            repository: normalize_github_repository(&raw.repository)?,
            deployed_commit_sha: raw.deployed_commit_sha,
        };
        payload.validate()?;
        Ok(payload)
    }

    pub fn validate(&self) -> ValidationResult {
        require(
            matches!(
                normalize_github_repository(&self.repository),
                Ok(normalized) if normalized == self.repository
            ),
            "Repository must be an HTTPS GitHub repository URL",
        )?;
        require(
            self.deployed_commit_sha.len() == 40
                && self.deployed_commit_sha.chars().all(|character| {
                    character.is_ascii_hexdigit() && !character.is_ascii_uppercase()
                }),
            "deployedCommitSha must be a lowercase 40-character commit SHA",
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EndpointAgentListingPayloadRaw {
    #[serde(default = "null_rpm")]
    per_user_rpm: Field<f64>,
    api: CommunityEndpointApi,
    #[serde(default)]
    input_modalities: Field<Vec<ModelInputModality>>,
    #[serde(default)]
    output_modalities: Field<Vec<ModelOutputModality>>,
    #[serde(default)]
    capabilities: Field<Vec<EndpointAgentCapability>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointAgentListingPayload {
    pub per_user_rpm: Field<f64>,
    pub api: CommunityEndpointApi,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub input_modalities: Field<Vec<ModelInputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub output_modalities: Field<Vec<ModelOutputModality>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub capabilities: Field<Vec<EndpointAgentCapability>>,
}

fn validate_optional_array<T>(
    name: &str,
    value: Field<&Vec<T>>,
    maximum: usize,
    allow_empty: bool,
) -> ValidationResult {
    match value {
        Field::Undefined => Ok(()),
        Field::Null => Err(ValidationError::new(format!("{name} must not be null"))),
        Field::Value(values) => {
            require(
                allow_empty || !values.is_empty(),
                format!("{name} must not be empty"),
            )?;
            require(values.len() <= maximum, format!("too many {name}"))
        }
    }
}

impl EndpointAgentListingPayload {
    fn from_raw(raw: EndpointAgentListingPayloadRaw) -> Result<Self, ValidationError> {
        let payload = Self {
            per_user_rpm: raw.per_user_rpm,
            api: raw.api,
            input_modalities: raw.input_modalities,
            output_modalities: raw.output_modalities,
            capabilities: raw.capabilities,
        };
        payload.validate()?;
        Ok(payload)
    }

    pub fn validate(&self) -> ValidationResult {
        require(
            !matches!(&self.per_user_rpm, Field::Undefined),
            "perUserRpm must default to null",
        )?;
        if let Field::Value(rpm) = &self.per_user_rpm {
            require(rpm.is_finite() && *rpm > 0.0, "perUserRpm must be positive")?;
        }
        validate_optional_array("inputModalities", self.input_modalities.as_ref(), 4, false)?;
        validate_optional_array(
            "outputModalities",
            self.output_modalities.as_ref(),
            6,
            false,
        )?;
        // Capabilities may be empty; the modality arrays may not.
        validate_optional_array("capabilities", self.capabilities.as_ref(), 5, true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ListingPayload {
    Proxy(ProxyListingPayload),
    PromptAgent(PromptAgentListingPayload),
    CodeAgent(CodeAgentListingPayload),
    EndpointAgent(EndpointAgentListingPayload),
}

pub fn parse_proxy_listing_payload(raw: Option<&str>) -> Option<ProxyListingPayload> {
    let raw: ProxyListingPayloadRaw = serde_json::from_str(raw?).ok()?;
    let payload = ProxyListingPayload::from_raw(raw).ok()?;
    payload.validate().ok()?;
    Some(payload)
}

pub fn parse_prompt_agent_listing_payload(raw: Option<&str>) -> Option<PromptAgentListingPayload> {
    let raw: PromptAgentListingPayloadRaw = serde_json::from_str(raw?).ok()?;
    PromptAgentListingPayload::from_raw(raw).ok()
}

/// Strict input variant of PromptAgentInputSchema. Stored prompt-agent
/// configurations intentionally strip unknown fields instead.
pub fn parse_prompt_agent_input(raw: Option<&str>) -> Option<PromptAgentListingPayload> {
    let value: Value = serde_json::from_str(raw?).ok()?;
    let object = value.as_object()?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "systemPrompt" | "baseModel" | "mcpServers"))
    {
        return None;
    }
    parse_prompt_agent_listing_payload(Some(&value.to_string()))
}

pub fn parse_code_agent_input(raw: Option<&str>) -> Option<CodeAgentInput> {
    let raw: CodeAgentInputRaw = serde_json::from_str(raw?).ok()?;
    Some(CodeAgentInput {
        repository: normalize_github_repository(&raw.repository).ok()?,
    })
}

pub fn parse_code_agent_listing_payload(raw: Option<&str>) -> Option<CodeAgentListingPayload> {
    let raw: CodeAgentListingPayloadRaw = serde_json::from_str(raw?).ok()?;
    CodeAgentListingPayload::from_raw(raw).ok()
}

pub fn parse_endpoint_agent_listing_payload(
    raw: Option<&str>,
) -> Option<EndpointAgentListingPayload> {
    let raw: EndpointAgentListingPayloadRaw = serde_json::from_str(raw?).ok()?;
    EndpointAgentListingPayload::from_raw(raw).ok()
}

pub fn parse_listing_payload(
    listing_type: ListingType,
    raw: Option<&str>,
) -> Option<ListingPayload> {
    match listing_type {
        ListingType::Proxy => parse_proxy_listing_payload(raw).map(ListingPayload::Proxy),
        ListingType::PromptAgent => {
            parse_prompt_agent_listing_payload(raw).map(ListingPayload::PromptAgent)
        }
        ListingType::CodeAgent => {
            parse_code_agent_listing_payload(raw).map(ListingPayload::CodeAgent)
        }
        ListingType::EndpointAgent => {
            parse_endpoint_agent_listing_payload(raw).map(ListingPayload::EndpointAgent)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proxy_payload_defaults_prices_and_truncates_fallbacks() {
        let raw = json!({
            "bearerTokenCiphertext": "ciphertext",
            "api": "chat_completions",
            "paidOnly": false,
            "modality": "text",
            "imagePricing": "request",
            "inputModalities": ["image", "text", "image"],
            "perUserRpm": null,
            "fallbacks": ["a", "b", "c", "d"],
            "prices": { "promptTextPrice": 2.5 }
        })
        .to_string();
        let payload = parse_proxy_listing_payload(Some(&raw)).unwrap();
        assert_eq!(
            payload.input_modalities,
            [ModelInputModality::Text, ModelInputModality::Image]
        );
        assert_eq!(payload.fallbacks, ["a", "b", "c"]);
        assert_eq!(payload.prices.prompt_text_price, 2.5);
        assert_eq!(payload.prices.completion_video_price, 0.0);
        assert!(matches!(
            payload.api,
            Field::Value(CommunityEndpointApi::ChatCompletions)
        ));
        assert!(payload.advertised.is_undefined());
        let encoded = serde_json::to_value(payload).unwrap();
        assert!(encoded.get("api").is_some());
        assert!(encoded.get("advertised").is_none());
    }

    #[test]
    fn proxy_payload_enforces_api_modality_refinement() {
        let raw = json!({
            "bearerTokenCiphertext": "ciphertext",
            "paidOnly": false,
            "modality": "image",
            "imagePricing": "request",
            "inputModalities": ["text"],
            "perUserRpm": null,
            "fallbacks": [],
            "api": "responses",
            "prices": {}
        })
        .to_string();
        assert!(parse_proxy_listing_payload(Some(&raw)).is_none());
    }

    #[test]
    fn agent_payloads_validate_duplicates_repositories_and_strict_shapes() {
        let duplicate = json!({
            "systemPrompt": "  hello  ",
            "baseModel": " openai/test ",
            "mcpServers": ["ffmpeg", "ffmpeg"]
        })
        .to_string();
        assert!(parse_prompt_agent_listing_payload(Some(&duplicate)).is_none());
        let prompt = json!({ "systemPrompt": " hello ", "baseModel": " model " }).to_string();
        let parsed = parse_prompt_agent_listing_payload(Some(&prompt)).unwrap();
        assert_eq!(parsed.system_prompt, "hello");
        assert!(parsed.mcp_servers.is_empty());
        let prompt_with_unknown = json!({
            "systemPrompt": "hello",
            "baseModel": "model",
            "unknown": true
        })
        .to_string();
        assert!(parse_prompt_agent_listing_payload(Some(&prompt_with_unknown)).is_some());
        assert!(parse_prompt_agent_input(Some(&prompt_with_unknown)).is_none());

        let code = json!({
            "repository": "https://github.com/owner/repo.git",
            "deployedCommitSha": "0123456789abcdef0123456789abcdef01234567"
        })
        .to_string();
        assert_eq!(
            parse_code_agent_listing_payload(Some(&code))
                .unwrap()
                .repository,
            "https://github.com/owner/repo"
        );
        let code_input = json!({ "repository": "https://github.com/owner/repo.git" }).to_string();
        assert_eq!(
            parse_code_agent_input(Some(&code_input))
                .unwrap()
                .repository,
            "https://github.com/owner/repo"
        );
        assert!(parse_code_agent_listing_payload(Some(&code_input)).is_none());
        let unknown = json!({
            "repository": "https://github.com/owner/repo",
            "deployedCommitSha": "0123456789abcdef0123456789abcdef01234567",
            "unexpected": true
        })
        .to_string();
        assert!(parse_code_agent_listing_payload(Some(&unknown)).is_none());
    }

    #[test]
    fn endpoint_agent_defaults_nullable_rpm_and_rejects_null_optional_arrays() {
        let raw = json!({ "api": "chat_completions" }).to_string();
        let payload = parse_endpoint_agent_listing_payload(Some(&raw)).unwrap();
        assert!(matches!(payload.per_user_rpm, Field::Null));
        let raw = json!({ "api": "chat_completions", "inputModalities": null }).to_string();
        assert!(parse_endpoint_agent_listing_payload(Some(&raw)).is_none());
    }
}
