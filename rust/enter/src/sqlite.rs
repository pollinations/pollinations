use std::{
    any::Any,
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    str::FromStr,
    sync::{
        mpsc::{self, Sender, SyncSender},
        Mutex,
    },
    thread::JoinHandle,
};

use serde::{de::DeserializeOwned, Serialize};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions, SqliteRow},
    QueryBuilder, Row, Sqlite,
};

use crate::{
    adapters::{AdapterError, AdapterResult, PersistenceAdapter},
    model::{
        decimal_from_f64, format_timestamp, key_start, now_unix, parse_timestamp, site_limits,
        Account, Agent, ApiKey, CreatePromptAgentInput, DailyUsageRequest, EarningsRequest,
        EarningsTransaction, EarningsTransactionsRequest, ListedApp, UpdateKeyOptions,
        UpdatePromptAgentPatch, UsageRequest,
    },
    shared::{
        billing::RewardRecord,
        sdk::account::{
            AccountQuest, DailyUsageRecord, DeveloperEarningsRow, DeveloperEarningsSource, Site,
            SitesResponse, UsageRecord,
        },
        Field,
    },
};
use rust_decimal::Decimal;
use uuid::Uuid;

/// Versioned, disposable-local schema. Each entry is applied once and recorded
/// in `enter_schema_migrations`; no production database is configured here.
pub const LOCAL_SCHEMA_MIGRATIONS: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS enter_accounts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS enter_agents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, payload TEXT NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS enter_agents_owner_name ON enter_agents(user_id, name)",
    "CREATE TABLE IF NOT EXISTS enter_sites (user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(user_id, name))",
    "CREATE UNIQUE INDEX IF NOT EXISTS enter_sites_name_unique ON enter_sites(name)",
    "CREATE TABLE IF NOT EXISTS enter_api_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, secret TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_api_keys_owner ON enter_api_keys(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, api_key_id TEXT, model TEXT, timestamp TEXT, cursor_event_id TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_usage_owner ON enter_usage(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_daily_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, api_key_id TEXT, date TEXT, model TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_daily_usage_owner ON enter_daily_usage(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_earnings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, date TEXT, entity_id TEXT, source TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_earnings_owner ON enter_earnings(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_earnings_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, timestamp TEXT, cursor_event_id TEXT, cursor_source TEXT, cursor_entity_id TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_earnings_transactions_owner ON enter_earnings_transactions(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_quest_cards (user_id TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(user_id, id))",
    "CREATE TABLE IF NOT EXISTS enter_rewards (id TEXT PRIMARY KEY, user_id TEXT, earned_at INTEGER, claimed_at INTEGER, idempotency_key TEXT, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_rewards_owner ON enter_rewards(user_id)",
    "CREATE TABLE IF NOT EXISTS enter_previous_claims (user_id TEXT NOT NULL, quest_id TEXT NOT NULL, claim_state TEXT NOT NULL, PRIMARY KEY(user_id, quest_id))",
    "CREATE TABLE IF NOT EXISTS enter_apps (id INTEGER PRIMARY KEY AUTOINCREMENT, github_id INTEGER NOT NULL, name TEXT NOT NULL, web_url TEXT NOT NULL, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS enter_apps_owner ON enter_apps(github_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS enter_apps_identity ON enter_apps(github_id, name, web_url)",
];

fn db_error(error: sqlx::Error) -> AdapterError {
    AdapterError::new(error.to_string())
}

fn json_error(error: serde_json::Error) -> AdapterError {
    AdapterError::new(error.to_string())
}

fn encode<T: Serialize>(value: &T) -> AdapterResult<String> {
    serde_json::to_string(value).map_err(json_error)
}

fn decode_payload<T: DeserializeOwned>(row: &SqliteRow) -> AdapterResult<T> {
    let payload: String = row.try_get("payload").map_err(db_error)?;
    serde_json::from_str(&payload).map_err(json_error)
}

/// Select typed JSON records using only internally supplied table/column names.
async fn select_json<T: DeserializeOwned>(
    pool: &SqlitePool,
    table: &'static str,
    filters: &[(&'static str, &str)],
    order_by: &'static str,
    limit: Option<usize>,
) -> AdapterResult<Vec<T>> {
    let mut query = QueryBuilder::<Sqlite>::new(format!("SELECT payload FROM {table}"));
    if !filters.is_empty() {
        query.push(" WHERE ");
        let mut separated = query.separated(" AND ");
        for (column, value) in filters {
            separated.push(*column);
            separated.push_unseparated(" = ");
            separated.push_bind_unseparated(*value);
        }
    }
    if !order_by.is_empty() {
        query.push(format!(" ORDER BY {order_by}"));
    }
    if let Some(limit) = limit {
        query.push(" LIMIT ");
        query.push_bind(limit as i64);
    }
    let rows = query.build().fetch_all(pool).await.map_err(db_error)?;
    rows.iter().map(decode_payload).collect()
}

async fn select_one_json<T: DeserializeOwned>(
    pool: &SqlitePool,
    table: &'static str,
    filters: &[(&'static str, &str)],
) -> AdapterResult<Option<T>> {
    Ok(select_json(pool, table, filters, "", Some(1))
        .await?
        .into_iter()
        .next())
}

/// Insert or update a JSON record. `None` means insert-only; some conflict keys
/// produce an upsert. All values are bound parameters, never interpolated.
async fn write_json(
    pool: &SqlitePool,
    table: &'static str,
    columns: &[(&'static str, String)],
    conflict_keys: Option<&[&'static str]>,
) -> AdapterResult<u64> {
    let mut query = QueryBuilder::<Sqlite>::new(format!("INSERT INTO {table} ("));
    for (index, (column, _)) in columns.iter().enumerate() {
        if index > 0 {
            query.push(", ");
        }
        query.push(*column);
    }
    query.push(") VALUES (");
    for (index, (_, value)) in columns.iter().enumerate() {
        if index > 0 {
            query.push(", ");
        }
        query.push_bind(value.clone());
    }
    query.push(") ");
    if let Some(keys) = conflict_keys {
        query.push("ON CONFLICT(");
        for (index, key) in keys.iter().enumerate() {
            if index > 0 {
                query.push(", ");
            }
            query.push(*key);
        }
        query.push(") DO UPDATE SET ");
        for (index, (column, _)) in columns.iter().enumerate() {
            if index > 0 {
                query.push(", ");
            }
            query.push(format!("{column} = excluded.{column}"));
        }
    } else {
        query.push("ON CONFLICT DO NOTHING");
    }
    let result = query.build().execute(pool).await.map_err(db_error)?;
    Ok(result.rows_affected())
}

async fn delete_rows(
    pool: &SqlitePool,
    table: &'static str,
    filters: &[(&'static str, &str)],
) -> AdapterResult<u64> {
    let mut query = QueryBuilder::<Sqlite>::new(format!("DELETE FROM {table}"));
    if !filters.is_empty() {
        query.push(" WHERE ");
        let mut separated = query.separated(" AND ");
        for (column, value) in filters {
            separated.push(*column);
            separated.push_unseparated(" = ");
            separated.push_bind_unseparated(*value);
        }
    }
    let result = query.build().execute(pool).await.map_err(db_error)?;
    Ok(result.rows_affected())
}

type BoxedDbResult = Result<Box<dyn Any + Send>, AdapterError>;
type DbOperation = Pin<Box<dyn Future<Output = BoxedDbResult> + Send>>;

enum DbCommand {
    Run {
        operation: DbOperation,
        response: SyncSender<BoxedDbResult>,
    },
    Stop,
}

fn spawn_runner(
    database_url: String,
) -> AdapterResult<(
    Sender<DbCommand>,
    JoinHandle<()>,
    tokio::sync::oneshot::Receiver<AdapterResult<SqlitePool>>,
)> {
    let (sender, receiver) = mpsc::channel();
    let (ready_sender, ready_receiver) = tokio::sync::oneshot::channel();
    let handle = std::thread::Builder::new()
        .name("pollinations-enter-sqlite".to_owned())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    let _ = ready_sender.send(Err(AdapterError::new(error.to_string())));
                    return;
                }
            };
            runtime.block_on(async move {
                let options = match SqliteConnectOptions::from_str(&database_url) {
                    Ok(options) => options,
                    Err(error) => {
                        let _ = ready_sender.send(Err(db_error(error)));
                        return;
                    }
                };
                let pool = match SqlitePoolOptions::new()
                    .max_connections(1)
                    .connect_with(options.create_if_missing(true))
                    .await
                {
                    Ok(pool) => pool,
                    Err(error) => {
                        let _ = ready_sender.send(Err(db_error(error)));
                        return;
                    }
                };
                if ready_sender.send(Ok(pool.clone())).is_err() {
                    return;
                }
                while let Ok(command) = receiver.recv() {
                    match command {
                        DbCommand::Run {
                            operation,
                            response,
                        } => {
                            let result = operation.await;
                            let _ = response.send(result);
                        }
                        DbCommand::Stop => break,
                    }
                }
                drop(pool);
            });
        })
        .map_err(|error| AdapterError::new(error.to_string()))?;
    Ok((sender, handle, ready_receiver))
}

/// Durable local SQLite implementation of Enter's synchronous persistence
/// contract. SQLx work runs on a dedicated current-thread runtime so callers
/// can remain inside Axum/Tokio without changing the public adapter trait.
pub struct SqlitePersistence {
    pool: SqlitePool,
    commands: Sender<DbCommand>,
    runner: Mutex<Option<JoinHandle<()>>>,
}

impl SqlitePersistence {
    /// Connect to a local SQLite database. This does not run migrations or
    /// contact any remote service; call `migrate` explicitly for a local schema.
    pub async fn connect(database_url: &str) -> AdapterResult<Self> {
        if database_url.contains("://") && !database_url.starts_with("sqlite://") {
            return Err(AdapterError::new(
                "only local SQLite database URLs are supported",
            ));
        }
        if database_url.starts_with("http") || database_url.starts_with("d1:") {
            return Err(AdapterError::new(
                "only local SQLite database URLs are supported",
            ));
        }
        let (commands, runner, ready) = spawn_runner(database_url.to_owned())?;
        let pool = ready
            .await
            .map_err(|_| AdapterError::new("local SQLite runtime failed to initialize"))??;
        Ok(Self {
            pool,
            commands,
            runner: Mutex::new(Some(runner)),
        })
    }

    pub async fn connect_local() -> AdapterResult<Self> {
        let database = Self::connect("sqlite::memory:").await?;
        database.migrate().await?;
        Ok(database)
    }

    /// Apply all pending local schema migrations idempotently.
    pub async fn migrate(&self) -> AdapterResult<()> {
        self.execute(move |pool| async move {
            sqlx::query("PRAGMA foreign_keys = ON")
                .execute(&pool)
                .await
                .map_err(db_error)?;
            sqlx::query(
                "CREATE TABLE IF NOT EXISTS enter_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
            )
            .execute(&pool)
            .await
            .map_err(db_error)?;
            for (index, statement) in LOCAL_SCHEMA_MIGRATIONS.iter().enumerate() {
                let version = index as i64 + 1;
                let applied: Option<i64> = sqlx::query_scalar(
                    "SELECT version FROM enter_schema_migrations WHERE version = ?",
                )
                .bind(version)
                .fetch_optional(&pool)
                .await
                .map_err(db_error)?;
                if applied.is_some() {
                    continue;
                }
                let mut transaction = pool.begin().await.map_err(db_error)?;
                sqlx::query(statement)
                    .execute(&mut *transaction)
                    .await
                    .map_err(db_error)?;
                sqlx::query(
                    "INSERT INTO enter_schema_migrations (version, applied_at) VALUES (?, ?)",
                )
                .bind(version)
                .bind(now_unix())
                .execute(&mut *transaction)
                .await
                .map_err(db_error)?;
                transaction.commit().await.map_err(db_error)?;
            }
            Ok(())
        })
    }

    pub async fn initialize_local_schema(&self) -> AdapterResult<()> {
        self.migrate().await
    }

    pub async fn schema_version(&self) -> AdapterResult<i64> {
        self.execute(move |pool| async move {
            Ok(
                sqlx::query_scalar("SELECT COALESCE(MAX(version), 0) FROM enter_schema_migrations")
                    .fetch_one(&pool)
                    .await
                    .map_err(db_error)?,
            )
        })
    }

    /// Local fixture/write helper for the existing previous-claims projection.
    pub fn save_previous_quest_claim(
        &self,
        user_id: &str,
        quest_id: &str,
        state: &str,
    ) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let quest_id = quest_id.to_owned();
        let state = state.to_owned();
        self.execute(move |pool| async move {
            sqlx::query(
                "INSERT INTO enter_previous_claims (user_id, quest_id, claim_state) VALUES (?, ?, ?) ON CONFLICT(user_id, quest_id) DO UPDATE SET claim_state = excluded.claim_state",
            )
            .bind(user_id)
            .bind(quest_id)
            .bind(state)
            .execute(&pool)
            .await
            .map_err(db_error)?;
            Ok(())
        })
    }

    fn execute<T, F, Fut>(&self, operation: F) -> AdapterResult<T>
    where
        T: Any + Send,
        F: FnOnce(SqlitePool) -> Fut + Send + 'static,
        Fut: Future<Output = AdapterResult<T>> + Send + 'static,
    {
        let (response, receiver) = mpsc::sync_channel(1);
        let pool = self.pool.clone();
        let operation = Box::pin(async move {
            match operation(pool).await {
                Ok(value) => Ok(Box::new(value) as Box<dyn Any + Send>),
                Err(error) => Err(error),
            }
        });
        self.commands
            .send(DbCommand::Run {
                operation,
                response,
            })
            .map_err(|_| AdapterError::new("local SQLite runtime is stopped"))?;
        let result = receiver
            .recv()
            .map_err(|_| AdapterError::new("local SQLite runtime returned no result"))??;
        let value = result
            .downcast::<T>()
            .map_err(|_| AdapterError::new("local SQLite runtime returned an invalid result"))?;
        Ok(*value)
    }
}

impl Drop for SqlitePersistence {
    fn drop(&mut self) {
        let _ = self.commands.send(DbCommand::Stop);
        if let Ok(mut runner) = self.runner.lock() {
            if let Some(handle) = runner.take() {
                let _ = handle.join();
            }
        }
    }
}

fn field_string(field: &Field<String>) -> Option<&str> {
    match field {
        Field::Value(value) => Some(value),
        Field::Null | Field::Undefined => None,
    }
}

fn apply_key_patch(key: &mut ApiKey, patch: UpdateKeyOptions) -> AdapterResult<()> {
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
                crate::shared::domain::ApiKeyType::Publishable => Some(Decimal::ZERO),
                crate::shared::domain::ApiKeyType::Secret => None,
            };
        }
        Field::Value(value) => {
            key.pollen_budget = Some(decimal_from_f64(value).map_err(AdapterError::new)?);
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
            key.expires_at = Some(parse_timestamp(&value).map_err(AdapterError::new)?);
        }
    }
    Ok(())
}

fn apply_agent_patch(
    agent: &mut Agent,
    patch: UpdatePromptAgentPatch,
    github_username: Option<String>,
) {
    if let Field::Value(value) = patch.name {
        let name = value.trim().to_owned();
        agent.model = github_username.map(|username| format!("community/{username}/{name}"));
        agent.name = name;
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
}

fn source_name(source: DeveloperEarningsSource) -> &'static str {
    match source {
        DeveloperEarningsSource::ByopMarkup => "byop_markup",
        DeveloperEarningsSource::CommunityModel => "community_model",
    }
}

impl PersistenceAdapter for SqlitePersistence {
    fn get_account(&self, user_id: &str) -> AdapterResult<Option<Account>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            select_one_json::<Account>(&pool, "enter_accounts", &[("id", user_id.as_str())]).await
        })
    }

    fn save_account(&self, account: Account) -> AdapterResult<Account> {
        let id = account.id.clone();
        let payload = encode(&account)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_accounts",
                &[("id", id), ("payload", payload)],
                Some(&["id"]),
            )
            .await?;
            Ok(account)
        })
    }

    fn list_api_keys(&self, user_id: &str) -> AdapterResult<Vec<ApiKey>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            select_json::<ApiKey>(
                &pool,
                "enter_api_keys",
                &[("user_id", user_id.as_str())],
                "id",
                None,
            )
            .await
        })
    }

    fn get_api_key(&self, user_id: &str, id: &str) -> AdapterResult<Option<ApiKey>> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            select_one_json::<ApiKey>(
                &pool,
                "enter_api_keys",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await
        })
    }

    fn create_api_key(&self, key: ApiKey) -> AdapterResult<ApiKey> {
        let id = key.id.clone();
        let user_id = key.user_id.clone();
        let secret = key.secret.clone().unwrap_or_default();
        let payload = encode(&key)?;
        self.execute(move |pool| async move {
            let affected = write_json(
                &pool,
                "enter_api_keys",
                &[
                    ("id", id),
                    ("user_id", user_id),
                    ("secret", secret),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            if affected == 0 {
                return Err(AdapterError::new("API key id already exists"));
            }
            Ok(key)
        })
    }

    fn update_api_key(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdateKeyOptions,
    ) -> AdapterResult<Option<ApiKey>> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            let Some(mut key) = select_one_json::<ApiKey>(
                &pool,
                "enter_api_keys",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
            else {
                return Ok(None);
            };
            apply_key_patch(&mut key, patch)?;
            let payload = encode(&key)?;
            let key_id = key.id.clone();
            let key_user_id = key.user_id.clone();
            let secret = key.secret.clone().unwrap_or_default();
            write_json(
                &pool,
                "enter_api_keys",
                &[
                    ("id", key_id),
                    ("user_id", key_user_id),
                    ("secret", secret),
                    ("payload", payload),
                ],
                Some(&["id"]),
            )
            .await?;
            Ok(Some(key))
        })
    }

    fn delete_api_key(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            Ok(delete_rows(
                &pool,
                "enter_api_keys",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
                > 0)
        })
    }

    fn rotate_api_key(
        &self,
        user_id: &str,
        id: &str,
        secret: &str,
    ) -> AdapterResult<Option<ApiKey>> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        let secret = secret.to_owned();
        self.execute(move |pool| async move {
            let Some(mut key) = select_one_json::<ApiKey>(
                &pool,
                "enter_api_keys",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
            else {
                return Ok(None);
            };
            key.start = Some(key_start(&secret));
            key.secret = Some(secret.clone());
            let payload = encode(&key)?;
            write_json(
                &pool,
                "enter_api_keys",
                &[
                    ("id", key.id.clone()),
                    ("user_id", key.user_id.clone()),
                    ("secret", secret),
                    ("payload", payload),
                ],
                Some(&["id"]),
            )
            .await?;
            Ok(Some(key))
        })
    }

    fn record_usage(&self, user_id: &str, record: UsageRecord) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let api_key_id = field_string(&record.api_key_id)
            .unwrap_or_default()
            .to_owned();
        let model = record.model.clone();
        let timestamp = record.timestamp.clone();
        let cursor_event_id = record.cursor_event_id.clone();
        let payload = encode(&record)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_usage",
                &[
                    ("user_id", user_id),
                    ("api_key_id", api_key_id),
                    ("model", model),
                    ("timestamp", timestamp),
                    ("cursor_event_id", cursor_event_id),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            Ok(())
        })
    }

    fn usage(&self, request: UsageRequest) -> AdapterResult<Vec<UsageRecord>> {
        self.execute(move |pool| async move {
            let mut records = select_json::<UsageRecord>(
                &pool,
                "enter_usage",
                &[("user_id", request.user_id.as_str())],
                "id",
                None,
            )
            .await?;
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
            records.truncate(request.options.limit.unwrap_or(100) as usize);
            Ok(records)
        })
    }

    fn record_daily_usage(&self, user_id: &str, record: DailyUsageRecord) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let api_key_id = record.api_key_id.clone().unwrap_or_default();
        let date = record.date.clone();
        let model = record.model.clone();
        let payload = encode(&record)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_daily_usage",
                &[
                    ("user_id", user_id),
                    ("api_key_id", api_key_id),
                    ("date", date),
                    ("model", model),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            Ok(())
        })
    }

    fn daily_usage(&self, request: DailyUsageRequest) -> AdapterResult<Vec<DailyUsageRecord>> {
        self.execute(move |pool| async move {
            let ids = request.options.api_key_ids.clone().unwrap_or_default();
            Ok(select_json::<DailyUsageRecord>(
                &pool,
                "enter_daily_usage",
                &[("user_id", request.user_id.as_str())],
                "id",
                None,
            )
            .await?
            .into_iter()
            .filter(|record| {
                ids.is_empty()
                    || record
                        .api_key_id
                        .as_ref()
                        .is_some_and(|id| ids.contains(id))
            })
            .collect())
        })
    }

    fn record_earnings(&self, user_id: &str, record: DeveloperEarningsRow) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let date = record.date.clone();
        let entity_id = record.entity_id.clone();
        let source = source_name(record.source).to_owned();
        let payload = encode(&record)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_earnings",
                &[
                    ("user_id", user_id),
                    ("date", date),
                    ("entity_id", entity_id),
                    ("source", source),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            Ok(())
        })
    }

    fn earnings(&self, request: EarningsRequest) -> AdapterResult<Vec<DeveloperEarningsRow>> {
        self.execute(move |pool| async move {
            select_json::<DeveloperEarningsRow>(
                &pool,
                "enter_earnings",
                &[("user_id", request.user_id.as_str())],
                "id",
                None,
            )
            .await
        })
    }

    fn record_earnings_transaction(
        &self,
        user_id: &str,
        record: EarningsTransaction,
    ) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let timestamp = record.timestamp.clone();
        let cursor_event_id = record.cursor_event_id.clone();
        let cursor_source = record.cursor_source.clone();
        let cursor_entity_id = record.cursor_entity_id.clone();
        let payload = encode(&record)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_earnings_transactions",
                &[
                    ("user_id", user_id),
                    ("timestamp", timestamp),
                    ("cursor_event_id", cursor_event_id),
                    ("cursor_source", cursor_source),
                    ("cursor_entity_id", cursor_entity_id),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            Ok(())
        })
    }

    fn earnings_transactions(
        &self,
        request: EarningsTransactionsRequest,
    ) -> AdapterResult<Vec<EarningsTransaction>> {
        self.execute(move |pool| async move {
            let mut records = select_json::<EarningsTransaction>(
                &pool,
                "enter_earnings_transactions",
                &[("user_id", request.user_id.as_str())],
                "id",
                None,
            )
            .await?;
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
            records.truncate(request.limit as usize);
            Ok(records)
        })
    }

    fn quest_cards(&self, user_id: &str) -> AdapterResult<Vec<AccountQuest>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            select_json::<AccountQuest>(
                &pool,
                "enter_quest_cards",
                &[("user_id", user_id.as_str())],
                "rowid",
                None,
            )
            .await
        })
    }

    fn save_quest_card(&self, user_id: &str, card: AccountQuest) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let id = card.id.clone();
        let payload = encode(&card)?;
        self.execute(move |pool| async move {
            write_json(
                &pool,
                "enter_quest_cards",
                &[("user_id", user_id), ("id", id), ("payload", payload)],
                Some(&["user_id", "id"]),
            )
            .await?;
            Ok(())
        })
    }

    fn quest_rewards(&self, user_id: &str) -> AdapterResult<Vec<RewardRecord>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            let mut rewards = select_json::<RewardRecord>(
                &pool,
                "enter_rewards",
                &[("user_id", user_id.as_str())],
                "rowid",
                None,
            )
            .await?;
            rewards.sort_by(|left, right| {
                right
                    .earned_at
                    .cmp(&left.earned_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
            Ok(rewards)
        })
    }

    fn save_reward(&self, user_id: &str, reward: RewardRecord) -> AdapterResult<()> {
        let user_id = user_id.to_owned();
        let id = reward.id.clone();
        let earned_at = reward.earned_at.to_string();
        let claimed_at = reward
            .claimed_at
            .map(|value| value.to_string())
            .unwrap_or_default();
        let idempotency_key = reward.idempotency_key.clone();
        let payload = encode(&reward)?;
        self.execute(move |pool| async move {
            let owner: Option<String> =
                sqlx::query_scalar("SELECT user_id FROM enter_rewards WHERE id = ?")
                    .bind(&id)
                    .fetch_optional(&pool)
                    .await
                    .map_err(db_error)?;
            if owner
                .as_deref()
                .is_some_and(|owner| owner != user_id.as_str())
            {
                return Err(AdapterError::new(
                    "Reward already exists for another account",
                ));
            }
            write_json(
                &pool,
                "enter_rewards",
                &[
                    ("id", id),
                    ("user_id", user_id),
                    ("earned_at", earned_at),
                    ("claimed_at", claimed_at),
                    ("idempotency_key", idempotency_key),
                    ("payload", payload),
                ],
                Some(&["id"]),
            )
            .await?;
            Ok(())
        })
    }

    fn previous_quest_claims(&self, user_id: &str) -> AdapterResult<BTreeMap<String, String>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            let rows = sqlx::query(
                "SELECT quest_id, claim_state FROM enter_previous_claims WHERE user_id = ?",
            )
            .bind(user_id)
            .fetch_all(&pool)
            .await
            .map_err(db_error)?;
            let mut claims = BTreeMap::new();
            for row in rows {
                claims.insert(
                    row.try_get::<String, _>("quest_id").map_err(db_error)?,
                    row.try_get::<String, _>("claim_state").map_err(db_error)?,
                );
            }
            Ok(claims)
        })
    }

    fn list_apps(&self, github_id: i64) -> AdapterResult<Vec<ListedApp>> {
        let github_id = github_id.to_string();
        self.execute(move |pool| async move {
            select_json::<ListedApp>(
                &pool,
                "enter_apps",
                &[("github_id", github_id.as_str())],
                "id",
                None,
            )
            .await
        })
    }

    fn list_sites(&self, user_id: &str) -> AdapterResult<SitesResponse> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            let mut data = select_json::<Site>(
                &pool,
                "enter_sites",
                &[("user_id", user_id.as_str())],
                "rowid",
                None,
            )
            .await?;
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
        })
    }

    fn list_agents(&self, user_id: &str) -> AdapterResult<Vec<Agent>> {
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            let mut agents = select_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str())],
                "rowid",
                None,
            )
            .await?;
            agents.sort_by(|left, right| {
                right
                    .created_at
                    .cmp(&left.created_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
            Ok(agents)
        })
    }

    fn get_agent(&self, user_id: &str, id: &str) -> AdapterResult<Option<Agent>> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            select_one_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await
        })
    }

    fn update_agent(
        &self,
        user_id: &str,
        id: &str,
        patch: UpdatePromptAgentPatch,
    ) -> AdapterResult<Option<Agent>> {
        patch.validate().map_err(AdapterError::new)?;
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            let Some(mut agent) = select_one_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
            else {
                return Ok(None);
            };
            if agent.r#type != "prompt_agent" {
                return Ok(None);
            }
            if let Field::Value(value) = &patch.name {
                let name = value.trim();
                let agents = select_json::<Agent>(
                    &pool,
                    "enter_agents",
                    &[("user_id", user_id.as_str())],
                    "rowid",
                    None,
                )
                .await?;
                if agents
                    .iter()
                    .any(|existing| existing.id != id && existing.name == name)
                {
                    return Err(AdapterError::new("Agent name already registered"));
                }
            }
            let github_username =
                select_one_json::<Account>(&pool, "enter_accounts", &[("id", user_id.as_str())])
                    .await?
                    .and_then(|account| account.github_username);
            apply_agent_patch(&mut agent, patch, github_username);
            let payload = encode(&agent)?;
            write_json(
                &pool,
                "enter_agents",
                &[
                    ("id", agent.id.clone()),
                    ("user_id", user_id),
                    ("name", agent.name.clone()),
                    ("payload", payload),
                ],
                Some(&["id"]),
            )
            .await?;
            Ok(Some(agent))
        })
    }

    fn create_agent(&self, user_id: &str, input: CreatePromptAgentInput) -> AdapterResult<Agent> {
        input.validate().map_err(AdapterError::new)?;
        let user_id = user_id.to_owned();
        self.execute(move |pool| async move {
            let account =
                select_one_json::<Account>(&pool, "enter_accounts", &[("id", user_id.as_str())])
                    .await?
                    .ok_or_else(|| AdapterError::new("Account not found"))?;
            let name = input.name.trim().to_owned();
            if input.visibility == "public" && !account.community_endpoints_allowed {
                return Err(AdapterError::new("Publisher approval required"));
            }
            let github_username = account
                .github_username
                .ok_or_else(|| AdapterError::new("GitHub username required"))?;
            if select_one_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("name", name.as_str())],
            )
            .await?
            .is_some()
            {
                return Err(AdapterError::new("Agent name already registered"));
            }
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
            let agent = Agent {
                id: Uuid::new_v4().to_string(),
                model: Some(format!("community/{github_username}/{name}")),
                name: name.clone(),
                title: input.title.trim().to_owned(),
                description: (!description.is_empty()).then_some(description),
                visibility: input.visibility,
                r#type: "prompt_agent".to_owned(),
                required_safety_features: input.required_safety_features,
                created_at: timestamp.clone(),
                updated_at: timestamp,
                config,
            };
            let payload = encode(&agent)?;
            let affected = write_json(
                &pool,
                "enter_agents",
                &[
                    ("id", agent.id.clone()),
                    ("user_id", user_id),
                    ("name", agent.name.clone()),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            if affected == 0 {
                return Err(AdapterError::new("Agent name already registered"));
            }
            Ok(agent)
        })
    }

    fn delete_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            let Some(agent) = select_one_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
            else {
                return Ok(false);
            };
            if agent.r#type != "prompt_agent" {
                return Ok(false);
            }
            Ok(delete_rows(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
                > 0)
        })
    }

    fn get_site(&self, user_id: &str, name: &str) -> AdapterResult<Option<Site>> {
        let user_id = user_id.to_owned();
        let name = name.to_owned();
        self.execute(move |pool| async move {
            select_one_json::<Site>(
                &pool,
                "enter_sites",
                &[("user_id", user_id.as_str()), ("name", name.as_str())],
            )
            .await
        })
    }

    fn save_site(&self, user_id: &str, site: Site) -> AdapterResult<Site> {
        let user_id = user_id.to_owned();
        let payload = encode(&site)?;
        self.execute(move |pool| async move {
            let name = site.name.clone();
            let existing = select_one_json::<Site>(
                &pool,
                "enter_sites",
                &[("user_id", user_id.as_str()), ("name", name.as_str())],
            )
            .await?;
            if existing.is_none() {
                let count = select_json::<Site>(
                    &pool,
                    "enter_sites",
                    &[("user_id", user_id.as_str())],
                    "rowid",
                    None,
                )
                .await?
                .len();
                if count >= site_limits().sites as usize {
                    return Err(AdapterError::new("You can have at most 5 sites"));
                }
            }
            write_json(
                &pool,
                "enter_sites",
                &[
                    ("user_id", user_id),
                    ("name", name),
                    ("created_at", site.created_at.clone()),
                    ("payload", payload),
                ],
                Some(&["user_id", "name"]),
            )
            .await?;
            Ok(site)
        })
    }

    fn delete_site(&self, user_id: &str, name: &str) -> AdapterResult<bool> {
        let user_id = user_id.to_owned();
        let name = name.to_owned();
        self.execute(move |pool| async move {
            Ok(delete_rows(
                &pool,
                "enter_sites",
                &[("user_id", user_id.as_str()), ("name", name.as_str())],
            )
            .await?
                > 0)
        })
    }

    fn save_agent(&self, user_id: &str, agent: Agent) -> AdapterResult<Agent> {
        let user_id = user_id.to_owned();
        let payload = encode(&agent)?;
        self.execute(move |pool| async move {
            let owner: Option<String> =
                sqlx::query_scalar("SELECT user_id FROM enter_agents WHERE id = ?")
                    .bind(&agent.id)
                    .fetch_optional(&pool)
                    .await
                    .map_err(db_error)?;
            if owner
                .as_deref()
                .is_some_and(|owner| owner != user_id.as_str())
            {
                return Err(AdapterError::new("Agent id already exists"));
            }
            if owner.is_none() {
                let agents = select_json::<Agent>(
                    &pool,
                    "enter_agents",
                    &[("user_id", user_id.as_str())],
                    "rowid",
                    None,
                )
                .await?;
                if agents.iter().any(|existing| existing.name == agent.name) {
                    return Err(AdapterError::new("Agent name already registered"));
                }
            }
            write_json(
                &pool,
                "enter_agents",
                &[
                    ("id", agent.id.clone()),
                    ("user_id", user_id),
                    ("name", agent.name.clone()),
                    ("payload", payload),
                ],
                Some(&["id"]),
            )
            .await?;
            Ok(agent)
        })
    }

    fn delete_code_agent(&self, user_id: &str, id: &str) -> AdapterResult<bool> {
        let user_id = user_id.to_owned();
        let id = id.to_owned();
        self.execute(move |pool| async move {
            let Some(agent) = select_one_json::<Agent>(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
            else {
                return Ok(false);
            };
            if agent.r#type != "code_agent" {
                return Ok(false);
            }
            Ok(delete_rows(
                &pool,
                "enter_agents",
                &[("user_id", user_id.as_str()), ("id", id.as_str())],
            )
            .await?
                > 0)
        })
    }

    fn create_listed_app(&self, github_id: i64, app: ListedApp) -> AdapterResult<ListedApp> {
        let github_id_text = github_id.to_string();
        let payload = encode(&app)?;
        self.execute(move |pool| async move {
            let existing = select_json::<ListedApp>(
                &pool,
                "enter_apps",
                &[("github_id", github_id_text.as_str())],
                "id",
                None,
            )
            .await?;
            if existing.iter().any(|existing| {
                existing.name.eq_ignore_ascii_case(app.name.trim())
                    && existing.web_url == app.web_url
            }) {
                return Err(AdapterError::new("App is already listed"));
            }
            let affected = write_json(
                &pool,
                "enter_apps",
                &[
                    ("github_id", github_id.to_string()),
                    ("name", app.name.clone()),
                    ("web_url", app.web_url.clone()),
                    ("payload", payload),
                ],
                None,
            )
            .await?;
            if affected == 0 {
                return Err(AdapterError::new("App is already listed"));
            }
            Ok(app)
        })
    }

    fn update_listed_app(
        &self,
        github_id: i64,
        name: &str,
        app: ListedApp,
    ) -> AdapterResult<Option<ListedApp>> {
        let old_name = name.to_owned();
        let github_id_text = github_id.to_string();
        let payload = encode(&app)?;
        self.execute(move |pool| async move {
            let apps = select_json::<ListedApp>(
                &pool,
                "enter_apps",
                &[("github_id", github_id_text.as_str())],
                "id",
                None,
            )
            .await?;
            let Some(existing) = apps
                .into_iter()
                .find(|existing| existing.name.eq_ignore_ascii_case(&old_name))
            else {
                return Ok(None);
            };
            let affected = sqlx::query(
                "UPDATE enter_apps SET name = ?, web_url = ?, payload = ? WHERE github_id = ? AND name = ?",
            )
            .bind(app.name.clone())
            .bind(app.web_url.clone())
            .bind(payload)
            .bind(github_id)
            .bind(existing.name)
            .execute(&pool)
            .await
            .map_err(db_error)?
            .rows_affected();
            if affected == 0 {
                return Ok(None);
            }
            Ok(Some(app))
        })
    }

    fn delete_listed_app(&self, github_id: i64, name: &str) -> AdapterResult<bool> {
        let name = name.to_owned();
        self.execute(move |pool| async move {
            Ok(
                sqlx::query(
                    "DELETE FROM enter_apps WHERE github_id = ? AND lower(name) = lower(?)",
                )
                .bind(github_id)
                .bind(name)
                .execute(&pool)
                .await
                .map_err(db_error)?
                .rows_affected()
                    > 0,
            )
        })
    }
}
