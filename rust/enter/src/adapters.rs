use std::{collections::BTreeMap, fmt};

use crate::shared::{
    billing::{ClaimRewardResult, RewardRecord},
    sdk::account::{
        AccountQuest, DailyUsageRecord, DeveloperEarningsRow, Site, SiteFile, SitesResponse,
        UsageRecord,
    },
};

use crate::model::{
    Account, Agent, ApiKey, CreatePromptAgentInput, DailyUsageRequest, EarningsRequest,
    EarningsTransaction, EarningsTransactionsRequest, ListedApp, ModelRegistryEntry, Principal,
    QuestCheckResult, RateLimitDecision, ResolvedCodeAgentRepository, SiteManifest,
    SiteUploadSession, UpdateKeyOptions, UpdatePromptAgentPatch, UsageRequest, UserBalance,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterError {
    pub message: String,
}

impl AdapterError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for AdapterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AdapterError {}

pub type AdapterResult<T> = Result<T, AdapterError>;

fn unsupported<T>(feature: &str) -> AdapterResult<T> {
    Err(AdapterError::new(format!(
        "{feature} persistence is not implemented by this adapter"
    )))
}

/// Authentication boundary. Implementations may use sessions, API keys, or a
/// remote identity service; routes never parse persistence records directly.
pub trait AuthAdapter: Send + Sync {
    fn authenticate(&self, token: Option<&str>) -> AdapterResult<Option<Principal>>;
}

/// Billing reads needed by the balance endpoint.
pub trait BillingAdapter: Send + Sync {
    fn get_user_balance(&self, user_id: &str) -> AdapterResult<UserBalance>;
    fn has_bought_pack(&self, user_id: &str) -> AdapterResult<bool>;

    fn check_quests(&self, user_id: &str) -> AdapterResult<QuestCheckResult>;

    fn claim_reward(
        &self,
        reward_id: &str,
        user_id: &str,
        claimed_at: i64,
    ) -> AdapterResult<ClaimRewardResult>;
}

/// Account/key/usage persistence boundary. Implementations own database or
/// analytics queries; the local mock implements the same contract in memory.
pub trait PersistenceAdapter: Send + Sync {
    fn list_api_keys(&self, user_id: &str) -> AdapterResult<Vec<ApiKey>>;

    fn get_api_key(&self, user_id: &str, id: &str) -> AdapterResult<Option<ApiKey>>;

    fn create_api_key(&self, key: ApiKey) -> AdapterResult<ApiKey>;

    fn update_api_key(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdateKeyOptions,
    ) -> AdapterResult<Option<ApiKey>>;

    fn delete_api_key(&self, user_id: &str, id: &str) -> AdapterResult<bool>;

    fn rotate_api_key(
        &self,
        user_id: &str,
        id: &str,
        secret: &str,
    ) -> AdapterResult<Option<ApiKey>>;

    fn usage(&self, request: UsageRequest) -> AdapterResult<Vec<UsageRecord>>;

    fn daily_usage(&self, request: DailyUsageRequest) -> AdapterResult<Vec<DailyUsageRecord>>;

    fn earnings(&self, request: EarningsRequest) -> AdapterResult<Vec<DeveloperEarningsRow>>;

    fn earnings_transactions(
        &self,
        request: EarningsTransactionsRequest,
    ) -> AdapterResult<Vec<EarningsTransaction>>;

    fn quest_cards(&self, user_id: &str) -> AdapterResult<Vec<AccountQuest>>;

    fn quest_rewards(&self, user_id: &str) -> AdapterResult<Vec<RewardRecord>>;

    fn previous_quest_claims(&self, user_id: &str) -> AdapterResult<BTreeMap<String, String>>;

    fn list_apps(&self, github_id: i64) -> AdapterResult<Vec<ListedApp>>;

    fn list_sites(&self, user_id: &str) -> AdapterResult<SitesResponse>;

    fn list_agents(&self, user_id: &str) -> AdapterResult<Vec<Agent>>;

    fn get_agent(&self, user_id: &str, id: &str) -> AdapterResult<Option<Agent>>;

    fn update_agent(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdatePromptAgentPatch,
    ) -> AdapterResult<Option<Agent>>;

    fn create_agent(&self, user_id: &str, input: CreatePromptAgentInput) -> AdapterResult<Agent>;

    fn delete_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool>;

    // Optional extensions keep existing third-party adapters source-compatible.
    // Local mocks implement all of these; production adapters can opt in one
    // record family at a time.
    fn get_account(&self, user_id: &str) -> AdapterResult<Option<Account>> {
        let _ = user_id;
        unsupported("accounts")
    }

    fn save_account(&self, account: Account) -> AdapterResult<Account> {
        let _ = account;
        unsupported("accounts")
    }

    fn record_usage(&self, user_id: &str, record: UsageRecord) -> AdapterResult<()> {
        let _ = (user_id, record);
        unsupported("usage")
    }

    fn record_daily_usage(&self, user_id: &str, record: DailyUsageRecord) -> AdapterResult<()> {
        let _ = (user_id, record);
        unsupported("usage")
    }

    fn record_earnings(&self, user_id: &str, record: DeveloperEarningsRow) -> AdapterResult<()> {
        let _ = (user_id, record);
        unsupported("earnings")
    }

    fn record_earnings_transaction(
        &self,
        user_id: &str,
        record: EarningsTransaction,
    ) -> AdapterResult<()> {
        let _ = (user_id, record);
        unsupported("earnings")
    }

    fn save_quest_card(&self, user_id: &str, card: AccountQuest) -> AdapterResult<()> {
        let _ = (user_id, card);
        unsupported("quests")
    }

    fn save_reward(&self, user_id: &str, reward: RewardRecord) -> AdapterResult<()> {
        let _ = (user_id, reward);
        unsupported("quests")
    }

    fn get_site(&self, user_id: &str, name: &str) -> AdapterResult<Option<Site>> {
        let _ = (user_id, name);
        unsupported("sites")
    }

    fn save_site(&self, user_id: &str, site: Site) -> AdapterResult<Site> {
        let _ = (user_id, site);
        unsupported("sites")
    }

    fn delete_site(&self, user_id: &str, name: &str) -> AdapterResult<bool> {
        let _ = (user_id, name);
        unsupported("sites")
    }

    fn save_agent(&self, user_id: &str, agent: Agent) -> AdapterResult<Agent> {
        let _ = (user_id, agent);
        unsupported("agents")
    }

    fn delete_code_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let _ = (user_id, id);
        unsupported("agents")
    }

    fn create_listed_app(&self, github_id: i64, app: ListedApp) -> AdapterResult<ListedApp> {
        let _ = (github_id, app);
        unsupported("app directory")
    }

    fn update_listed_app(
        &self,
        github_id: i64,
        name: &str,
        app: ListedApp,
    ) -> AdapterResult<Option<ListedApp>> {
        let _ = (github_id, name, app);
        unsupported("app directory")
    }

    fn delete_listed_app(&self, github_id: i64, name: &str) -> AdapterResult<bool> {
        let _ = (github_id, name);
        unsupported("app directory")
    }
}

/// Model registry boundary used for agent base-model validation. Implementations
/// may wrap the bundled registry, a local catalog, or a remote service.
pub trait ModelRegistryAdapter: Send + Sync {
    fn list_models(&self) -> AdapterResult<Vec<ModelRegistryEntry>>;
    fn get_model(&self, id: &str) -> AdapterResult<Option<ModelRegistryEntry>>;

    fn is_model_allowed(&self, id: &str, _user_id: &str) -> AdapterResult<bool> {
        Ok(self.get_model(id)?.is_some_and(|model| model.enabled))
    }
}

/// Fixed-window rate-limit boundary. `now` is supplied by the route so local
/// mocks and tests do not need a clock or an external rate limiter.
pub trait RateLimitAdapter: Send + Sync {
    fn check_rate_limit(
        &self,
        key: &str,
        limit: u32,
        window_seconds: u64,
        now: i64,
    ) -> AdapterResult<RateLimitDecision>;
}

/// Code-agent source and deployment boundary. Real implementations may call
/// GitHub and a deployment provider; local mocks never perform network I/O.
pub trait CodeAgentAdapter: Send + Sync {
    fn resolve_code_agent_repository(
        &self,
        repository: &str,
    ) -> AdapterResult<ResolvedCodeAgentRepository>;

    fn load_code_agent_source(&self, repository: &str, commit_sha: &str) -> AdapterResult<String>;

    fn deploy_code_agent(&self, agent_id: &str, source: &str) -> AdapterResult<()>;
    fn delete_code_agent(&self, agent_id: &str) -> AdapterResult<()>;
}

/// Site file hosting boundary. Upload sessions and deployment side effects are
/// injectable; the local mock keeps them in memory only.
pub trait SiteDeploymentAdapter: Send + Sync {
    fn start_site_upload(
        &self,
        user_id: &str,
        name: &str,
        manifest: SiteManifest,
    ) -> AdapterResult<SiteUploadSession>;

    fn upload_site_files(
        &self,
        session_id: &str,
        files: Vec<SiteFile>,
    ) -> AdapterResult<SiteUploadSession>;

    fn publish_site(&self, user_id: &str, name: &str, session_id: &str) -> AdapterResult<()>;
    fn delete_site(&self, user_id: &str, name: &str) -> AdapterResult<()>;
}
