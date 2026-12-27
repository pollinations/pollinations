use std::{
    collections::{BTreeMap, BTreeSet},
    hash::{Hash, Hasher},
    sync::{Arc, Mutex, MutexGuard},
};

use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::HeaderMap,
    response::Response,
    Json,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    adapters::{
        AdapterError, AdapterResult, CodeAgentAdapter, ModelRegistryAdapter, RateLimitAdapter,
        SiteDeploymentAdapter,
    },
    model::{
        format_timestamp, normalize_github_repository, now_unix, site_limits, Agent,
        CodeAgentSyncResult, CreateCodeAgentInput, ListedApp, ModelRegistryEntry, Principal,
        PublishSiteInput, RateLimitDecision, ResolvedCodeAgentRepository, SiteManifest,
        SiteManifestEntry, SiteUploadSession, StartSiteUploadInput, UpdateCodeAgentPatch,
        UpdateListedAppInput,
    },
    routes::{authenticate, json_response, require_permission},
    shared::{
        sdk::account::{AccountPermission, Site, SiteFile},
        Field, JsonObject,
    },
    AppState, Error,
};

fn lock<'a, T>(mutex: &'a Mutex<T>) -> AdapterResult<MutexGuard<'a, T>> {
    mutex
        .lock()
        .map_err(|_| AdapterError::new("local operation mock lock is poisoned"))
}

fn bad_adapter(error: AdapterError) -> Error {
    Error::bad_request(error.message)
}

pub(crate) fn enforce_rate_limit(
    state: &AppState,
    key: &str,
    limit: u32,
    window_seconds: u64,
) -> Result<(), Error> {
    let decision = state
        .rate_limit
        .check_rate_limit(key, limit, window_seconds, now_unix())?;
    if decision.allowed {
        Ok(())
    } else {
        Err(Error::too_many_requests(
            "rate limit exceeded",
            decision.retry_after,
        ))
    }
}

// ---------------------------------------------------------------------------
// Local model registry and rate-limit mocks
// ---------------------------------------------------------------------------

struct ModelRegistryMockStore {
    entries: BTreeMap<String, ModelRegistryEntry>,
    allow_all: bool,
}

#[derive(Clone)]
pub struct MockModelRegistry {
    store: Arc<Mutex<ModelRegistryMockStore>>,
}

impl Default for MockModelRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl MockModelRegistry {
    pub fn new() -> Self {
        Self {
            store: Arc::new(Mutex::new(ModelRegistryMockStore {
                entries: BTreeMap::new(),
                // Enter's original prompt-agent routes accepted model IDs without
                // a registry lookup. Keep that behavior until a strict registry is
                // explicitly injected.
                allow_all: true,
            })),
        }
    }

    pub fn with_models(models: Vec<ModelRegistryEntry>) -> Self {
        let registry = Self::new();
        registry.set_allow_all(false);
        for model in models {
            registry.insert_model(model);
        }
        registry
    }

    pub fn insert_model(&self, model: ModelRegistryEntry) {
        if let Ok(mut store) = self.store.lock() {
            store.entries.insert(model.id.clone(), model);
        }
    }

    pub fn set_allow_all(&self, allow_all: bool) {
        if let Ok(mut store) = self.store.lock() {
            store.allow_all = allow_all;
        }
    }
}

impl ModelRegistryAdapter for MockModelRegistry {
    fn list_models(&self) -> AdapterResult<Vec<ModelRegistryEntry>> {
        Ok(lock(&self.store)?.entries.values().cloned().collect())
    }

    fn get_model(&self, id: &str) -> AdapterResult<Option<ModelRegistryEntry>> {
        Ok(lock(&self.store)?.entries.get(id).cloned())
    }

    fn is_model_allowed(&self, id: &str, _user_id: &str) -> AdapterResult<bool> {
        let store = lock(&self.store)?;
        Ok(store.allow_all || store.entries.get(id).is_some_and(|model| model.enabled))
    }
}

#[derive(Default)]
struct RateLimitMockStore {
    events: BTreeMap<String, Vec<i64>>,
}

#[derive(Clone, Default)]
pub struct MockRateLimit {
    store: Arc<Mutex<RateLimitMockStore>>,
}

impl MockRateLimit {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&self, key: &str) {
        if let Ok(mut store) = self.store.lock() {
            store.events.remove(key);
        }
    }
}

impl RateLimitAdapter for MockRateLimit {
    fn check_rate_limit(
        &self,
        key: &str,
        limit: u32,
        window_seconds: u64,
        now: i64,
    ) -> AdapterResult<RateLimitDecision> {
        if limit == 0 || window_seconds == 0 {
            return Ok(RateLimitDecision {
                allowed: false,
                retry_after: window_seconds.max(1),
            });
        }
        let mut store = lock(&self.store)?;
        let events = store.events.entry(key.to_owned()).or_default();
        let window = i64::try_from(window_seconds).unwrap_or(i64::MAX);
        let cutoff = now.saturating_sub(window);
        events.retain(|timestamp| *timestamp > cutoff);
        if events.len() >= limit as usize {
            let retry_after = events
                .first()
                .map(|oldest| (window - now.saturating_sub(*oldest)).max(1) as u64)
                .unwrap_or(1);
            return Ok(RateLimitDecision {
                allowed: false,
                retry_after,
            });
        }
        events.push(now);
        Ok(RateLimitDecision {
            allowed: true,
            retry_after: 0,
        })
    }
}

// ---------------------------------------------------------------------------
// Local code-agent source/deployment mock
// ---------------------------------------------------------------------------

#[derive(Default)]
struct CodeAgentMockStore {
    repositories: BTreeMap<String, ResolvedCodeAgentRepository>,
    sources: BTreeMap<String, String>,
    deployments: BTreeMap<String, String>,
}

#[derive(Clone, Default)]
pub struct MockCodeAgent {
    store: Arc<Mutex<CodeAgentMockStore>>,
}

impl MockCodeAgent {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert_repository(&self, resolved: ResolvedCodeAgentRepository) {
        if let Ok(mut store) = self.store.lock() {
            store
                .repositories
                .insert(resolved.repository.clone(), resolved);
        }
    }

    pub fn insert_source(&self, repository: &str, commit_sha: &str, source: &str) {
        if let Ok(mut store) = self.store.lock() {
            store
                .sources
                .insert(source_key(repository, commit_sha), source.to_owned());
        }
    }

    pub fn deployment(&self, agent_id: &str) -> Option<String> {
        self.store.lock().ok()?.deployments.get(agent_id).cloned()
    }
}

fn source_key(repository: &str, commit_sha: &str) -> String {
    format!("{repository}@{commit_sha}")
}

fn valid_commit_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .chars()
            .all(|character| character.is_ascii_digit() || ('a'..='f').contains(&character))
}

impl CodeAgentAdapter for MockCodeAgent {
    fn resolve_code_agent_repository(
        &self,
        repository: &str,
    ) -> AdapterResult<ResolvedCodeAgentRepository> {
        let repository = normalize_github_repository(repository)
            .map_err(|message| AdapterError::new(message))?;
        if let Some(resolved) = lock(&self.store)?.repositories.get(&repository).cloned() {
            return Ok(resolved);
        }
        let name = repository.rsplit('/').next().unwrap_or_default().to_owned();
        Ok(ResolvedCodeAgentRepository {
            repository,
            name,
            description: None,
            // A deterministic local revision keeps route tests reproducible.
            deployed_commit_sha: "0123456789abcdef0123456789abcdef01234567".to_owned(),
        })
    }

    fn load_code_agent_source(&self, repository: &str, commit_sha: &str) -> AdapterResult<String> {
        let store = lock(&self.store)?;
        Ok(store
            .sources
            .get(&source_key(repository, commit_sha))
            .cloned()
            .unwrap_or_else(|| {
                "export default async function handler() { return new Response('ok'); }".to_owned()
            }))
    }

    fn deploy_code_agent(&self, agent_id: &str, source: &str) -> AdapterResult<()> {
        if source.trim().is_empty() || source.len() > 65_536 {
            return Err(AdapterError::new("agent.ts must contain 1-65536 bytes"));
        }
        lock(&self.store)?
            .deployments
            .insert(agent_id.to_owned(), source.to_owned());
        Ok(())
    }

    fn delete_code_agent(&self, agent_id: &str) -> AdapterResult<()> {
        lock(&self.store)?.deployments.remove(agent_id);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Local site deployment mock
// ---------------------------------------------------------------------------

struct SiteSession {
    user_id: String,
    name: String,
    session: SiteUploadSession,
    files: Vec<SiteFile>,
}

#[derive(Default)]
struct SiteDeploymentMockStore {
    sessions: BTreeMap<String, SiteSession>,
    published: BTreeSet<String>,
}

#[derive(Clone, Default)]
pub struct MockSiteDeployment {
    store: Arc<Mutex<SiteDeploymentMockStore>>,
}

impl MockSiteDeployment {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_published(&self, user_id: &str, name: &str) -> bool {
        self.store
            .lock()
            .is_ok_and(|store| store.published.contains(&site_key(user_id, name)))
    }

    pub fn files(&self, user_id: &str, name: &str) -> Vec<SiteFile> {
        self.store
            .lock()
            .ok()
            .map(|store| {
                store
                    .sessions
                    .values()
                    .filter(|session| session.user_id == user_id && session.name == name)
                    .flat_map(|session| session.files.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
}

fn site_key(user_id: &str, name: &str) -> String {
    format!("{user_id}/{name}")
}

impl SiteDeploymentAdapter for MockSiteDeployment {
    fn start_site_upload(
        &self,
        user_id: &str,
        name: &str,
        _manifest: SiteManifest,
    ) -> AdapterResult<SiteUploadSession> {
        let id = Uuid::new_v4().to_string();
        let session = SiteUploadSession {
            jwt: format!("local_{}", Uuid::new_v4().simple()),
            upload_url: format!("local://uploads/{id}"),
            buckets: Vec::new(),
            id: id.clone(),
        };
        lock(&self.store)?.sessions.insert(
            id.clone(),
            SiteSession {
                user_id: user_id.to_owned(),
                name: name.to_owned(),
                session: session.clone(),
                files: Vec::new(),
            },
        );
        Ok(session)
    }

    fn upload_site_files(
        &self,
        session_id: &str,
        files: Vec<SiteFile>,
    ) -> AdapterResult<SiteUploadSession> {
        let mut store = lock(&self.store)?;
        let session = store
            .sessions
            .values_mut()
            .find(|session| session.session.id == session_id || session.session.jwt == session_id)
            .ok_or_else(|| AdapterError::new("upload session not found"))?;
        session.files.extend(files);
        Ok(session.session.clone())
    }

    fn publish_site(&self, user_id: &str, name: &str, session_id: &str) -> AdapterResult<()> {
        let mut store = lock(&self.store)?;
        let valid = store.sessions.values().any(|session| {
            session.user_id == user_id
                && session.name == name
                && (session.session.id == session_id || session.session.jwt == session_id)
        });
        if !valid {
            return Err(AdapterError::new("upload session not found"));
        }
        store.published.insert(site_key(user_id, name));
        Ok(())
    }

    fn delete_site(&self, user_id: &str, name: &str) -> AdapterResult<()> {
        let mut store = lock(&self.store)?;
        store.published.remove(&site_key(user_id, name));
        store
            .sessions
            .retain(|_, session| session.user_id != user_id || session.name != name);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Code-agent route operations
// ---------------------------------------------------------------------------

pub(crate) fn code_agent_config(agent: &Agent) -> Option<(String, String)> {
    if agent.r#type != "code_agent" {
        return None;
    }
    let repository = agent.config.get("repository")?.as_str()?.to_owned();
    let commit_sha = agent.config.get("deployedCommitSha")?.as_str()?.to_owned();
    if !valid_commit_sha(&commit_sha) {
        return None;
    }
    normalize_github_repository(&repository).ok()?;
    Some((repository, commit_sha))
}

fn validate_code_source(source: &str) -> Result<(), Error> {
    if source.trim().is_empty() {
        return Err(Error::bad_request("agent.ts must not be empty"));
    }
    if source.len() > 65_536 {
        return Err(Error::bad_request("agent.ts must be at most 64 KiB"));
    }
    Ok(())
}

fn truncated(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

pub(crate) fn create_code_agent(
    state: &AppState,
    principal: &Principal,
    value: Value,
) -> Result<Response, Error> {
    let input: CreateCodeAgentInput =
        serde_json::from_value(value).map_err(|_| Error::bad_request("invalid agent create"))?;
    input.validate().map_err(Error::bad_request)?;
    let github_username = principal.account.github_username.clone().ok_or_else(|| {
        Error::bad_request("Connect GitHub on your account page to create or publish an agent.")
    })?;
    if input.visibility == "public" && !principal.account.community_endpoints_allowed {
        return Err(Error::forbidden(
            "Only public agents need publisher approval.",
        ));
    }
    enforce_rate_limit(
        state,
        &format!("community-create:{}", principal.account.id),
        60,
        60,
    )?;
    let resolved = state
        .code_agent
        .resolve_code_agent_repository(&input.repository)
        .map_err(bad_adapter)?;
    if !valid_commit_sha(&resolved.deployed_commit_sha) {
        return Err(Error::bad_request("invalid deployed commit"));
    }
    let name = resolved.name.trim().to_lowercase();
    let title = truncated(resolved.name.trim(), 42);
    let description = resolved
        .description
        .clone()
        .or_else(|| (!input.description.trim().is_empty()).then(|| input.description.clone()))
        .map(|value| truncated(value.trim(), 1000))
        .unwrap_or_default();
    // Reuse the prompt-agent listing validator for the repository-derived
    // identity and safety policy.
    crate::model::UpdatePromptAgentPatch {
        name: Field::Value(name.clone()),
        visibility: Field::Value(input.visibility.clone()),
        title: Field::Value(title.clone()),
        description: Field::Value(description.clone()),
        system_prompt: Field::Undefined,
        base_model: Field::Undefined,
        mcp_servers: Field::Undefined,
        required_safety_features: Field::Value(input.required_safety_features.clone()),
    }
    .validate()
    .map_err(Error::bad_request)?;
    if let Some(existing) = state
        .persistence
        .list_agents(&principal.account.id)?
        .into_iter()
        .find(|agent| agent.name == name)
    {
        return Err(Error::conflict(format!(
            "Community model name is already registered (id: {})",
            existing.id
        )));
    }
    let source = state
        .code_agent
        .load_code_agent_source(&resolved.repository, &resolved.deployed_commit_sha)
        .map_err(bad_adapter)?;
    validate_code_source(&source)?;
    let id = Uuid::new_v4().to_string();
    state
        .code_agent
        .deploy_code_agent(&id, &source)
        .map_err(|_| Error::Internal)?;
    let timestamp = format_timestamp(now_unix());
    let mut config = JsonObject::new();
    config.insert("repository".to_owned(), json!(resolved.repository));
    config.insert(
        "deployedCommitSha".to_owned(),
        json!(resolved.deployed_commit_sha),
    );
    let agent = Agent {
        id: id.clone(),
        name: name.clone(),
        model: Some(format!("community/{github_username}/{name}")),
        title,
        description: (!description.is_empty()).then_some(description),
        visibility: input.visibility,
        r#type: "code_agent".to_owned(),
        required_safety_features: input.required_safety_features,
        created_at: timestamp.clone(),
        updated_at: timestamp,
        config,
    };
    if let Err(error) = state
        .persistence
        .save_agent(&principal.account.id, agent.clone())
    {
        let _ = state.code_agent.delete_code_agent(&id);
        return Err(error.into());
    }
    Ok(json_response(agent))
}

pub(crate) fn update_code_agent(
    state: &AppState,
    principal: &Principal,
    id: &str,
    value: Value,
    existing: Agent,
) -> Result<Response, Error> {
    if code_agent_config(&existing).is_none() {
        return Err(Error::not_found("Agent not found"));
    }
    let patch: UpdateCodeAgentPatch =
        serde_json::from_value(value).map_err(|_| Error::bad_request("invalid agent patch"))?;
    patch.validate().map_err(Error::bad_request)?;
    enforce_rate_limit(
        state,
        &format!("agent-update:{}:{id}", principal.account.id),
        60,
        60,
    )?;
    let visibility = match &patch.visibility {
        Field::Value(value) => value.clone(),
        _ => existing.visibility.clone(),
    };
    if visibility != "private" && principal.account.github_username.is_none() {
        return Err(Error::bad_request(
            "Connect GitHub on your account page to create or publish an agent.",
        ));
    }
    if visibility == "public" && !principal.account.community_endpoints_allowed {
        return Err(Error::forbidden(
            "Only public agents need publisher approval.",
        ));
    }
    let mut updated = existing;
    match patch.description {
        Field::Undefined => {}
        Field::Null => return Err(Error::bad_request("description must not be null")),
        Field::Value(value) => {
            // Empty descriptions are ignored for code agents; repository
            // metadata remains the source of truth.
            if !value.trim().is_empty() {
                updated.description = Some(value.trim().to_owned());
            }
        }
    }
    match patch.visibility {
        Field::Undefined => {}
        Field::Null => return Err(Error::bad_request("visibility must not be null")),
        Field::Value(value) => updated.visibility = value,
    }
    match patch.required_safety_features {
        Field::Undefined => {}
        Field::Null => {
            return Err(Error::bad_request(
                "requiredSafetyFeatures must not be null",
            ))
        }
        Field::Value(value) => updated.required_safety_features = value,
    }
    updated.updated_at = format_timestamp(now_unix());
    let updated = state
        .persistence
        .save_agent(&principal.account.id, updated)
        .map_err(|error| Error::conflict(error.message))?;
    Ok(json_response(updated))
}

pub(crate) fn delete_code_agent_record(
    state: &AppState,
    principal: &Principal,
    id: &str,
    existing: Agent,
) -> Result<Response, Error> {
    if code_agent_config(&existing).is_none() {
        return Err(Error::not_found("Agent not found"));
    }
    enforce_rate_limit(
        state,
        &format!("deployment-delete:{}", principal.account.id),
        60,
        60,
    )?;
    state
        .code_agent
        .delete_code_agent(id)
        .map_err(|_| Error::Internal)?;
    if !state
        .persistence
        .delete_code_agent(&principal.account.id, id)?
    {
        return Err(Error::not_found("Agent not found"));
    }
    Ok(json_response(json!({ "id": id })))
}

pub async fn sync_code_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let existing = state
        .persistence
        .get_agent(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("Agent not found"))?;
    let Some((repository, _)) = code_agent_config(&existing) else {
        return Err(Error::not_found("Agent not found"));
    };
    enforce_rate_limit(
        &state,
        &format!("agent-sync:{}:{id}", principal.account.id),
        1,
        30,
    )?;
    let resolved = state
        .code_agent
        .resolve_code_agent_repository(&repository)
        .map_err(bad_adapter)?;
    if !valid_commit_sha(&resolved.deployed_commit_sha) {
        return Err(Error::bad_request("invalid deployed commit"));
    }
    let source = state
        .code_agent
        .load_code_agent_source(&resolved.repository, &resolved.deployed_commit_sha)
        .map_err(bad_adapter)?;
    validate_code_source(&source)?;
    state
        .code_agent
        .deploy_code_agent(&id, &source)
        .map_err(|_| Error::Internal)?;
    let mut updated = existing;
    updated
        .config
        .insert("repository".to_owned(), json!(resolved.repository));
    updated.config.insert(
        "deployedCommitSha".to_owned(),
        json!(resolved.deployed_commit_sha.clone()),
    );
    updated.title = truncated(resolved.name.trim(), 42);
    updated.description = resolved
        .description
        .map(|value| truncated(value.trim(), 1000))
        .filter(|value| !value.is_empty());
    updated.updated_at = format_timestamp(now_unix());
    let updated = state
        .persistence
        .save_agent(&principal.account.id, updated)
        .map_err(|error| Error::conflict(error.message))?;
    let _ = updated;
    Ok(json_response(CodeAgentSyncResult {
        updated: true,
        deployed_commit_sha: resolved.deployed_commit_sha,
    }))
}

// ---------------------------------------------------------------------------
// Site upload/publish/delete routes
// ---------------------------------------------------------------------------

const RESERVED_SITE_NAMES: &[&str] = &[
    "abuse",
    "admin",
    "api",
    "app",
    "apps",
    "auth",
    "docs",
    "enter",
    "gen",
    "help",
    "login",
    "mail",
    "mama-barbara",
    "media",
    "memory",
    "myceli",
    "polli",
    "pollinations",
    "security",
    "staging",
    "status",
    "support",
    "www",
];

fn validate_site_name(name: &str) -> Result<(), Error> {
    let valid = (3..=32).contains(&name.len())
        && name.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        && name
            .chars()
            .last()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.contains("--")
        && !RESERVED_SITE_NAMES.contains(&name);
    if valid {
        Ok(())
    } else {
        Err(Error::bad_request(
            "Site names are 3-32 lowercase letters, digits and hyphens, starting with a letter",
        ))
    }
}

fn validate_manifest(manifest: &SiteManifest) -> Result<(), Error> {
    let limits = site_limits();
    if !manifest.contains_key("/index.html") {
        return Err(Error::bad_request("/index.html is required"));
    }
    if manifest.len() > limits.files_per_site as usize {
        return Err(Error::bad_request("too many site files"));
    }
    let mut total = 0_u64;
    for (path, entry) in manifest {
        if !path.starts_with('/')
            || path
                .chars()
                .any(|character| character.is_whitespace() || matches!(character, '?' | '#'))
            || path.split('/').any(|part| matches!(part, "." | ".."))
        {
            return Err(Error::bad_request("invalid site file path"));
        }
        if entry.hash.len() != 32
            || !entry
                .hash
                .chars()
                .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase())
        {
            return Err(Error::bad_request("invalid site file hash"));
        }
        if entry.size > limits.bytes_per_file {
            return Err(Error::bad_request("site file is too large"));
        }
        total = total.saturating_add(entry.size);
    }
    if total > limits.bytes_per_site {
        return Err(Error::bad_request("site is too large"));
    }
    Ok(())
}

fn base64_decoded_len(value: &str) -> u64 {
    let value = value.trim();
    let padding = value.chars().rev().take_while(|c| *c == '=').count() as u64;
    (value.len() as u64 * 3 / 4).saturating_sub(padding)
}

fn inline_manifest(files: &[SiteFile]) -> Result<SiteManifest, Error> {
    let limits = site_limits();
    if files.is_empty() || files.len() > limits.files_per_site as usize {
        return Err(Error::bad_request("invalid site file count"));
    }
    let inline_bytes = files.iter().fold(0_u64, |total, file| {
        total.saturating_add(file.data.len() as u64)
    });
    if inline_bytes > limits.bytes_per_inline_deploy {
        return Err(Error::payload_too_large(
            "inline site deploy exceeds the 5 MiB limit",
        ));
    }
    let mut manifest = SiteManifest::new();
    for file in files {
        let path = if file.file.starts_with('/') {
            file.file.clone()
        } else {
            format!("/{}", file.file)
        };
        let size = match file.encoding {
            Some(crate::shared::sdk::account::SiteFileEncoding::Base64) => {
                base64_decoded_len(&file.data)
            }
            _ => file.data.len() as u64,
        };
        if size > limits.bytes_per_file {
            return Err(Error::bad_request("site file is too large"));
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        path.hash(&mut hasher);
        file.data.hash(&mut hasher);
        let hash = hasher.finish();
        let entry = SiteManifestEntry {
            hash: format!("{hash:016x}{:016x}", hash.rotate_left(32)),
            size,
        };
        if manifest.insert(path.clone(), entry).is_some() {
            return Err(Error::bad_request("duplicate site file path"));
        }
    }
    validate_manifest(&manifest)?;
    Ok(manifest)
}

fn ensure_usable_site(site: &Site) -> Result<(), Error> {
    if site.blocked {
        Err(Error::forbidden(
            "This site was taken down for breaking our terms",
        ))
    } else {
        Ok(())
    }
}

fn claim_site(state: &AppState, user_id: &str, name: &str) -> Result<Site, Error> {
    if let Some(site) = state.persistence.get_site(user_id, name)? {
        ensure_usable_site(&site)?;
        return Ok(site);
    }
    let site = Site {
        name: name.to_owned(),
        url: format!("https://{name}.pollinations.app"),
        created_at: format_timestamp(now_unix()),
        published_at: Field::Null,
        blocked: false,
    };
    state
        .persistence
        .save_site(user_id, site)
        .map_err(|error| Error::conflict(error.message))
}

fn mark_site_published(state: &AppState, user_id: &str, mut site: Site) -> Result<Response, Error> {
    site.published_at = Field::Value(format_timestamp(now_unix()));
    let site = state
        .persistence
        .save_site(user_id, site)
        .map_err(|error| Error::conflict(error.message))?;
    Ok(json_response(site))
}

pub async fn site_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    payload: Result<Json<StartSiteUploadInput>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Machines)?;
    validate_site_name(&name)?;
    let Json(input) = payload.map_err(|_| Error::bad_request("invalid site upload"))?;
    validate_manifest(&input.manifest)?;
    enforce_rate_limit(
        &state,
        &format!("site-upload:{}", principal.account.id),
        30,
        60,
    )?;
    claim_site(&state, &principal.account.id, &name)?;
    let session = state
        .site_deployment
        .start_site_upload(&principal.account.id, &name, input.manifest)
        .map_err(|_| Error::Internal)?;
    Ok(json_response(session))
}

pub async fn site_publish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    payload: Result<Json<PublishSiteInput>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Machines)?;
    validate_site_name(&name)?;
    let Json(input) = payload.map_err(|_| Error::bad_request("invalid site publish"))?;
    enforce_rate_limit(
        &state,
        &format!("site-publish:{}", principal.account.id),
        30,
        60,
    )?;
    match input {
        PublishSiteInput::Jwt(input) => {
            let site = state
                .persistence
                .get_site(&principal.account.id, &name)?
                .ok_or_else(|| Error::not_found("Site not found"))?;
            ensure_usable_site(&site)?;
            state
                .site_deployment
                .publish_site(&principal.account.id, &name, &input.jwt)
                .map_err(|_| Error::Internal)?;
            mark_site_published(&state, &principal.account.id, site)
        }
        PublishSiteInput::Files(input) => {
            let manifest = inline_manifest(&input.files)?;
            let site = claim_site(&state, &principal.account.id, &name)?;
            let session = state
                .site_deployment
                .start_site_upload(&principal.account.id, &name, manifest)
                .map_err(|_| Error::Internal)?;
            let session = state
                .site_deployment
                .upload_site_files(&session.id, input.files)
                .map_err(|_| Error::Internal)?;
            state
                .site_deployment
                .publish_site(&principal.account.id, &name, &session.id)
                .map_err(|_| Error::Internal)?;
            mark_site_published(&state, &principal.account.id, site)
        }
    }
}

pub async fn site_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Machines)?;
    validate_site_name(&name)?;
    enforce_rate_limit(
        &state,
        &format!("deployment-delete:{}", principal.account.id),
        60,
        60,
    )?;
    let site = state
        .persistence
        .get_site(&principal.account.id, &name)?
        .ok_or_else(|| Error::not_found("Site not found"))?;
    ensure_usable_site(&site)?;
    state
        .site_deployment
        .delete_site(&principal.account.id, &name)
        .map_err(|_| Error::Internal)?;
    if !state
        .persistence
        .delete_site(&principal.account.id, &name)?
    {
        return Err(Error::not_found("Site not found"));
    }
    Ok(json_response(json!({ "name": name })))
}

// ---------------------------------------------------------------------------
// App-directory write routes
// ---------------------------------------------------------------------------

fn validate_listed_app(app: &ListedApp) -> Result<(), Error> {
    if app.name.trim().is_empty() || app.web_url.trim().is_empty() {
        return Err(Error::bad_request("app name and webUrl are required"));
    }
    if app
        .requests_24h
        .is_some_and(|value| !value.is_finite() || value < 0.0)
    {
        return Err(Error::bad_request("requests24h must be non-negative"));
    }
    Ok(())
}

fn set_required_string(
    field: Field<String>,
    target: &mut String,
    label: &str,
) -> Result<(), Error> {
    match field {
        Field::Undefined => Ok(()),
        Field::Null => Err(Error::bad_request(format!("{label} must not be null"))),
        Field::Value(value) => {
            *target = value;
            Ok(())
        }
    }
}

fn set_optional_string(field: Field<String>, target: &mut Option<String>) {
    match field {
        Field::Undefined => {}
        Field::Null => *target = None,
        Field::Value(value) => {
            *target = (!value.trim().is_empty()).then_some(value);
        }
    }
}

fn apply_app_patch(app: &mut ListedApp, patch: UpdateListedAppInput) -> Result<(), Error> {
    set_required_string(patch.name, &mut app.name, "name")?;
    app.name = app.name.trim().to_owned();
    set_required_string(patch.description, &mut app.description, "description")?;
    set_required_string(patch.web_url, &mut app.web_url, "webUrl")?;
    set_optional_string(patch.emoji, &mut app.emoji);
    set_optional_string(patch.screenshot_url, &mut app.screenshot_url);
    set_optional_string(patch.category, &mut app.category);
    set_optional_string(patch.repository_url, &mut app.repository_url);
    set_optional_string(patch.issue_url, &mut app.issue_url);
    set_optional_string(patch.approved_date, &mut app.approved_date);
    match patch.platforms {
        Field::Undefined => {}
        Field::Null => return Err(Error::bad_request("platforms must not be null")),
        Field::Value(value) => app.platforms = value,
    }
    match patch.byop {
        Field::Undefined => {}
        Field::Null => return Err(Error::bad_request("byop must not be null")),
        Field::Value(value) => app.byop = value,
    }
    match patch.requests_24h {
        Field::Undefined => {}
        Field::Null => app.requests_24h = None,
        Field::Value(value) => {
            if !value.is_finite() || value < 0.0 {
                return Err(Error::bad_request("requests24h must be non-negative"));
            }
            app.requests_24h = Some(value);
        }
    }
    validate_listed_app(app)
}

fn github_id(principal: &Principal) -> Result<i64, Error> {
    principal
        .account
        .github_id
        .ok_or_else(|| Error::bad_request("Connect GitHub on your account page to list apps."))
}

pub async fn create_listed_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<ListedApp>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let github_id = github_id(&principal)?;
    let Json(app) = payload.map_err(|_| Error::bad_request("invalid app listing"))?;
    validate_listed_app(&app)?;
    enforce_rate_limit(&state, &format!("app-create:{github_id}"), 30, 60)?;
    let app = state
        .persistence
        .create_listed_app(github_id, app)
        .map_err(|error| Error::conflict(error.message))?;
    Ok(json_response(app))
}

pub async fn update_listed_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    payload: Result<Json<UpdateListedAppInput>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let github_id = github_id(&principal)?;
    let Json(patch) = payload.map_err(|_| Error::bad_request("invalid app patch"))?;
    enforce_rate_limit(&state, &format!("app-update:{github_id}"), 60, 60)?;
    let mut app = state
        .persistence
        .list_apps(github_id)?
        .into_iter()
        .find(|app| app.name.eq_ignore_ascii_case(&name))
        .ok_or_else(|| Error::not_found("App not found"))?;
    apply_app_patch(&mut app, patch)?;
    let app = state
        .persistence
        .update_listed_app(github_id, &name, app)
        .map_err(|error| Error::conflict(error.message))?
        .ok_or_else(|| Error::not_found("App not found"))?;
    Ok(json_response(app))
}

pub async fn delete_listed_app(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let github_id = github_id(&principal)?;
    enforce_rate_limit(&state, &format!("app-delete:{github_id}"), 60, 60)?;
    if !state.persistence.delete_listed_app(github_id, &name)? {
        return Err(Error::not_found("App not found"));
    }
    Ok(json_response(json!({ "name": name })))
}
