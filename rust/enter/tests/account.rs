use std::sync::Arc;

use axum::{
    body::Body,
    http::{header, HeaderMap, Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use pollinations_enter::adapters::PersistenceAdapter;
use pollinations_enter::shared::{
    billing::{BalanceBucket, RewardRecord},
    domain::ApiKeyType,
    sdk::account::{
        AccountPermission, AccountQuest, AccountQuestState, DailyUsageRecord, DeveloperEarningsRow,
        DeveloperEarningsSource, Site, UsageRecord,
    },
    Field,
};
use pollinations_enter::{
    mock::{MockAuth, MockBilling, MockPersistence, MockStore, SharedStore},
    model::{
        empty_agent, empty_daily_usage_record, empty_earnings_row, empty_earnings_transaction,
        empty_listed_app, empty_quest, empty_reward, empty_site, empty_usage_record, Account,
        Agent, ApiKey, EarningsTransaction, ListedApp,
    },
    router, AppState,
};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestContext {
    app: Router,
    store: SharedStore,
}

impl TestContext {
    fn new() -> Self {
        let store = MockStore::shared();
        {
            let mut mock = store.lock().unwrap();
            let mut account = Account::new("user-1");
            account.github_id = Some(42);
            account.github_username = Some("octocat".to_owned());
            account.image = Some("https://example.test/avatar.png".to_owned());
            account.name = Some("Octo Cat".to_owned());
            account.email = Some("octo@example.test".to_owned());
            account.community_endpoints_allowed = true;
            account.discord_available = true;
            mock.insert_account(account);
            mock.set_balance("user-1", dec("10.5"), dec("25.25"), false);

            let mut primary = ApiKey::new("key-1", "user-1", "sk_test", ApiKeyType::Secret);
            primary.name = Some("primary".to_owned());
            primary.allowed_models = Some(vec!["text".to_owned(), "image".to_owned()]);
            primary.account_permissions = Some(vec![
                AccountPermission::Profile,
                AccountPermission::Usage,
                AccountPermission::Keys,
                AccountPermission::Machines,
            ]);
            primary.pollen_budget = Some(dec("7"));
            mock.insert_api_key(primary);

            let mut no_scope = ApiKey::new("key-2", "user-1", "sk_no_scope", ApiKeyType::Secret);
            no_scope.name = Some("no-scope".to_owned());
            mock.insert_api_key(no_scope);

            mock.add_session("sess_owner", "user-1");
            mock.insert_usage(
                "user-1",
                usage_record("key-1", "event-2", "gpt-a", "2026-04-14 12:10:00"),
            );
            mock.insert_usage(
                "user-1",
                usage_record("key-2", "event-1", "gpt-b", "2026-04-14 12:09:00"),
            );
            mock.insert_daily_usage("user-1", daily_record("key-1", "gpt-a"));
            mock.insert_daily_usage("user-1", daily_record("key-2", "gpt-b"));
        }
        let state = AppState::new(
            Arc::new(MockAuth::new(store.clone())),
            Arc::new(MockBilling::new(store.clone())),
            Arc::new(MockPersistence::new(store.clone())),
        );
        Self {
            app: router(state),
            store,
        }
    }

    fn insert_key(&self, key: ApiKey) {
        self.store.lock().unwrap().insert_api_key(key);
    }

    fn set_balance(&self, tier: &str, pack: &str, restricted: bool) {
        self.store
            .lock()
            .unwrap()
            .set_balance("user-1", dec(tier), dec(pack), restricted);
    }

    fn add_pack_purchase(&self, amount: &str) {
        self.store
            .lock()
            .unwrap()
            .add_pack_purchase("user-1", dec(amount));
    }

    fn add_agent_session(&self, token: &str, key_id: &str) {
        self.store.lock().unwrap().add_agent_session(token, key_id);
    }

    fn insert_earnings_row(&self, row: DeveloperEarningsRow) {
        self.store
            .lock()
            .unwrap()
            .insert_earnings_row("user-1", row);
    }

    fn insert_earnings_transaction(&self, transaction: EarningsTransaction) {
        self.store
            .lock()
            .unwrap()
            .insert_earnings_transaction("user-1", transaction);
    }

    fn insert_quest_card(&self, card: AccountQuest) {
        self.store.lock().unwrap().insert_quest_card("user-1", card);
    }

    fn insert_reward(&self, reward: RewardRecord) {
        self.store.lock().unwrap().insert_reward("user-1", reward);
    }

    fn insert_pending_reward(&self, reward: RewardRecord) {
        self.store
            .lock()
            .unwrap()
            .insert_pending_reward("user-1", reward);
    }

    fn insert_previous_claim(&self, quest_id: &str, state: &str) {
        self.store
            .lock()
            .unwrap()
            .insert_previous_claim("user-1", quest_id, state);
    }

    fn insert_app(&self, github_id: i64, app: ListedApp) {
        self.store.lock().unwrap().insert_app(github_id, app);
    }

    fn insert_site(&self, site: Site) {
        self.store.lock().unwrap().insert_site("user-1", site);
    }

    fn insert_agent(&self, agent: Agent) {
        self.insert_agent_for("user-1", agent);
    }

    fn insert_agent_for(&self, user_id: &str, agent: Agent) {
        self.store.lock().unwrap().insert_agent(user_id, agent);
    }
}

fn dec(value: &str) -> Decimal {
    value.parse().unwrap()
}

fn usage_record(key_id: &str, event_id: &str, model: &str, timestamp: &str) -> UsageRecord {
    UsageRecord {
        api_key_id: Field::Value(key_id.to_owned()),
        timestamp: timestamp.to_owned(),
        cursor_event_id: event_id.to_owned(),
        model: model.to_owned(),
        api_key: "test-key".to_owned(),
        input_text_tokens: 10.0,
        output_text_tokens: 20.0,
        cost_usd: 0.001,
        response_time_ms: 123.0,
        ..empty_usage_record()
    }
}

fn daily_record(key_id: &str, model: &str) -> DailyUsageRecord {
    DailyUsageRecord {
        api_key_id: Some(key_id.to_owned()),
        api_key: Field::Value("test-key".to_owned()),
        date: "2026-04-14".to_owned(),
        model: model.to_owned(),
        requests: 3,
        cost_usd: 10.0,
        ..empty_daily_usage_record()
    }
}

fn earnings_row(
    date: &str,
    entity_id: &str,
    source: DeveloperEarningsSource,
) -> DeveloperEarningsRow {
    DeveloperEarningsRow {
        date: date.to_owned(),
        entity_id: entity_id.to_owned(),
        entity_name: "BYOP App".to_owned(),
        source,
        requests: 5,
        paid_requests: 3,
        tier_requests: 2,
        baseline_price: 0.4,
        pollen_earned: 0.1,
        paid_earned: 0.08,
        tier_earned: 0.02,
        cost_usd: 0.5,
        reward_rate: 0.25,
        ..empty_earnings_row()
    }
}

fn earnings_transaction(event_id: &str, source: &str, entity_id: &str) -> EarningsTransaction {
    EarningsTransaction {
        timestamp: "2026-04-14 12:10:00".to_owned(),
        cursor_event_id: event_id.to_owned(),
        cursor_source: source.to_owned(),
        cursor_entity_id: entity_id.to_owned(),
        entity_name: "BYOP App".to_owned(),
        model: Some("gpt-a".to_owned()),
        meter_source: Some("tier".to_owned()),
        pollen_earned: 0.1,
        ..empty_earnings_transaction()
    }
}

fn quest_card(id: &str, state: AccountQuestState) -> AccountQuest {
    AccountQuest {
        id: id.to_owned(),
        title: id.to_owned(),
        description: "Quest description".to_owned(),
        category: "contribute".to_owned(),
        state,
        reward_amount: 1.0,
        ..empty_quest()
    }
}

fn reward(id: &str, quest_id: &str, amount: &str, claimed: bool) -> RewardRecord {
    RewardRecord {
        id: id.to_owned(),
        idempotency_key: format!("idempotency-{id}"),
        user_id: Some("user-1".to_owned()),
        quest_id: Some(quest_id.to_owned()),
        title: "Quest reward".to_owned(),
        url: Some("https://example.test/quest".to_owned()),
        pollen_amount: dec(amount),
        balance_bucket: BalanceBucket::Tier,
        earned_at: 1_700_000_000,
        claimed_at: claimed.then_some(1_700_000_100),
        ..empty_reward()
    }
}

fn listed_app(name: &str) -> ListedApp {
    ListedApp {
        name: name.to_owned(),
        emoji: Some("🧩".to_owned()),
        description: "Does a thing".to_owned(),
        web_url: format!("https://{name}.example"),
        screenshot_url: None,
        category: Some("creative".to_owned()),
        platforms: vec!["web".to_owned()],
        repository_url: None,
        issue_url: None,
        approved_date: Some("2026-01-01".to_owned()),
        byop: true,
        requests_24h: Some(42.0),
        ..empty_listed_app()
    }
}

fn agent(id: &str) -> Agent {
    Agent {
        id: id.to_owned(),
        name: "helper".to_owned(),
        model: Some("community/octocat/helper".to_owned()),
        title: "Helper".to_owned(),
        description: Some("Helps with tasks".to_owned()),
        visibility: "public".to_owned(),
        r#type: "prompt_agent".to_owned(),
        required_safety_features: vec!["web_search".to_owned()],
        created_at: "2026-01-01T00:00:00Z".to_owned(),
        updated_at: "2026-01-02T00:00:00Z".to_owned(),
        config: json!({
            "systemPrompt": "Be helpful",
            "baseModel": "openai/gpt-5-nano",
            "mcpServers": [],
        })
        .as_object()
        .unwrap()
        .clone(),
        ..empty_agent()
    }
}

fn create_agent_input(name: &str) -> Value {
    json!({
        "name": name,
        "title": "Helper",
        "description": "Helps with tasks",
        "visibility": "private",
        "requiredSafetyFeatures": ["privacy"],
        "systemPrompt": "Be helpful",
        "baseModel": "openai/gpt-5-nano",
        "mcpServers": ["ffmpeg"],
        "type": "prompt_agent"
    })
}

fn site(name: &str) -> Site {
    Site {
        name: name.to_owned(),
        url: format!("https://{name}.pollinations.app"),
        created_at: "2026-01-01T00:00:00Z".to_owned(),
        published_at: Field::Value("2026-01-02T00:00:00Z".to_owned()),
        blocked: false,
        ..empty_site()
    }
}

async fn call(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, String) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let request = builder
        .body(Body::from(
            body.map(|value| value.to_string()).unwrap_or_default(),
        ))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, headers, String::from_utf8(body.to_vec()).unwrap())
}

async fn json_call(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let (status, headers, body) = call(app, method, uri, token, body).await;
    let value = serde_json::from_str(&body).unwrap_or(Value::Null);
    (status, headers, value)
}

#[tokio::test]
async fn profile_is_permission_gated_and_private() {
    let context = TestContext::new();
    let (status, headers, body) = json_call(
        &context.app,
        Method::GET,
        "/api/account/profile",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.get("name").is_none());
    assert!(body.get("email").is_none());
    assert_eq!(body["githubUsername"], "octocat");
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .unwrap()
            .to_str()
            .unwrap(),
        "private, no-store, max-age=0"
    );
    assert_eq!(headers.get("pragma").unwrap().to_str().unwrap(), "no-cache");

    let (_, _, session) = json_call(
        &context.app,
        Method::GET,
        "/api/account/profile",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(session["name"], "Octo Cat");
    assert_eq!(session["email"], "octo@example.test");

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/profile",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn balance_preserves_key_budget_and_quest_restrictions() {
    let context = TestContext::new();
    let mut budget_only = ApiKey::new("key-budget", "user-1", "sk_budget_only", ApiKeyType::Secret);
    budget_only.pollen_budget = Some(dec("7"));
    context.insert_key(budget_only);

    let (status, _, body) = json_call(
        &context.app,
        Method::GET,
        "/api/account/balance",
        Some("sk_budget_only"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["balance"], 7.0);
    assert!(body.get("accountBalance").is_none());

    context.set_balance("10.5", "25.25", true);
    let (_, _, restricted) = json_call(
        &context.app,
        Method::GET,
        "/api/account/balance",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(restricted["balance"], 25.25);
    assert_eq!(restricted["accountBalance"]["total"], 25.25);
    assert_eq!(restricted["accountBalance"]["tier"], 0.0);
    assert_eq!(restricted["accountBalance"]["paid"], 25.25);
    assert_eq!(restricted["accountBalance"]["heldTier"], 10.5);
    assert_eq!(restricted["accountBalance"]["questPollenRestricted"], true);
    assert_eq!(restricted["accountBalance"]["requestLimit"], 5);

    context.add_pack_purchase("2");
    let (_, _, purchased) = json_call(
        &context.app,
        Method::GET,
        "/api/account/balance",
        Some("sess_owner"),
        None,
    )
    .await;
    assert!(purchased["accountBalance"].get("requestLimit").is_none());
}

#[tokio::test]
async fn key_lifecycle_never_lists_secrets_and_rotates_credentials() {
    let context = TestContext::new();
    let (_, _, list) = json_call(
        &context.app,
        Method::GET,
        "/api/account/keys",
        Some("sess_owner"),
        None,
    )
    .await;
    assert!(!list.to_string().contains("sk_test"));
    assert!(list["data"].as_array().unwrap().len() >= 2);

    let (status, _, created) = json_call(
        &context.app,
        Method::POST,
        "/api/account/keys",
        Some("sess_owner"),
        Some(json!({ "name": "child", "accountPermissions": ["usage"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let secret = created["key"].as_str().unwrap().to_owned();
    assert!(secret.starts_with("sk_"));
    assert_eq!(created["permissions"]["account"], json!(["usage"]));

    let (_, _, list_after_create) = json_call(
        &context.app,
        Method::GET,
        "/api/account/keys",
        Some("sess_owner"),
        None,
    )
    .await;
    assert!(!list_after_create.to_string().contains(&secret));

    let (status, _, rotated) = json_call(
        &context.app,
        Method::POST,
        "/api/account/keys/key-1/rotate",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let new_secret = rotated["key"].as_str().unwrap().to_owned();
    assert_ne!(new_secret, "sk_test");

    let (old_status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/key",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(old_status, StatusCode::UNAUTHORIZED);
    let (new_status, _, info) = json_call(
        &context.app,
        Method::GET,
        "/api/account/key",
        Some(&new_secret),
        None,
    )
    .await;
    assert_eq!(new_status, StatusCode::OK);
    assert_eq!(info["id"], "key-1");
    assert_eq!(info["permissions"]["account"][0], "profile");
}

#[tokio::test]
async fn usage_is_scoped_filtered_and_exportable() {
    let context = TestContext::new();
    let (status, _, body) = json_call(
        &context.app,
        Method::GET,
        "/api/account/usage?api_key_ids=key-2,key-1,key-1&models=gpt-b,gpt-a,gpt-a",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["count"], 2);
    assert_eq!(body["usage"][0]["model"], "gpt-a");
    assert_eq!(body["usage"][1]["model"], "gpt-b");

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/usage",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, own_usage) = json_call(
        &context.app,
        Method::GET,
        "/api/account/key/usage",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(own_usage["count"], 1);
    assert_eq!(own_usage["usage"][0]["api_key_id"], "key-2");

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/usage?limit=0",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, headers, csv) = call(
        &context.app,
        Method::GET,
        "/api/account/usage/daily?format=csv&api_key_ids=key-2,key-1,key-1",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CONTENT_TYPE).unwrap(), "text/csv");
    assert_eq!(csv.lines().count(), 3);
    assert!(csv.contains("key-1"));
    assert!(csv.contains("key-2"));
}

#[tokio::test]
async fn agent_tokens_cannot_read_account_or_key_usage() {
    let context = TestContext::new();
    context.add_agent_session("ag_test", "key-2");

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/balance",
        Some("ag_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/key/usage",
        Some("ag_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, info) = json_call(
        &context.app,
        Method::GET,
        "/api/account/key",
        Some("ag_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(info["permissions"]["account"].is_null());
}

#[tokio::test]
async fn earnings_routes_roll_up_and_validate() {
    let context = TestContext::new();
    let first = earnings_row(
        "2026-04-14",
        "key_byop_app_1",
        DeveloperEarningsSource::ByopMarkup,
    );
    let second = DeveloperEarningsRow {
        date: "2026-04-15".to_owned(),
        requests: 15,
        baseline_price: 0.8,
        pollen_earned: 0.3,
        paid_earned: 0.24,
        tier_earned: 0.06,
        cost_usd: 1.1,
        reward_rate: 0.45,
        ..first.clone()
    };
    let community = DeveloperEarningsRow {
        entity_id: "owner/model".to_owned(),
        entity_name: "=1+1".to_owned(),
        source: DeveloperEarningsSource::CommunityModel,
        requests: 7,
        paid_requests: 2,
        tier_requests: 5,
        baseline_price: 0.4,
        pollen_earned: 0.3,
        paid_earned: 0.12,
        tier_earned: 0.18,
        cost_usd: 0.4,
        reward_rate: 0.75,
        ..earnings_row(
            "2026-04-14",
            "owner/model",
            DeveloperEarningsSource::CommunityModel,
        )
    };
    for row in [first, second, community] {
        context.insert_earnings_row(row);
    }
    context.insert_earnings_transaction(earnings_transaction(
        "event-1",
        "byop_markup",
        "key_byop_app_1",
    ));

    let (status, _, body) = json_call(
        &context.app,
        Method::GET,
        "/api/account/earnings?days=30",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["daily"].as_array().unwrap().len(), 3);
    assert_eq!(body["perEntity"].as_array().unwrap().len(), 2);
    let byop = &body["perEntity"][0];
    assert_eq!(byop["requests"], 20);
    assert_eq!(byop["paid_requests"], 6);
    assert_eq!(byop["tier_requests"], 4);
    assert!((byop["pollen_earned"].as_f64().unwrap() - 0.4).abs() < 1e-9);
    assert!((byop["reward_rate"].as_f64().unwrap() - 0.4).abs() < 1e-9);
    assert!(body.get("total").is_none());
    assert!(body.get("bySource").is_none());

    let (status, headers, csv) = call(
        &context.app,
        Method::GET,
        "/api/account/earnings?format=csv",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CONTENT_TYPE).unwrap(), "text/csv");
    assert!(csv.starts_with(
        "date,source,entity_id,entity_name,requests,baseline_price,pollen_earned,paid_earned,tier_earned,cost_usd,reward_rate"
    ));
    assert!(csv.contains("'=1+1"));

    let (status, _, transactions) = json_call(
        &context.app,
        Method::GET,
        "/api/account/earnings/transactions?limit=50",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(transactions["count"], 1);
    assert_eq!(
        transactions["transactions"][0]["cursor_event_id"],
        "event-1"
    );
    assert!(transactions.get("has_more").is_none());

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/earnings/transactions?before=2026-04-14T12:10:00.000Z&before_event_id=event-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/earnings?days=366",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/earnings",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn quest_routes_merge_rewards_and_claim_once() {
    let context = TestContext::new();
    context.insert_quest_card(quest_card("use_app", AccountQuestState::Available));
    context.insert_quest_card(quest_card("early_adopter", AccountQuestState::ComingSoon));
    context.insert_reward(reward("reward-1", "use_app", "5", false));
    context.insert_previous_claim("old_quest", "claimed");

    let (status, _, body) = json_call(
        &context.app,
        Method::GET,
        "/api/account/quests",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let quests = body["quests"].as_array().unwrap();
    let use_app = quests
        .iter()
        .find(|quest| quest["id"] == "use_app")
        .unwrap();
    assert_eq!(use_app["status"], "completed");
    assert_eq!(use_app["reward"]["id"], "reward-1");
    let early = quests
        .iter()
        .find(|quest| quest["id"] == "early_adopter")
        .unwrap();
    assert_eq!(early["status"], "coming_soon");

    let (status, _, rewards) = json_call(
        &context.app,
        Method::GET,
        "/api/account/quests/rewards",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(rewards.get("previousClaims").is_none());
    assert_eq!(rewards["rewards"][0]["url"], "https://example.test/quest");
    assert!(rewards["rewards"][0].get("idempotencyKey").is_none());

    let (_, _, session_rewards) = json_call(
        &context.app,
        Method::GET,
        "/api/account/quests/rewards",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(session_rewards["previousClaims"]["old_quest"], "claimed");

    let (status, _, _) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/rewards/reward-1/claim",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, claimed) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/rewards/reward-1/claim",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(claimed["claimed"], true);
    assert_eq!(claimed["newBalance"], 15.5);
    assert!(!claimed["reward"]["claimedAt"].is_null());

    let (_, _, claimed_again) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/rewards/reward-1/claim",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(claimed_again["claimed"], false);
    let (_, _, balance) = json_call(
        &context.app,
        Method::GET,
        "/api/account/balance",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(balance["accountBalance"]["tier"], 15.5);

    context.insert_pending_reward(reward("reward-2", "top_up", "2", false));
    let (status, _, _) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/check",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, checked) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/check",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(checked["recorded"], 1);
    let (_, _, checked_again) = json_call(
        &context.app,
        Method::POST,
        "/api/account/quests/check",
        Some("sess_owner"),
        None,
    )
    .await;
    assert_eq!(checked_again["recorded"], 0);
}

#[tokio::test]
async fn apps_and_sites_discovery_are_scoped_and_permission_checked() {
    let context = TestContext::new();
    context.insert_app(42, listed_app("Mine"));
    context.insert_app(999, listed_app("Other"));
    context.insert_site(site("my-site"));

    let (status, _, apps) = json_call(
        &context.app,
        Method::GET,
        "/api/account/apps",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(apps["apps"].as_array().unwrap().len(), 1);
    assert_eq!(apps["apps"][0]["name"], "Mine");
    assert_eq!(apps["apps"][0]["requests24h"], 42.0);

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/sites",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, sites) = json_call(
        &context.app,
        Method::GET,
        "/api/account/sites",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sites["data"].as_array().unwrap().len(), 1);
    assert_eq!(sites["data"][0]["name"], "my-site");
    assert_eq!(sites["data"][0]["url"], "https://my-site.pollinations.app");
    assert_eq!(sites["limits"]["sites"], 5);
    assert_eq!(sites["limits"]["bytesPerSite"], 209_715_200);
    assert_eq!(sites["limits"]["bytesPerInlineDeploy"], 5_242_880);

    let (status, _, _) =
        json_call(&context.app, Method::GET, "/api/account/apps", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn site_list_orders_newest_first() {
    let context = TestContext::new();
    let (status, _, baseline) = json_call(
        &context.app,
        Method::GET,
        "/api/account/sites",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let mut oldest = site("oldest");
    oldest.created_at = "2026-01-01T00:00:00Z".to_owned();
    context.insert_site(oldest);
    let mut newest = site("newest");
    newest.created_at = "2026-03-01T00:00:00Z".to_owned();
    context.insert_site(newest);
    let mut middle = site("middle");
    middle.created_at = "2026-02-01T00:00:00Z".to_owned();
    context.insert_site(middle);
    let mut foreign = site("foreign");
    foreign.created_at = "2026-04-01T00:00:00Z".to_owned();
    context.store.lock().unwrap().insert_site("user-2", foreign);

    let (status, _, list) = json_call(
        &context.app,
        Method::GET,
        "/api/account/sites",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["limits"], baseline["limits"]);
    assert_eq!(list["data"].as_array().unwrap().len(), 3);
    let names = list["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|site| site["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(names, vec!["newest", "middle", "oldest"]);
    assert!(!names.contains(&"foreign"));
}

#[tokio::test]
async fn agent_list_and_get_are_scoped() {
    let context = TestContext::new();
    context.insert_agent(agent("agent-1"));

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents",
        Some("sk_no_scope"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, list) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["data"].as_array().unwrap().len(), 1);
    assert_eq!(list["data"][0]["model"], "community/octocat/helper");
    assert_eq!(list["data"][0]["systemPrompt"], "Be helpful");

    let (status, _, fetched) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["id"], "agent-1");
    assert_eq!(fetched["baseModel"], "openai/gpt-5-nano");

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/missing",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn agent_list_orders_newest_first() {
    let context = TestContext::new();
    let mut oldest = agent("oldest");
    oldest.created_at = "2026-01-01T00:00:00Z".to_owned();
    context.insert_agent(oldest);
    let mut newest = agent("newest");
    newest.created_at = "2026-03-01T00:00:00Z".to_owned();
    context.insert_agent(newest);
    let mut middle = agent("middle");
    middle.created_at = "2026-02-01T00:00:00Z".to_owned();
    context.insert_agent(middle);
    let mut foreign = agent("foreign");
    foreign.created_at = "2026-04-01T00:00:00Z".to_owned();
    context.insert_agent_for("user-2", foreign);

    let (status, _, list) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["data"].as_array().unwrap().len(), 3);
    let ids = list["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|agent| agent["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, vec!["newest", "middle", "oldest"]);
}

#[tokio::test]
async fn agent_patch_updates_only_owned_prompt_agent() {
    let context = TestContext::new();
    let mut existing = agent("agent-1");
    existing.updated_at = "2000-01-01T00:00:00Z".to_owned();
    context.insert_agent(existing);
    context.insert_agent(agent("agent-2"));

    let (_, _, before) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    let (_, _, other_before) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-2",
        Some("sk_test"),
        None,
    )
    .await;

    let (status, _, updated) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        Some(json!({
            "title": "  Updated helper  ",
            "description": "",
            "systemPrompt": "  Be concise  ",
            "baseModel": "openai/gpt-5-mini",
            "mcpServers": ["ffmpeg"],
            "requiredSafetyFeatures": ["privacy", "secrets"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["title"], "Updated helper");
    assert!(updated["description"].is_null());
    assert_eq!(updated["systemPrompt"], "Be concise");
    assert_eq!(updated["baseModel"], "openai/gpt-5-mini");
    assert_eq!(updated["mcpServers"], json!(["ffmpeg"]));
    assert_eq!(
        updated["requiredSafetyFeatures"],
        json!(["privacy", "secrets"])
    );
    assert_eq!(updated["name"], before["name"]);
    assert_eq!(updated["visibility"], before["visibility"]);
    assert_eq!(updated["model"], before["model"]);
    assert_eq!(updated["createdAt"], before["createdAt"]);
    assert_ne!(updated["updatedAt"], before["updatedAt"]);

    let (status, _, fetched) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched, updated.clone());

    let (_, _, other_after) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-2",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(other_after, other_before);

    let (status, _, patched_again) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        Some(json!({ "title": "Only title" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched_again["title"], "Only title");
    assert_eq!(patched_again["description"], updated["description"]);
    assert_eq!(patched_again["systemPrompt"], updated["systemPrompt"]);
    assert_eq!(patched_again["baseModel"], updated["baseModel"]);
    assert_eq!(patched_again["mcpServers"], updated["mcpServers"]);
    assert_eq!(
        patched_again["requiredSafetyFeatures"],
        updated["requiredSafetyFeatures"]
    );
}

#[tokio::test]
async fn agent_patch_rejects_invalid_requests_without_mutation() {
    let context = TestContext::new();
    context.insert_agent(agent("agent-1"));
    let mut code_agent = agent("code-1");
    code_agent.r#type = "code_agent".to_owned();
    context.insert_agent(code_agent);
    context.insert_agent_for("user-2", agent("foreign-1"));

    let persistence = MockPersistence::new(context.store.clone());
    let before = persistence.list_agents("user-1").unwrap();
    let foreign_before = persistence.get_agent("user-2", "foreign-1").unwrap();

    let (status, _, _) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        None,
        Some(json!({ "title": "changed" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, _) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_no_scope"),
        Some(json!({ "title": "changed" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    for uri in [
        "/api/account/agents/missing",
        "/api/account/agents/foreign-1",
        "/api/account/agents/code-1",
    ] {
        let (status, _, _) = json_call(
            &context.app,
            Method::PATCH,
            uri,
            Some("sk_test"),
            Some(json!({ "name": "new-name" })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    let invalid_patches = [
        json!({ "systemPrompt": "   " }),
        json!({ "baseModel": "" }),
        json!({ "mcpServers": ["unknown"] }),
        json!({ "requiredSafetyFeatures": ["unknown"] }),
        json!({ "name": "bad name" }),
        json!({ "visibility": "hidden" }),
        json!({ "systemPrompt": null }),
    ];
    for patch in invalid_patches {
        let (status, _, _) = json_call(
            &context.app,
            Method::PATCH,
            "/api/account/agents/agent-1",
            Some("sk_test"),
            Some(patch),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    assert_eq!(persistence.list_agents("user-1").unwrap(), before);
    assert_eq!(
        persistence.get_agent("user-2", "foreign-1").unwrap(),
        foreign_before
    );
}

#[tokio::test]
async fn agent_create_persists_owned_prompt_agent() {
    let context = TestContext::new();
    let mut input = create_agent_input("new-helper");
    let object = input.as_object_mut().unwrap();
    object.remove("type");
    object.remove("visibility");
    object.insert("title".to_owned(), json!("  New helper  "));
    object.insert("description".to_owned(), json!(""));

    let (status, _, created) = json_call(
        &context.app,
        Method::POST,
        "/api/account/agents",
        Some("sk_test"),
        Some(input),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let id = created["id"].as_str().unwrap().to_owned();
    assert!(!id.is_empty());
    assert_eq!(created["name"], "new-helper");
    assert_eq!(created["model"], "community/octocat/new-helper");
    assert_eq!(created["title"], "New helper");
    assert!(created["description"].is_null());
    assert_eq!(created["visibility"], "private");
    assert_eq!(created["type"], "prompt_agent");
    assert_eq!(created["systemPrompt"], "Be helpful");
    assert_eq!(created["baseModel"], "openai/gpt-5-nano");
    assert_eq!(created["mcpServers"], json!(["ffmpeg"]));
    assert_eq!(created["requiredSafetyFeatures"], json!(["privacy"]));
    assert_eq!(created["createdAt"], created["updatedAt"]);

    let uri = format!("/api/account/agents/{id}");
    let (status, _, fetched) =
        json_call(&context.app, Method::GET, &uri, Some("sk_test"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched, created.clone());

    let (_, _, list) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(list["data"].as_array().unwrap().len(), 1);
    assert_eq!(list["data"][0]["id"], created["id"]);
}

#[tokio::test]
async fn agent_delete_enforces_ownership_and_removes_record() {
    let context = TestContext::new();
    context.insert_agent(agent("agent-1"));
    context.insert_agent(agent("agent-2"));
    let mut code_agent = agent("code-1");
    code_agent.r#type = "code_agent".to_owned();
    context.insert_agent(code_agent);
    context.insert_agent_for("user-2", agent("foreign-1"));
    let persistence = MockPersistence::new(context.store.clone());
    let before = persistence.list_agents("user-1").unwrap();
    let foreign_before = persistence.get_agent("user-2", "foreign-1").unwrap();

    for (token, uri, expected) in [
        (
            None,
            "/api/account/agents/agent-1",
            StatusCode::UNAUTHORIZED,
        ),
        (
            Some("sk_no_scope"),
            "/api/account/agents/agent-1",
            StatusCode::FORBIDDEN,
        ),
        (
            Some("sk_test"),
            "/api/account/agents/missing",
            StatusCode::NOT_FOUND,
        ),
        (
            Some("sk_test"),
            "/api/account/agents/foreign-1",
            StatusCode::NOT_FOUND,
        ),
        (
            Some("sk_test"),
            "/api/account/agents/code-1",
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _, _) = json_call(&context.app, Method::DELETE, uri, token, None).await;
        assert_eq!(status, expected);
    }
    assert_eq!(persistence.list_agents("user-1").unwrap(), before);
    assert_eq!(
        persistence.get_agent("user-2", "foreign-1").unwrap(),
        foreign_before
    );

    let (status, _, deleted) = json_call(
        &context.app,
        Method::DELETE,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted, json!({ "id": "agent-1" }));
    assert!(persistence
        .get_agent("user-1", "agent-1")
        .unwrap()
        .is_none());
    assert!(persistence
        .get_agent("user-1", "agent-2")
        .unwrap()
        .is_some());
    assert_eq!(
        persistence.get_agent("user-2", "foreign-1").unwrap(),
        foreign_before
    );

    let (status, _, _) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = json_call(
        &context.app,
        Method::DELETE,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn agent_create_rejects_invalid_input_without_mutation() {
    let context = TestContext::new();
    context.insert_agent(agent("existing"));
    let persistence = MockPersistence::new(context.store.clone());
    let before = persistence.list_agents("user-1").unwrap();

    for token in [None, Some("sk_no_scope")] {
        let (status, _, _) = json_call(
            &context.app,
            Method::POST,
            "/api/account/agents",
            token,
            Some(create_agent_input("new-helper")),
        )
        .await;
        assert_eq!(
            status,
            if token.is_none() {
                StatusCode::UNAUTHORIZED
            } else {
                StatusCode::FORBIDDEN
            }
        );
    }

    let with_field = |name: &str, field: &str, value: Value| {
        let mut input = create_agent_input(name);
        input[field] = value;
        input
    };
    let invalid_inputs = [
        json!({}),
        with_field("bad", "name", json!("bad name")),
        with_field("bad-prompt", "systemPrompt", json!(" ")),
        with_field("bad-model", "baseModel", json!("")),
        with_field("bad-mcp", "mcpServers", json!(["unknown"])),
        with_field("bad-safety", "requiredSafetyFeatures", json!(["unknown"])),
        with_field("code", "type", json!("code_agent")),
        with_field("unknown-field", "repository", json!("octocat/repo")),
    ];
    for input in invalid_inputs {
        let (status, _, _) = json_call(
            &context.app,
            Method::POST,
            "/api/account/agents",
            Some("sk_test"),
            Some(input),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    let (status, _, _) = json_call(
        &context.app,
        Method::POST,
        "/api/account/agents",
        Some("sk_test"),
        Some(create_agent_input("helper")),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(persistence.list_agents("user-1").unwrap(), before);
}

#[tokio::test]
async fn agent_patch_updates_name_visibility_and_model_id() {
    let context = TestContext::new();
    let mut existing = agent("agent-1");
    existing.updated_at = "2000-01-01T00:00:00Z".to_owned();
    context.insert_agent(existing);
    let mut other = agent("agent-2");
    other.name = "other".to_owned();
    other.model = Some("community/octocat/other".to_owned());
    context.insert_agent(other);

    let (_, _, before) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    let (_, _, other_before) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-2",
        Some("sk_test"),
        None,
    )
    .await;

    let (status, _, updated) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        Some(json!({
            "name": "  renamed.helper  ",
            "visibility": "unlisted"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["name"], "renamed.helper");
    assert_eq!(updated["visibility"], "unlisted");
    assert_eq!(updated["model"], "community/octocat/renamed.helper");
    assert_eq!(updated["title"], before["title"]);
    assert_eq!(updated["description"], before["description"]);
    assert_eq!(updated["systemPrompt"], before["systemPrompt"]);
    assert_eq!(updated["baseModel"], before["baseModel"]);
    assert_eq!(updated["mcpServers"], before["mcpServers"]);
    assert_eq!(
        updated["requiredSafetyFeatures"],
        before["requiredSafetyFeatures"]
    );
    assert_eq!(updated["createdAt"], before["createdAt"]);
    assert_ne!(updated["updatedAt"], before["updatedAt"]);

    let (status, _, fetched) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched, updated.clone());
    let (_, _, other_after) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-2",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(other_after, other_before);

    let (status, _, title_only) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        Some(json!({ "title": "Title only" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(title_only["name"], updated["name"]);
    assert_eq!(title_only["visibility"], updated["visibility"]);
    assert_eq!(title_only["model"], updated["model"]);

    let (status, _, _) = json_call(
        &context.app,
        Method::PATCH,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        Some(json!({ "name": "other" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, _, after_conflict) = json_call(
        &context.app,
        Method::GET,
        "/api/account/agents/agent-1",
        Some("sk_test"),
        None,
    )
    .await;
    assert_eq!(after_conflict, title_only);
}
