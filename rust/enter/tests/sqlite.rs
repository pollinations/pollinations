use std::path::PathBuf;

use pollinations_enter::{
    adapters::PersistenceAdapter,
    model::{
        empty_agent, empty_earnings_row, empty_earnings_transaction, empty_listed_app, empty_quest,
        empty_reward, empty_site, empty_usage_record, Account, ApiKey, CreatePromptAgentInput,
        EarningsRequest, EarningsTransactionsRequest, UpdateKeyOptions, UpdatePromptAgentPatch,
        UsageRequest,
    },
    shared::{domain::ApiKeyType, sdk::account::DeveloperEarningsSource, Field},
    sqlite::{SqlitePersistence, LOCAL_SCHEMA_MIGRATIONS},
};
use uuid::Uuid;

struct TempDatabase {
    path: PathBuf,
}

impl TempDatabase {
    fn new() -> (Self, String) {
        let path = PathBuf::from("target").join(format!("enter-sqlite-{}.db", Uuid::new_v4()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        (Self { path }, url)
    }
}

impl Drop for TempDatabase {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn usage_request() -> UsageRequest {
    UsageRequest {
        user_id: "user-1".to_owned(),
        api_key_ids: Vec::new(),
        models: Vec::new(),
        options: Default::default(),
        timezone: "UTC".to_owned(),
    }
}

fn earnings_request() -> EarningsRequest {
    EarningsRequest {
        user_id: "user-1".to_owned(),
        options: Default::default(),
        timezone: "UTC".to_owned(),
    }
}

fn earnings_transactions_request() -> EarningsTransactionsRequest {
    EarningsTransactionsRequest {
        user_id: "user-1".to_owned(),
        options: Default::default(),
        limit: 100,
        before: None,
        before_event_id: None,
        before_source: None,
        before_entity_id: None,
        timezone: "UTC".to_owned(),
    }
}

#[tokio::test]
async fn sqlite_migrations_are_idempotent_and_records_survive_reopen() {
    let (_file, url) = TempDatabase::new();
    let database = SqlitePersistence::connect(&url).await.unwrap();
    database.migrate().await.unwrap();
    assert_eq!(
        database.schema_version().await.unwrap(),
        LOCAL_SCHEMA_MIGRATIONS.len() as i64
    );
    database.migrate().await.unwrap();

    let mut account = Account::new("user-1");
    account.github_id = Some(42);
    account.github_username = Some("octocat".to_owned());
    database.save_account(account.clone()).unwrap();

    let key = ApiKey::new("key-1", "user-1", "sk_test", ApiKeyType::Secret);
    database.create_api_key(key.clone()).unwrap();

    let mut agent = empty_agent();
    agent.id = "agent-1".to_owned();
    agent.name = "helper".to_owned();
    database.save_agent("user-1", agent.clone()).unwrap();

    let mut site = empty_site();
    site.name = "my-site".to_owned();
    site.url = "https://my-site.pollinations.app".to_owned();
    site.created_at = "2026-01-01T00:00:00Z".to_owned();
    database.save_site("user-1", site.clone()).unwrap();

    let mut usage = empty_usage_record();
    usage.api_key_id = Field::Value("key-1".to_owned());
    usage.model = "model-a".to_owned();
    usage.timestamp = "2026-04-14 12:10:00".to_owned();
    usage.cursor_event_id = "event-1".to_owned();
    database.record_usage("user-1", usage).unwrap();

    let mut earnings = empty_earnings_row();
    earnings.date = "2026-04-14".to_owned();
    earnings.entity_id = "entity-1".to_owned();
    earnings.source = DeveloperEarningsSource::ByopMarkup;
    database
        .record_earnings("user-1", earnings.clone())
        .unwrap();

    let mut transaction = empty_earnings_transaction();
    transaction.timestamp = "2026-04-14 12:10:00".to_owned();
    transaction.cursor_event_id = "event-1".to_owned();
    transaction.cursor_entity_id = "entity-1".to_owned();
    database
        .record_earnings_transaction("user-1", transaction.clone())
        .unwrap();

    let mut quest = empty_quest();
    quest.id = "quest-1".to_owned();
    database.save_quest_card("user-1", quest.clone()).unwrap();

    let mut reward = empty_reward();
    reward.id = "reward-1".to_owned();
    reward.quest_id = Some("quest-1".to_owned());
    reward.user_id = Some("user-1".to_owned());
    database.save_reward("user-1", reward.clone()).unwrap();
    database
        .save_previous_quest_claim("user-1", "old-quest", "claimed")
        .unwrap();

    drop(database);
    let reopened = SqlitePersistence::connect(&url).await.unwrap();
    reopened.migrate().await.unwrap();
    assert_eq!(reopened.get_account("user-1").unwrap(), Some(account));
    assert_eq!(reopened.get_api_key("user-1", "key-1").unwrap(), Some(key));
    assert_eq!(
        reopened.get_agent("user-1", "agent-1").unwrap(),
        Some(agent)
    );
    assert_eq!(reopened.get_site("user-1", "my-site").unwrap(), Some(site));
    assert_eq!(reopened.usage(usage_request()).unwrap().len(), 1);
    assert_eq!(
        reopened.earnings(earnings_request()).unwrap(),
        vec![earnings]
    );
    assert_eq!(
        reopened
            .earnings_transactions(earnings_transactions_request())
            .unwrap(),
        vec![transaction]
    );
    assert_eq!(reopened.quest_cards("user-1").unwrap(), vec![quest]);
    assert_eq!(reopened.quest_rewards("user-1").unwrap(), vec![reward]);
    assert_eq!(
        reopened
            .previous_quest_claims("user-1")
            .unwrap()
            .get("old-quest"),
        Some(&"claimed".to_owned())
    );
}

#[tokio::test]
async fn sqlite_adapter_preserves_key_agent_site_and_app_contracts() {
    let database = SqlitePersistence::connect_local().await.unwrap();
    database.migrate().await.unwrap();
    let mut account = Account::new("user-1");
    account.github_id = Some(42);
    account.github_username = Some("octocat".to_owned());
    account.community_endpoints_allowed = true;
    database.save_account(account).unwrap();

    let input = CreatePromptAgentInput {
        name: "helper".to_owned(),
        title: "Helper".to_owned(),
        description: String::new(),
        visibility: "private".to_owned(),
        required_safety_features: vec!["privacy".to_owned()],
        system_prompt: "Be helpful".to_owned(),
        base_model: "model-a".to_owned(),
        mcp_servers: vec!["ffmpeg".to_owned()],
        r#type: "prompt_agent".to_owned(),
    };
    let created = database.create_agent("user-1", input).unwrap();
    let updated = database
        .update_agent(
            "user-1",
            &created.id,
            UpdatePromptAgentPatch {
                title: Field::Value("Updated helper".to_owned()),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated.title, "Updated helper");
    assert_eq!(updated.config["systemPrompt"], "Be helpful");

    let key = ApiKey::new("key-1", "user-1", "sk_old", ApiKeyType::Secret);
    database.create_api_key(key).unwrap();
    let updated_key = database
        .update_api_key(
            "user-1",
            "key-1",
            UpdateKeyOptions {
                name: Some("renamed".to_owned()),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated_key.name.as_deref(), Some("renamed"));
    let rotated = database
        .rotate_api_key("user-1", "key-1", "sk_new")
        .unwrap()
        .unwrap();
    assert_eq!(rotated.secret.as_deref(), Some("sk_new"));

    let mut site = empty_site();
    site.name = "my-site".to_owned();
    site.url = "https://my-site.pollinations.app".to_owned();
    site.created_at = "2026-01-01T00:00:00Z".to_owned();
    database.save_site("user-1", site).unwrap();
    assert_eq!(database.list_sites("user-1").unwrap().data.len(), 1);

    let mut app = empty_listed_app();
    app.name = "Mine".to_owned();
    app.web_url = "https://mine.example".to_owned();
    database.create_listed_app(42, app.clone()).unwrap();
    let mut changed = app.clone();
    changed.description = "Updated".to_owned();
    changed.name = "Renamed".to_owned();
    let updated_app = database
        .update_listed_app(42, "Mine", changed.clone())
        .unwrap()
        .unwrap();
    assert_eq!(updated_app, changed);
    assert!(database.delete_listed_app(42, "renamed").unwrap());
    assert!(database.list_apps(42).unwrap().is_empty());
}

#[tokio::test]
async fn sqlite_rejects_non_local_database_urls() {
    let result = SqlitePersistence::connect("https://example.invalid/enter.db").await;
    assert!(result.is_err());
}
