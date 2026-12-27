use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};

pub use crate::shared::billing::{get_available_balance, UserBalance, UNPAID_REQUESTS_AT_ONCE};
use crate::shared::{
    billing::{BalanceBucket, RewardRecord},
    domain::ApiKeyType,
    sdk::account::{
        AccountBalanceBucket, AccountPermission, AccountQuest, AccountQuestState,
        AccountQuestStatus, DailyUsageOptions, DailyUsageRecord, DeveloperEarningsRow,
        DeveloperEarningsSource, EarningsOptions, Site, SiteFile, SiteLimits, UsageFormat,
        UsageGranularity, UsageOptions, UsageRecord,
    },
    Field, JsonObject,
};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

/// Account data returned by the authentication adapter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub github_id: Option<i64>,
    pub github_username: Option<String>,
    pub image: Option<String>,
    pub name: Option<String>,
    pub email: Option<String>,
    pub community_endpoints_allowed: bool,
    pub discord_available: bool,
}

impl Account {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            github_id: None,
            github_username: None,
            image: None,
            name: None,
            email: None,
            community_endpoints_allowed: false,
            discord_available: false,
        }
    }
}

/// Internal key record. `secret` is for the local mock and one-time key
/// responses; route projections never include it in list/update responses.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub user_id: String,
    pub name: Option<String>,
    pub key_type: ApiKeyType,
    pub secret: Option<String>,
    pub start: Option<String>,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub last_request: Option<i64>,
    /// `None` means all models; `Some` is an explicit model allowlist.
    pub allowed_models: Option<Vec<String>>,
    /// `None` means no account permissions for an API key. Sessions have no
    /// key and are treated as account owners by the route layer.
    pub account_permissions: Option<Vec<AccountPermission>>,
    /// `None` means unlimited; publishable app keys use `Some(0)`.
    pub pollen_budget: Option<Decimal>,
    pub quest_pollen_only: bool,
    pub enabled: bool,
    pub metadata: JsonObject,
    pub byop_client_key_id: Option<String>,
    pub byop_client_name: Option<String>,
    pub byop_client_user_id: Option<String>,
}

impl ApiKey {
    pub fn new(
        id: impl Into<String>,
        user_id: impl Into<String>,
        secret: impl Into<String>,
        key_type: ApiKeyType,
    ) -> Self {
        let secret = secret.into();
        let start = key_start(&secret);
        Self {
            id: id.into(),
            user_id: user_id.into(),
            name: None,
            key_type,
            secret: Some(secret),
            start: Some(start),
            created_at: 0,
            expires_at: None,
            last_request: None,
            allowed_models: None,
            account_permissions: None,
            pollen_budget: None,
            quest_pollen_only: false,
            enabled: true,
            metadata: JsonObject::new(),
            byop_client_key_id: None,
            byop_client_name: None,
            byop_client_user_id: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Principal {
    pub account: Account,
    pub api_key: Option<ApiKey>,
    pub agent_run: bool,
}

// Billing balance types and helpers are re-exported from the shared module.

/// PATCH /api/account/keys/:id. `Field` preserves omitted versus null.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateKeyOptions {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub allowed_models: Field<Vec<String>>,
    #[serde(default)]
    pub pollen_budget: Field<f64>,
    #[serde(default)]
    pub quest_pollen_only: Option<bool>,
    #[serde(default)]
    pub account_permissions: Field<Vec<AccountPermission>>,
    #[serde(default)]
    pub expires_at: Field<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct UsageQuery {
    pub format: Option<UsageFormat>,
    pub limit: Option<u64>,
    pub before: Option<String>,
    pub before_event_id: Option<String>,
    pub days: Option<u64>,
    pub granularity: Option<UsageGranularity>,
    pub period: Option<String>,
    pub timezone: Option<String>,
    pub api_key_ids: Option<String>,
    pub models: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct DailyUsageQuery {
    pub format: Option<UsageFormat>,
    pub days: Option<u64>,
    pub granularity: Option<UsageGranularity>,
    pub period: Option<String>,
    pub timezone: Option<String>,
    pub api_key_ids: Option<String>,
}

/// Persistence input for detailed usage. Calendar interpretation belongs to
/// the persistence adapter; the route only validates and forwards the options.
#[derive(Clone, Debug)]
pub struct UsageRequest {
    pub user_id: String,
    pub api_key_ids: Vec<String>,
    pub models: Vec<String>,
    pub options: UsageOptions,
    pub timezone: String,
}

#[derive(Clone, Debug)]
pub struct DailyUsageRequest {
    pub user_id: String,
    pub options: DailyUsageOptions,
    pub timezone: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct EarningsQuery {
    pub format: Option<UsageFormat>,
    pub days: Option<u64>,
    pub granularity: Option<UsageGranularity>,
    pub period: Option<String>,
    pub timezone: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct EarningsTransactionsQuery {
    pub limit: Option<u64>,
    pub before: Option<String>,
    pub before_event_id: Option<String>,
    pub before_source: Option<String>,
    pub before_entity_id: Option<String>,
    pub days: Option<u64>,
    pub granularity: Option<UsageGranularity>,
    pub period: Option<String>,
    pub timezone: Option<String>,
}

#[derive(Clone, Debug)]
pub struct EarningsRequest {
    pub user_id: String,
    pub options: EarningsOptions,
    pub timezone: String,
}

#[derive(Clone, Debug)]
pub struct EarningsTransactionsRequest {
    pub user_id: String,
    pub options: EarningsOptions,
    pub limit: u64,
    pub before: Option<String>,
    pub before_event_id: Option<String>,
    pub before_source: Option<String>,
    pub before_entity_id: Option<String>,
    pub timezone: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EarningsTransaction {
    pub timestamp: String,
    pub cursor_event_id: String,
    pub cursor_source: String,
    pub cursor_entity_id: String,
    pub entity_name: String,
    pub model: Option<String>,
    pub meter_source: Option<String>,
    pub pollen_earned: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EarningsTransactionResponse {
    pub transactions: Vec<EarningsTransaction>,
    pub count: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestProgress {
    pub quest_id: String,
    pub current: f64,
    pub target: f64,
    pub unit: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestCheckResult {
    pub success: bool,
    pub recorded: usize,
    pub progress: Vec<QuestProgress>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedApp {
    pub name: String,
    pub emoji: Option<String>,
    pub description: String,
    pub web_url: String,
    pub screenshot_url: Option<String>,
    pub category: Option<String>,
    pub platforms: Vec<String>,
    pub repository_url: Option<String>,
    pub issue_url: Option<String>,
    pub approved_date: Option<String>,
    pub byop: bool,
    #[serde(rename = "requests24h")]
    pub requests_24h: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub model: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub visibility: String,
    pub r#type: String,
    pub required_safety_features: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(flatten)]
    pub config: JsonObject,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdatePromptAgentPatch {
    pub name: Field<String>,
    pub visibility: Field<String>,
    pub title: Field<String>,
    pub description: Field<String>,
    pub system_prompt: Field<String>,
    pub base_model: Field<String>,
    pub mcp_servers: Field<Vec<String>>,
    pub required_safety_features: Field<Vec<String>>,
}

const MCP_SERVER_IDS: [&str; 15] = [
    "pollinations",
    "ask-jev",
    "ffmpeg",
    "exa",
    "composio",
    "computer",
    "machines",
    "calculators",
    "network",
    "packages",
    "news",
    "research",
    "pollinations-code",
    "repo",
    "visuals",
];

const SAFETY_FEATURES: [&str; 5] = ["privacy", "secrets", "sexual", "violence", "shield"];

fn reject_null<T>(field: &Field<T>, name: &str) -> Result<(), String> {
    if matches!(field, Field::Null) {
        Err(format!("{name} must not be null"))
    } else {
        Ok(())
    }
}

fn js_string_length(value: &str) -> usize {
    value.encode_utf16().count()
}

impl UpdatePromptAgentPatch {
    pub fn validate(&self) -> Result<(), String> {
        reject_null(&self.name, "name")?;
        reject_null(&self.visibility, "visibility")?;
        reject_null(&self.title, "title")?;
        reject_null(&self.description, "description")?;
        reject_null(&self.system_prompt, "systemPrompt")?;
        reject_null(&self.base_model, "baseModel")?;
        reject_null(&self.mcp_servers, "mcpServers")?;
        reject_null(&self.required_safety_features, "requiredSafetyFeatures")?;

        if let Field::Value(value) = &self.name {
            let name = value.trim();
            if !(1..=120).contains(&js_string_length(name))
                || !name.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | ':' | '-')
                })
            {
                return Err("invalid agent name".to_owned());
            }
        }
        if let Field::Value(value) = &self.visibility {
            if !["private", "unlisted", "public"].contains(&value.as_str()) {
                return Err("invalid agent visibility".to_owned());
            }
        }
        if let Field::Value(value) = &self.title {
            let length = js_string_length(value.trim());
            if !(1..=42).contains(&length) {
                return Err("title must contain 1-42 characters".to_owned());
            }
        }
        if let Field::Value(value) = &self.description {
            if js_string_length(value.trim()) > 1000 {
                return Err("description must contain at most 1000 characters".to_owned());
            }
        }
        if let Field::Value(value) = &self.system_prompt {
            let length = js_string_length(value.trim());
            if !(1..=8000).contains(&length) {
                return Err("systemPrompt must contain 1-8000 characters".to_owned());
            }
        }
        if let Field::Value(value) = &self.base_model {
            let length = js_string_length(value.trim());
            if !(1..=253).contains(&length) {
                return Err("baseModel must contain 1-253 characters".to_owned());
            }
        }
        if let Field::Value(servers) = &self.mcp_servers {
            if servers.len() > MCP_SERVER_IDS.len() {
                return Err("too many MCP servers".to_owned());
            }
            if servers
                .iter()
                .any(|server| !MCP_SERVER_IDS.contains(&server.as_str()))
            {
                return Err("unknown MCP server".to_owned());
            }
            if servers
                .iter()
                .enumerate()
                .any(|(index, server)| servers[..index].contains(server))
            {
                return Err("Duplicate MCP servers are not allowed".to_owned());
            }
        }
        if let Field::Value(features) = &self.required_safety_features {
            if features.len() > SAFETY_FEATURES.len() {
                return Err("too many required safety features".to_owned());
            }
            if features
                .iter()
                .any(|feature| !SAFETY_FEATURES.contains(&feature.as_str()))
            {
                return Err("unknown required safety feature".to_owned());
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreatePromptAgentInput {
    pub name: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_agent_visibility")]
    pub visibility: String,
    #[serde(default)]
    pub required_safety_features: Vec<String>,
    pub system_prompt: String,
    pub base_model: String,
    #[serde(default)]
    pub mcp_servers: Vec<String>,
    #[serde(rename = "type", default = "default_prompt_agent_type")]
    pub r#type: String,
}

fn default_agent_visibility() -> String {
    "private".to_owned()
}

fn default_prompt_agent_type() -> String {
    "prompt_agent".to_owned()
}

impl CreatePromptAgentInput {
    pub fn validate(&self) -> Result<(), String> {
        if self.r#type != "prompt_agent" {
            return Err("only prompt_agent creation is supported".to_owned());
        }
        let name = self.name.trim();
        if !(1..=120).contains(&js_string_length(name))
            || !name.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | ':' | '-')
            })
        {
            return Err("invalid agent name".to_owned());
        }
        if !["private", "unlisted", "public"].contains(&self.visibility.as_str()) {
            return Err("invalid agent visibility".to_owned());
        }
        UpdatePromptAgentPatch {
            name: Field::Undefined,
            visibility: Field::Undefined,
            title: Field::Value(self.title.clone()),
            description: Field::Value(self.description.clone()),
            system_prompt: Field::Value(self.system_prompt.clone()),
            base_model: Field::Value(self.base_model.clone()),
            mcp_servers: Field::Value(self.mcp_servers.clone()),
            required_safety_features: Field::Value(self.required_safety_features.clone()),
        }
        .validate()
    }
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub fn format_timestamp(timestamp: i64) -> String {
    match OffsetDateTime::from_unix_timestamp(timestamp) {
        Ok(value) => value.format(&Rfc3339).unwrap_or_default(),
        Err(_) => String::new(),
    }
}

pub fn parse_timestamp(value: &str) -> Result<i64, String> {
    OffsetDateTime::parse(value, &Rfc3339)
        .map(|value| value.unix_timestamp())
        .map_err(|_| format!("invalid RFC 3339 timestamp: {value}"))
}

pub fn decimal_from_f64(value: f64) -> Result<Decimal, String> {
    if !value.is_finite() || value < 0.0 {
        return Err("amount must be a finite non-negative number".to_owned());
    }
    value
        .to_string()
        .parse()
        .map_err(|_| "amount is outside the supported decimal range".to_owned())
}

pub fn decimal_to_f64(value: Decimal) -> f64 {
    value.to_string().parse().unwrap_or(0.0)
}

pub fn key_start(secret: &str) -> String {
    secret.chars().take(8).collect()
}

/// Construct a zeroed shared usage record for adapters and tests.
pub fn empty_usage_record() -> UsageRecord {
    UsageRecord {
        api_key_id: Field::Null,
        timestamp: String::new(),
        cursor_event_id: String::new(),
        r#type: "generate.text".to_owned(),
        model: String::new(),
        api_key: String::new(),
        api_key_type: "secret".to_owned(),
        meter_source: "pack".to_owned(),
        input_text_tokens: 0.0,
        input_cached_tokens: 0.0,
        input_cache_write_tokens: 0.0,
        input_audio_tokens: 0.0,
        input_audio_seconds: 0.0,
        input_image_tokens: 0.0,
        input_video_tokens: Some(0.0),
        output_text_tokens: 0.0,
        output_reasoning_tokens: 0.0,
        output_audio_tokens: 0.0,
        output_audio_seconds: 0.0,
        output_image_tokens: 0.0,
        output_video_seconds: 0.0,
        cost_usd: 0.0,
        response_time_ms: 0.0,
    }
}

pub fn empty_daily_usage_record() -> DailyUsageRecord {
    DailyUsageRecord {
        api_key_id: None,
        api_key: Field::Null,
        date: String::new(),
        model: String::new(),
        meter_source: "pack".to_owned(),
        requests: 0,
        cost_usd: 0.0,
    }
}

pub fn empty_earnings_row() -> DeveloperEarningsRow {
    DeveloperEarningsRow {
        date: String::new(),
        entity_id: String::new(),
        entity_name: String::new(),
        source: DeveloperEarningsSource::ByopMarkup,
        requests: 0,
        paid_requests: 0,
        tier_requests: 0,
        baseline_price: 0.0,
        pollen_earned: 0.0,
        paid_earned: 0.0,
        tier_earned: 0.0,
        cost_usd: 0.0,
        reward_rate: 0.0,
    }
}

pub fn empty_earnings_transaction() -> EarningsTransaction {
    EarningsTransaction {
        timestamp: String::new(),
        cursor_event_id: String::new(),
        cursor_source: "byop_markup".to_owned(),
        cursor_entity_id: String::new(),
        entity_name: String::new(),
        model: None,
        meter_source: None,
        pollen_earned: 0.0,
    }
}

pub fn empty_quest() -> AccountQuest {
    AccountQuest {
        id: String::new(),
        title: String::new(),
        description: String::new(),
        category: String::new(),
        state: AccountQuestState::Available,
        status: AccountQuestStatus::Open,
        reward_amount: 0.0,
        balance_bucket: AccountBalanceBucket::Tier,
        url: Field::Null,
        reward: Field::Null,
    }
}

pub fn empty_reward() -> RewardRecord {
    RewardRecord {
        id: String::new(),
        idempotency_key: String::new(),
        user_id: None,
        quest_id: None,
        title: String::new(),
        url: None,
        pollen_amount: Decimal::ZERO,
        balance_bucket: BalanceBucket::Tier,
        earned_at: 0,
        claimed_at: None,
    }
}

pub fn empty_listed_app() -> ListedApp {
    ListedApp {
        name: String::new(),
        emoji: None,
        description: String::new(),
        web_url: String::new(),
        screenshot_url: None,
        category: None,
        platforms: Vec::new(),
        repository_url: None,
        issue_url: None,
        approved_date: None,
        byop: false,
        requests_24h: None,
    }
}

pub fn empty_agent() -> Agent {
    Agent {
        id: String::new(),
        name: String::new(),
        model: None,
        title: String::new(),
        description: None,
        visibility: "private".to_owned(),
        r#type: "prompt_agent".to_owned(),
        required_safety_features: Vec::new(),
        created_at: String::new(),
        updated_at: String::new(),
        config: JsonObject::new(),
    }
}

pub fn empty_site() -> Site {
    Site {
        name: String::new(),
        url: String::new(),
        created_at: String::new(),
        published_at: Field::Null,
        blocked: false,
    }
}

/// Small registry projection used by Enter's adapter boundary. The full model
/// registry remains in its own crate; Enter only asks whether a model is usable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRegistryEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default = "default_model_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

fn default_model_enabled() -> bool {
    true
}

impl ModelRegistryEntry {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            name: None,
            category: None,
            enabled: true,
            capabilities: Vec::new(),
        }
    }
}

pub type ModelInfo = ModelRegistryEntry;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitDecision {
    pub allowed: bool,
    pub retry_after: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedCodeAgentRepository {
    pub repository: String,
    pub name: String,
    pub description: Option<String>,
    pub deployed_commit_sha: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateCodeAgentInput {
    pub repository: String,
    #[serde(rename = "type", default = "default_code_agent_type")]
    pub r#type: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_agent_visibility")]
    pub visibility: String,
    #[serde(default)]
    pub required_safety_features: Vec<String>,
}

fn default_code_agent_type() -> String {
    "code_agent".to_owned()
}

impl CreateCodeAgentInput {
    pub fn validate(&self) -> Result<(), String> {
        if self.r#type != "code_agent" {
            return Err("only code_agent creation is supported".to_owned());
        }
        normalize_github_repository(&self.repository)?;
        UpdatePromptAgentPatch {
            name: Field::Undefined,
            visibility: Field::Value(self.visibility.clone()),
            title: Field::Undefined,
            description: Field::Value(self.description.clone()),
            system_prompt: Field::Undefined,
            base_model: Field::Undefined,
            mcp_servers: Field::Undefined,
            required_safety_features: Field::Value(self.required_safety_features.clone()),
        }
        .validate()
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateCodeAgentPatch {
    pub description: Field<String>,
    pub visibility: Field<String>,
    pub required_safety_features: Field<Vec<String>>,
}

impl UpdateCodeAgentPatch {
    pub fn validate(&self) -> Result<(), String> {
        UpdatePromptAgentPatch {
            name: Field::Undefined,
            visibility: self.visibility.clone(),
            title: Field::Undefined,
            description: self.description.clone(),
            system_prompt: Field::Undefined,
            base_model: Field::Undefined,
            mcp_servers: Field::Undefined,
            required_safety_features: self.required_safety_features.clone(),
        }
        .validate()
    }
}

/// Normalize the only repository form Enter accepts for code agents. No
/// network request is made here; resolution is an adapter operation.
pub fn normalize_github_repository(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim())
        .map_err(|_| "Repository must be an HTTPS GitHub repository URL".to_owned())?;
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Repository must be an HTTPS GitHub repository URL".to_owned());
    }
    let parts: Vec<&str> = url
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() != 2 {
        return Err("Repository must be an HTTPS GitHub repository URL".to_owned());
    }
    let owner = parts[0];
    let name = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    let valid_part = |part: &str| {
        !part.is_empty()
            && part.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
            })
    };
    if !valid_part(owner) || !valid_part(name) {
        return Err("Repository must be an HTTPS GitHub repository URL".to_owned());
    }
    Ok(format!("https://github.com/{owner}/{name}"))
}

pub type SiteManifest = BTreeMap<String, SiteManifestEntry>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiteManifestEntry {
    pub hash: String,
    pub size: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartSiteUploadInput {
    pub manifest: SiteManifest,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteUploadSession {
    #[serde(skip)]
    pub id: String,
    pub upload_url: String,
    pub jwt: String,
    pub buckets: Vec<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JwtPublishInput {
    pub jwt: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilesPublishInput {
    pub files: Vec<SiteFile>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum PublishSiteInput {
    Jwt(JwtPublishInput),
    Files(FilesPublishInput),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeAgentSyncResult {
    pub updated: bool,
    pub deployed_commit_sha: String,
}

/// Partial app-directory update. Null clears an optional string; omitted fields
/// retain their current values.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateListedAppInput {
    pub name: Field<String>,
    pub emoji: Field<String>,
    pub description: Field<String>,
    pub web_url: Field<String>,
    pub screenshot_url: Field<String>,
    pub category: Field<String>,
    pub platforms: Field<Vec<String>>,
    pub repository_url: Field<String>,
    pub issue_url: Field<String>,
    pub approved_date: Field<String>,
    pub byop: Field<bool>,
    #[serde(rename = "requests24h")]
    pub requests_24h: Field<f64>,
}

pub fn site_limits() -> SiteLimits {
    SiteLimits {
        sites: 5,
        bytes_per_site: 200 * 1024 * 1024,
        files_per_site: 1000,
        bytes_per_file: 25 * 1024 * 1024,
        bytes_per_inline_deploy: 5 * 1024 * 1024,
    }
}
