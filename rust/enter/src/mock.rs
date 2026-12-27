pub use crate::operations::{MockCodeAgent, MockModelRegistry, MockRateLimit, MockSiteDeployment};

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard},
};

use crate::shared::{
    billing::{BalanceBucket, ClaimRewardResult, RewardRecord},
    billing_money::round_ledger,
    domain::ApiKeyType,
    sdk::account::{
        AccountQuest, DailyUsageRecord, DeveloperEarningsRow, Site, SitesResponse, UsageRecord,
    },
    Field,
};
use pollinations_auth::session_token::SESSION_TOKEN_PREFIX;
use rust_decimal::Decimal;
use uuid::Uuid;

use crate::{
    adapters::{AdapterError, AdapterResult, AuthAdapter, BillingAdapter, PersistenceAdapter},
    model::{
        decimal_from_f64, decimal_to_f64, format_timestamp, key_start, now_unix, parse_timestamp,
        site_limits, Account, Agent, ApiKey, CreatePromptAgentInput, DailyUsageRequest,
        EarningsRequest, EarningsTransaction, EarningsTransactionsRequest, ListedApp, Principal,
        QuestCheckResult, QuestProgress, UpdateKeyOptions, UpdatePromptAgentPatch, UsageRequest,
        UserBalance,
    },
    shared::billing::{
        has_bought_pack as pack_purchase_made, validate_reward_amount, PackPurchase,
    },
};

pub type SharedStore = Arc<Mutex<MockStore>>;

/// One local store backs all three mocks, just as the real adapters would
/// share the account database without sharing credentials or production D1.
#[derive(Default)]
pub struct MockStore {
    accounts: BTreeMap<String, Account>,
    api_keys: BTreeMap<String, ApiKey>,
    sessions: BTreeMap<String, String>,
    agent_sessions: BTreeMap<String, String>,
    usage: BTreeMap<String, Vec<UsageRecord>>,
    daily_usage: BTreeMap<String, Vec<DailyUsageRecord>>,
    balances: BTreeMap<String, UserBalance>,
    pack_purchases: BTreeMap<String, Vec<PackPurchase>>,
    earnings: BTreeMap<String, Vec<DeveloperEarningsRow>>,
    earnings_transactions: BTreeMap<String, Vec<EarningsTransaction>>,
    quest_cards: BTreeMap<String, Vec<AccountQuest>>,
    rewards: BTreeMap<String, Vec<RewardRecord>>,
    pending_rewards: BTreeMap<String, Vec<RewardRecord>>,
    previous_claims: BTreeMap<String, BTreeMap<String, String>>,
    apps: BTreeMap<i64, Vec<ListedApp>>,
    sites: BTreeMap<String, Vec<Site>>,
    agents: BTreeMap<String, Vec<Agent>>,
}

impl MockStore {
    pub fn shared() -> SharedStore {
        Arc::new(Mutex::new(Self::default()))
    }

    pub fn insert_account(&mut self, account: Account) {
        self.balances.entry(account.id.clone()).or_default();
        self.accounts.insert(account.id.clone(), account);
    }

    pub fn set_balance(
        &mut self,
        user_id: &str,
        tier: Decimal,
        pack: Decimal,
        quest_restricted: bool,
    ) {
        self.balances.insert(
            user_id.to_owned(),
            UserBalance {
                tier_balance: tier,
                pack_balance: pack,
                quest_pollen_restricted: Some(quest_restricted),
            },
        );
    }

    pub fn add_pack_purchase(&mut self, user_id: &str, amount: Decimal) {
        self.pack_purchases
            .entry(user_id.to_owned())
            .or_default()
            .push(PackPurchase {
                user_id: user_id.to_owned(),
                pollen_credited: amount,
            });
    }

    pub fn insert_api_key(&mut self, key: ApiKey) {
        self.api_keys.insert(key.id.clone(), key);
    }

    pub fn api_key_mut(&mut self, id: &str) -> Option<&mut ApiKey> {
        self.api_keys.get_mut(id)
    }

    pub fn add_session(&mut self, token: &str, user_id: &str) {
        self.sessions.insert(token.to_owned(), user_id.to_owned());
    }

    pub fn add_agent_session(&mut self, token: &str, api_key_id: &str) {
        self.agent_sessions
            .insert(token.to_owned(), api_key_id.to_owned());
    }

    pub fn insert_usage(&mut self, user_id: &str, record: UsageRecord) {
        self.usage
            .entry(user_id.to_owned())
            .or_default()
            .push(record);
    }

    pub fn insert_daily_usage(&mut self, user_id: &str, record: DailyUsageRecord) {
        self.daily_usage
            .entry(user_id.to_owned())
            .or_default()
            .push(record);
    }

    pub fn insert_earnings_row(&mut self, user_id: &str, record: DeveloperEarningsRow) {
        self.earnings
            .entry(user_id.to_owned())
            .or_default()
            .push(record);
    }

    pub fn insert_earnings_transaction(&mut self, user_id: &str, record: EarningsTransaction) {
        self.earnings_transactions
            .entry(user_id.to_owned())
            .or_default()
            .push(record);
    }

    pub fn insert_quest_card(&mut self, user_id: &str, card: AccountQuest) {
        self.quest_cards
            .entry(user_id.to_owned())
            .or_default()
            .push(card);
    }

    pub fn insert_reward(&mut self, user_id: &str, reward: RewardRecord) {
        self.rewards
            .entry(user_id.to_owned())
            .or_default()
            .push(reward);
    }

    pub fn insert_pending_reward(&mut self, user_id: &str, reward: RewardRecord) {
        self.pending_rewards
            .entry(user_id.to_owned())
            .or_default()
            .push(reward);
    }

    pub fn insert_previous_claim(&mut self, user_id: &str, quest_id: &str, state: &str) {
        self.previous_claims
            .entry(user_id.to_owned())
            .or_default()
            .insert(quest_id.to_owned(), state.to_owned());
    }

    pub fn insert_app(&mut self, github_id: i64, app: ListedApp) {
        self.apps.entry(github_id).or_default().push(app);
    }

    pub fn insert_site(&mut self, user_id: &str, site: Site) {
        self.sites.entry(user_id.to_owned()).or_default().push(site);
    }

    pub fn insert_agent(&mut self, user_id: &str, agent: Agent) {
        self.agents
            .entry(user_id.to_owned())
            .or_default()
            .push(agent);
    }
}

fn lock_store(store: &SharedStore) -> AdapterResult<MutexGuard<'_, MockStore>> {
    store
        .lock()
        .map_err(|_| AdapterError::new("local mock store lock is poisoned"))
}

fn expired(key: &ApiKey, now: i64) -> bool {
    key.expires_at.is_some_and(|expires_at| expires_at <= now)
}

fn sort_rewards(rewards: &mut [RewardRecord]) {
    rewards.sort_by(|left, right| {
        right
            .earned_at
            .cmp(&left.earned_at)
            .then_with(|| left.id.cmp(&right.id))
    });
}

#[derive(Clone)]
pub struct MockAuth {
    store: SharedStore,
}

impl MockAuth {
    pub fn new(store: SharedStore) -> Self {
        Self { store }
    }
}

impl AuthAdapter for MockAuth {
    fn authenticate(&self, token: Option<&str>) -> AdapterResult<Option<Principal>> {
        let Some(token) = token.filter(|token| !token.is_empty()) else {
            return Ok(None);
        };
        let store = lock_store(&self.store)?;
        let now = now_unix();

        if token.starts_with(SESSION_TOKEN_PREFIX) {
            let Some(user_id) = store.sessions.get(token).cloned() else {
                return Ok(None);
            };
            let Some(account) = store.accounts.get(&user_id).cloned() else {
                return Ok(None);
            };
            return Ok(Some(Principal {
                account,
                api_key: None,
                agent_run: false,
            }));
        }

        if let Some(key_id) = store.agent_sessions.get(token).cloned() {
            let Some(key) = store.api_keys.get(&key_id).cloned() else {
                return Ok(None);
            };
            if !key.enabled || expired(&key, now) {
                return Ok(None);
            }
            let Some(account) = store.accounts.get(&key.user_id).cloned() else {
                return Ok(None);
            };
            return Ok(Some(Principal {
                account,
                api_key: Some(key),
                agent_run: true,
            }));
        }

        let key = store
            .api_keys
            .values()
            .find(|key| {
                key.secret.as_deref() == Some(token)
                    && key.key_type == ApiKeyType::Secret
                    && key.enabled
                    && !expired(key, now)
            })
            .cloned();
        let Some(key) = key else {
            return Ok(None);
        };
        let Some(account) = store.accounts.get(&key.user_id).cloned() else {
            return Ok(None);
        };
        Ok(Some(Principal {
            account,
            api_key: Some(key),
            agent_run: false,
        }))
    }
}

#[derive(Clone)]
pub struct MockBilling {
    store: SharedStore,
}

impl MockBilling {
    pub fn new(store: SharedStore) -> Self {
        Self { store }
    }
}

impl BillingAdapter for MockBilling {
    fn get_user_balance(&self, user_id: &str) -> AdapterResult<UserBalance> {
        let store = lock_store(&self.store)?;
        Ok(store.balances.get(user_id).cloned().unwrap_or_default())
    }

    fn has_bought_pack(&self, user_id: &str) -> AdapterResult<bool> {
        let store = lock_store(&self.store)?;
        let purchases = store
            .pack_purchases
            .get(user_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        Ok(pack_purchase_made(purchases, user_id))
    }

    fn check_quests(&self, user_id: &str) -> AdapterResult<QuestCheckResult> {
        let mut store = lock_store(&self.store)?;
        let pending = store.pending_rewards.remove(user_id).unwrap_or_default();
        let progress = pending
            .iter()
            .map(|reward| QuestProgress {
                quest_id: reward.quest_id.clone().unwrap_or_default(),
                current: decimal_to_f64(reward.pollen_amount),
                target: decimal_to_f64(reward.pollen_amount),
                unit: "pollen".to_owned(),
            })
            .collect();
        let recorded = pending.len();
        store
            .rewards
            .entry(user_id.to_owned())
            .or_default()
            .extend(pending);
        if let Some(rewards) = store.rewards.get_mut(user_id) {
            sort_rewards(rewards);
        }
        Ok(QuestCheckResult {
            success: true,
            recorded,
            progress,
        })
    }

    fn claim_reward(
        &self,
        reward_id: &str,
        user_id: &str,
        claimed_at: i64,
    ) -> AdapterResult<ClaimRewardResult> {
        let mut store = lock_store(&self.store)?;
        let Some(index) = store
            .rewards
            .get(user_id)
            .and_then(|rewards| rewards.iter().position(|reward| reward.id == reward_id))
        else {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: None,
                new_balance: None,
            });
        };
        let mut reward = store
            .rewards
            .get(user_id)
            .and_then(|rewards| rewards.get(index))
            .cloned()
            .expect("reward index checked above");
        if reward.claimed_at.is_some() {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: Some(reward.snapshot()),
                new_balance: None,
            });
        }
        validate_reward_amount(reward.pollen_amount)
            .map_err(|error| AdapterError::new(error.to_string()))?;
        let new_balance = {
            let balance = store.balances.entry(user_id.to_owned()).or_default();
            match reward.balance_bucket {
                BalanceBucket::Tier => {
                    balance.tier_balance =
                        round_ledger(balance.tier_balance + reward.pollen_amount);
                    balance.tier_balance
                }
                BalanceBucket::Pack => {
                    balance.pack_balance =
                        round_ledger(balance.pack_balance + reward.pollen_amount);
                    balance.pack_balance
                }
            }
        };
        reward.claimed_at = Some(claimed_at);
        store
            .rewards
            .get_mut(user_id)
            .expect("reward owner checked above")[index]
            .claimed_at = Some(claimed_at);
        Ok(ClaimRewardResult {
            claimed: true,
            reward: Some(reward.snapshot()),
            new_balance: Some(new_balance),
        })
    }
}

#[derive(Clone)]
pub struct MockPersistence {
    store: SharedStore,
}

impl MockPersistence {
    pub fn new(store: SharedStore) -> Self {
        Self { store }
    }
}

impl PersistenceAdapter for MockPersistence {
    fn list_api_keys(&self, user_id: &str) -> AdapterResult<Vec<ApiKey>> {
        Ok(lock_store(&self.store)?
            .api_keys
            .values()
            .filter(|key| key.user_id == user_id)
            .cloned()
            .collect())
    }

    fn get_api_key(&self, user_id: &str, id: &str) -> AdapterResult<Option<ApiKey>> {
        Ok(lock_store(&self.store)?
            .api_keys
            .get(id)
            .filter(|key| key.user_id == user_id)
            .cloned())
    }

    fn create_api_key(&self, key: ApiKey) -> AdapterResult<ApiKey> {
        let mut store = lock_store(&self.store)?;
        if store.api_keys.contains_key(&key.id) {
            return Err(AdapterError::new("API key id already exists"));
        }
        store.insert_api_key(key.clone());
        Ok(key)
    }

    fn update_api_key(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdateKeyOptions,
    ) -> AdapterResult<Option<ApiKey>> {
        let mut store = lock_store(&self.store)?;
        if store
            .api_keys
            .get(id)
            .is_none_or(|key| key.user_id != user_id)
        {
            return Ok(None);
        }
        let key = store.api_keys.get_mut(id).expect("key checked above");

        if let Some(name) = patch.name {
            key.name = Some(name);
        }
        match patch.allowed_models {
            Field::Undefined => {}
            Field::Null => key.allowed_models = None,
            Field::Value(models) => key.allowed_models = Some(models),
        }
        match patch.pollen_budget {
            Field::Undefined => {}
            Field::Null => {
                key.pollen_budget = match key.key_type {
                    ApiKeyType::Publishable => Some(Decimal::ZERO),
                    ApiKeyType::Secret => None,
                };
            }
            Field::Value(value) => {
                key.pollen_budget =
                    Some(decimal_from_f64(value).map_err(|message| AdapterError::new(message))?);
            }
        }
        if let Some(quest_only) = patch.quest_pollen_only {
            key.quest_pollen_only = quest_only;
        }
        match patch.account_permissions {
            Field::Undefined => {}
            Field::Null => key.account_permissions = None,
            Field::Value(permissions) => key.account_permissions = Some(permissions),
        }
        match patch.expires_at {
            Field::Undefined => {}
            Field::Null => key.expires_at = None,
            Field::Value(value) => {
                key.expires_at =
                    Some(parse_timestamp(&value).map_err(|message| AdapterError::new(message))?);
            }
        }
        Ok(Some(key.clone()))
    }

    fn delete_api_key(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let mut store = lock_store(&self.store)?;
        if store
            .api_keys
            .get(id)
            .is_none_or(|key| key.user_id != user_id)
        {
            return Ok(false);
        }
        store.api_keys.remove(id);
        Ok(true)
    }

    fn rotate_api_key(
        &self,
        user_id: &str,
        id: &str,
        secret: &str,
    ) -> AdapterResult<Option<ApiKey>> {
        let mut store = lock_store(&self.store)?;
        if store
            .api_keys
            .get(id)
            .is_none_or(|key| key.user_id != user_id)
        {
            return Ok(None);
        }
        let key = store.api_keys.get_mut(id).expect("key checked above");
        key.secret = Some(secret.to_owned());
        key.start = Some(key_start(secret));
        Ok(Some(key.clone()))
    }

    fn usage(&self, request: UsageRequest) -> AdapterResult<Vec<UsageRecord>> {
        let store = lock_store(&self.store)?;
        let mut records = store
            .usage
            .get(&request.user_id)
            .cloned()
            .unwrap_or_default();
        records.retain(|record| {
            (request.api_key_ids.is_empty()
                || field_string(&record.api_key_id)
                    .is_some_and(|id| request.api_key_ids.iter().any(|wanted| wanted == id)))
                && (request.models.is_empty()
                    || request.models.iter().any(|model| model == &record.model))
        });

        if let Some(before) = request.options.before.as_deref() {
            let before_event_id = request.options.before_event_id.as_deref();
            records.retain(|record| {
                record.timestamp.as_str() < before
                    || (record.timestamp == before
                        && before_event_id
                            .is_some_and(|event_id| record.cursor_event_id.as_str() < event_id))
            });
        }

        // ponytail: the local mock applies key/model/cursor/limit filters;
        // production adapters own calendar period and timezone windows.
        let limit = request.options.limit.unwrap_or(100) as usize;
        records.truncate(limit);
        Ok(records)
    }

    fn daily_usage(&self, request: DailyUsageRequest) -> AdapterResult<Vec<DailyUsageRecord>> {
        let store = lock_store(&self.store)?;
        let ids = request.options.api_key_ids.unwrap_or_default();
        Ok(store
            .daily_usage
            .get(&request.user_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|record| {
                ids.is_empty()
                    || record
                        .api_key_id
                        .as_ref()
                        .is_some_and(|id| ids.contains(id))
            })
            .collect())
    }

    fn earnings(&self, request: EarningsRequest) -> AdapterResult<Vec<DeveloperEarningsRow>> {
        Ok(lock_store(&self.store)?
            .earnings
            .get(&request.user_id)
            .cloned()
            .unwrap_or_default())
    }

    fn earnings_transactions(
        &self,
        request: EarningsTransactionsRequest,
    ) -> AdapterResult<Vec<EarningsTransaction>> {
        let store = lock_store(&self.store)?;
        let mut records = store
            .earnings_transactions
            .get(&request.user_id)
            .cloned()
            .unwrap_or_default();
        if let (Some(before), Some(event), Some(source), Some(entity)) = (
            request.before.as_ref(),
            request.before_event_id.as_ref(),
            request.before_source.as_ref(),
            request.before_entity_id.as_ref(),
        ) {
            let cursor = (before, event, source, entity);
            records.retain(|record| {
                (
                    &record.timestamp,
                    &record.cursor_event_id,
                    &record.cursor_source,
                    &record.cursor_entity_id,
                ) < cursor
            });
        }
        // Calendar windows remain the production adapter's responsibility.
        records.truncate(request.limit as usize);
        Ok(records)
    }

    fn quest_cards(&self, user_id: &str) -> AdapterResult<Vec<AccountQuest>> {
        Ok(lock_store(&self.store)?
            .quest_cards
            .get(user_id)
            .cloned()
            .unwrap_or_default())
    }

    fn quest_rewards(&self, user_id: &str) -> AdapterResult<Vec<RewardRecord>> {
        let store = lock_store(&self.store)?;
        let mut rewards = store.rewards.get(user_id).cloned().unwrap_or_default();
        sort_rewards(&mut rewards);
        Ok(rewards)
    }

    fn previous_quest_claims(&self, user_id: &str) -> AdapterResult<BTreeMap<String, String>> {
        Ok(lock_store(&self.store)?
            .previous_claims
            .get(user_id)
            .cloned()
            .unwrap_or_default())
    }

    fn list_apps(&self, github_id: i64) -> AdapterResult<Vec<ListedApp>> {
        Ok(lock_store(&self.store)?
            .apps
            .get(&github_id)
            .cloned()
            .unwrap_or_default())
    }

    fn list_sites(&self, user_id: &str) -> AdapterResult<SitesResponse> {
        let store = lock_store(&self.store)?;
        let mut data = store.sites.get(user_id).cloned().unwrap_or_default();
        data.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(SitesResponse {
            data,
            limits: site_limits(),
        })
    }

    fn list_agents(&self, user_id: &str) -> AdapterResult<Vec<Agent>> {
        let mut agents = lock_store(&self.store)?
            .agents
            .get(user_id)
            .cloned()
            .unwrap_or_default();
        agents.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(agents)
    }

    fn get_agent(&self, user_id: &str, id: &str) -> AdapterResult<Option<Agent>> {
        Ok(lock_store(&self.store)?
            .agents
            .get(user_id)
            .and_then(|agents| agents.iter().find(|agent| agent.id == id).cloned()))
    }

    fn create_agent(&self, user_id: &str, input: CreatePromptAgentInput) -> AdapterResult<Agent> {
        input
            .validate()
            .map_err(|message| AdapterError::new(message))?;
        let mut store = lock_store(&self.store)?;
        let name = input.name.trim().to_owned();
        if store.agents.get(user_id).is_some_and(|agents| {
            agents
                .iter()
                .any(|agent| agent.name.as_str() == name.as_str())
        }) {
            return Err(AdapterError::new("Agent name already registered"));
        }
        let account = store
            .accounts
            .get(user_id)
            .ok_or_else(|| AdapterError::new("Account not found"))?;
        if input.visibility == "public" && !account.community_endpoints_allowed {
            return Err(AdapterError::new("Publisher approval required"));
        }
        let github_username = account
            .github_username
            .clone()
            .ok_or_else(|| AdapterError::new("GitHub username required"))?;
        let timestamp = format_timestamp(now_unix());
        let mut config = serde_json::Map::new();
        config.insert(
            "systemPrompt".to_owned(),
            input.system_prompt.trim().to_owned().into(),
        );
        config.insert(
            "baseModel".to_owned(),
            input.base_model.trim().to_owned().into(),
        );
        config.insert(
            "mcpServers".to_owned(),
            serde_json::json!(input.mcp_servers),
        );
        let description = input.description.trim().to_owned();
        let model = format!("community/{github_username}/{name}");
        let agent = Agent {
            id: Uuid::new_v4().to_string(),
            name,
            model: Some(model),
            title: input.title.trim().to_owned(),
            description: (!description.is_empty()).then_some(description),
            visibility: input.visibility,
            r#type: "prompt_agent".to_owned(),
            required_safety_features: input.required_safety_features,
            created_at: timestamp.clone(),
            updated_at: timestamp,
            config,
        };
        store
            .agents
            .entry(user_id.to_owned())
            .or_default()
            .push(agent.clone());
        Ok(agent)
    }

    fn update_agent(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdatePromptAgentPatch,
    ) -> AdapterResult<Option<Agent>> {
        patch
            .validate()
            .map_err(|message| AdapterError::new(message))?;
        let mut store = lock_store(&self.store)?;
        let exists = store.agents.get(user_id).is_some_and(|agents| {
            agents
                .iter()
                .any(|agent| agent.id.as_str() == id && agent.r#type == "prompt_agent")
        });
        if !exists {
            return Ok(None);
        }
        if let Field::Value(value) = &patch.name {
            let name = value.trim();
            if store.agents.get(user_id).is_some_and(|agents| {
                agents
                    .iter()
                    .any(|agent| agent.id.as_str() != id && agent.name.as_str() == name)
            }) {
                return Err(AdapterError::new("Agent name already registered"));
            }
        }
        let github_username = store
            .accounts
            .get(user_id)
            .and_then(|account| account.github_username.clone());
        let Some(agent) = store.agents.get_mut(user_id).and_then(|agents| {
            agents
                .iter_mut()
                .find(|agent| agent.id.as_str() == id && agent.r#type == "prompt_agent")
        }) else {
            return Ok(None);
        };

        if let Field::Value(value) = patch.name {
            let name = value.trim().to_owned();
            agent.name = name.clone();
            agent.model = github_username.map(|username| format!("community/{username}/{name}"));
        }
        if let Field::Value(value) = patch.visibility {
            agent.visibility = value;
        }
        if let Field::Value(value) = patch.title {
            agent.title = value.trim().to_owned();
        }
        if let Field::Value(value) = patch.description {
            let value = value.trim().to_owned();
            agent.description = (!value.is_empty()).then_some(value);
        }
        if let Field::Value(value) = patch.system_prompt {
            agent
                .config
                .insert("systemPrompt".to_owned(), value.trim().to_owned().into());
        }
        if let Field::Value(value) = patch.base_model {
            agent
                .config
                .insert("baseModel".to_owned(), value.trim().to_owned().into());
        }
        if let Field::Value(value) = patch.mcp_servers {
            agent
                .config
                .insert("mcpServers".to_owned(), serde_json::json!(value));
        }
        if let Field::Value(value) = patch.required_safety_features {
            agent.required_safety_features = value;
        }
        agent.updated_at = format_timestamp(now_unix());
        Ok(Some(agent.clone()))
    }

    fn delete_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let mut store = lock_store(&self.store)?;
        let Some(agents) = store.agents.get_mut(user_id) else {
            return Ok(false);
        };
        let Some(index) = agents
            .iter()
            .position(|agent| agent.id.as_str() == id && agent.r#type == "prompt_agent")
        else {
            return Ok(false);
        };
        agents.remove(index);
        Ok(true)
    }

    fn get_account(&self, user_id: &str) -> AdapterResult<Option<Account>> {
        Ok(lock_store(&self.store)?.accounts.get(user_id).cloned())
    }

    fn save_account(&self, account: Account) -> AdapterResult<Account> {
        let mut store = lock_store(&self.store)?;
        store.insert_account(account.clone());
        Ok(account)
    }

    fn record_usage(&self, user_id: &str, record: UsageRecord) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_usage(user_id, record);
        Ok(())
    }

    fn record_daily_usage(&self, user_id: &str, record: DailyUsageRecord) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_daily_usage(user_id, record);
        Ok(())
    }

    fn record_earnings(&self, user_id: &str, record: DeveloperEarningsRow) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_earnings_row(user_id, record);
        Ok(())
    }

    fn record_earnings_transaction(
        &self,
        user_id: &str,
        record: EarningsTransaction,
    ) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_earnings_transaction(user_id, record);
        Ok(())
    }

    fn save_quest_card(&self, user_id: &str, card: AccountQuest) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_quest_card(user_id, card);
        Ok(())
    }

    fn save_reward(&self, user_id: &str, reward: RewardRecord) -> AdapterResult<()> {
        lock_store(&self.store)?.insert_reward(user_id, reward);
        Ok(())
    }

    fn get_site(&self, user_id: &str, name: &str) -> AdapterResult<Option<Site>> {
        Ok(lock_store(&self.store)?
            .sites
            .get(user_id)
            .and_then(|sites| sites.iter().find(|site| site.name == name).cloned()))
    }

    fn save_site(&self, user_id: &str, site: Site) -> AdapterResult<Site> {
        let mut store = lock_store(&self.store)?;
        let conflicting_owner = store.sites.iter().find(|(owner, sites)| {
            owner.as_str() != user_id && sites.iter().any(|existing| existing.name == site.name)
        });
        if conflicting_owner.is_some() {
            return Err(AdapterError::new("This site name is taken"));
        }
        let sites = store.sites.entry(user_id.to_owned()).or_default();
        if let Some(index) = sites.iter().position(|existing| existing.name == site.name) {
            sites[index] = site.clone();
        } else {
            if sites.len() >= site_limits().sites as usize {
                return Err(AdapterError::new("You can have at most 5 sites"));
            }
            sites.push(site.clone());
        }
        Ok(site)
    }

    fn delete_site(&self, user_id: &str, name: &str) -> AdapterResult<bool> {
        let mut store = lock_store(&self.store)?;
        let Some(sites) = store.sites.get_mut(user_id) else {
            return Ok(false);
        };
        let Some(index) = sites.iter().position(|site| site.name == name) else {
            return Ok(false);
        };
        sites.remove(index);
        Ok(true)
    }

    fn save_agent(&self, user_id: &str, agent: Agent) -> AdapterResult<Agent> {
        let mut store = lock_store(&self.store)?;
        let foreign_id = store.agents.iter().any(|(owner, agents)| {
            owner.as_str() != user_id && agents.iter().any(|existing| existing.id == agent.id)
        });
        if foreign_id {
            return Err(AdapterError::new("Agent id already exists"));
        }
        let agents = store.agents.entry(user_id.to_owned()).or_default();
        if let Some(index) = agents.iter().position(|existing| existing.id == agent.id) {
            agents[index] = agent.clone();
            return Ok(agent);
        }
        if agents.iter().any(|existing| existing.name == agent.name) {
            return Err(AdapterError::new("Agent name already registered"));
        }
        agents.push(agent.clone());
        Ok(agent)
    }

    fn delete_code_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let mut store = lock_store(&self.store)?;
        let Some(agents) = store.agents.get_mut(user_id) else {
            return Ok(false);
        };
        let Some(index) = agents
            .iter()
            .position(|agent| agent.id == id && agent.r#type == "code_agent")
        else {
            return Ok(false);
        };
        agents.remove(index);
        Ok(true)
    }

    fn create_listed_app(&self, github_id: i64, app: ListedApp) -> AdapterResult<ListedApp> {
        let mut store = lock_store(&self.store)?;
        let apps = store.apps.entry(github_id).or_default();
        if apps.iter().any(|existing| {
            existing.name.eq_ignore_ascii_case(app.name.trim()) && existing.web_url == app.web_url
        }) {
            return Err(AdapterError::new("App is already listed"));
        }
        apps.push(app.clone());
        Ok(app)
    }

    fn update_listed_app(
        &self,
        github_id: i64,
        name: &str,
        app: ListedApp,
    ) -> AdapterResult<Option<ListedApp>> {
        let mut store = lock_store(&self.store)?;
        let Some(apps) = store.apps.get_mut(&github_id) else {
            return Ok(None);
        };
        let Some(index) = apps
            .iter()
            .position(|existing| existing.name.eq_ignore_ascii_case(name))
        else {
            return Ok(None);
        };
        if apps.iter().enumerate().any(|(other, existing)| {
            other != index
                && existing.name.eq_ignore_ascii_case(app.name.trim())
                && existing.web_url == app.web_url
        }) {
            return Err(AdapterError::new("App is already listed"));
        }
        apps[index] = app.clone();
        Ok(Some(app))
    }

    fn delete_listed_app(&self, github_id: i64, name: &str) -> AdapterResult<bool> {
        let mut store = lock_store(&self.store)?;
        let Some(apps) = store.apps.get_mut(&github_id) else {
            return Ok(false);
        };
        let Some(index) = apps
            .iter()
            .position(|app| app.name.eq_ignore_ascii_case(name))
        else {
            return Ok(false);
        };
        apps.remove(index);
        Ok(true)
    }
}

fn field_string(field: &Field<String>) -> Option<&str> {
    match field {
        Field::Value(value) => Some(value),
        Field::Null | Field::Undefined => None,
    }
}
