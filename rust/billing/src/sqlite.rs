//! Durable local SQLite adapter for the existing billing contracts.
//!
//! The adapter keeps the domain operations in `InMemoryBilling` and persists
//! the complete billing state through SQLx after each mutation. A single
//! connection and one transaction per write make this suitable for local tests
//! and small durable stores, not a high-concurrency production deployment.
// ponytail: whole-state rewrite is the single-writer local adapter; use row-level
//! SQL transactions if concurrent writers or high throughput are required.

use crate::persistence::{
    AutoTopUpPersistence, BillingPersistence, CheckoutCreditPersistence, InMemoryBilling,
};
use crate::types::*;
use rust_decimal::Decimal;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use std::path::Path;
use std::str::FromStr;
use tokio::runtime::{Builder, Runtime};

/// SQLite DDL used by `SqliteBilling`. Decimal values are stored as text so
/// SQLite never converts ledger amounts through a floating-point column.
pub const SQLITE_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS "user" (
    id TEXT PRIMARY KEY NOT NULL,
    tier_balance TEXT,
    pack_balance TEXT,
    quest_pollen_restricted INTEGER,
    last_pack_pollen TEXT,
    low_balance_notified_at INTEGER,
    github_id INTEGER
);
CREATE TABLE IF NOT EXISTS apikey (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    pollen_balance TEXT,
    quest_pollen_only INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_hold (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    bucket TEXT NOT NULL,
    amount TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    api_key_id TEXT,
    key_amount TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rewards (
    id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    user_id TEXT,
    quest_id TEXT,
    title TEXT NOT NULL,
    url TEXT,
    pollen_amount TEXT NOT NULL,
    balance_bucket TEXT NOT NULL,
    earned_at INTEGER NOT NULL,
    claimed_at INTEGER
);
CREATE TABLE IF NOT EXISTS pack_purchase (
    user_id TEXT NOT NULL,
    pollen_credited TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quest_backup_spend (
    day TEXT PRIMARY KEY NOT NULL,
    amount TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stripe_checkout_credits (
    session_id TEXT PRIMARY KEY NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    user_id TEXT NOT NULL,
    pollen_credited TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stripe_auto_top_up_attempt (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    stripe_invoice_id TEXT,
    amount_usd TEXT NOT NULL,
    status TEXT NOT NULL,
    failure_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS stripe_auto_top_up_attempt_invoice_unique
    ON stripe_auto_top_up_attempt (stripe_invoice_id)
    WHERE stripe_invoice_id IS NOT NULL;
"#;

fn error(error: impl std::fmt::Display) -> BillingError {
    BillingError::Persistence(error.to_string())
}

fn parse_decimal(value: &str) -> Result<Decimal> {
    value.parse::<Decimal>().map_err(|error| {
        BillingError::Persistence(format!("Invalid stored decimal {value:?}: {error}"))
    })
}

fn required_decimal(value: String) -> Result<Decimal> {
    parse_decimal(&value)
}

fn optional_decimal(value: Option<String>) -> Result<Option<Decimal>> {
    value.map(|value| parse_decimal(&value)).transpose()
}

fn bucket_from_str(value: &str) -> Result<BalanceBucket> {
    match value {
        "tier" => Ok(BalanceBucket::Tier),
        "pack" => Ok(BalanceBucket::Pack),
        _ => Err(BillingError::Persistence(format!(
            "Unknown balance bucket {value:?}"
        ))),
    }
}

fn status_from_str(value: &str) -> Result<AutoTopUpAttemptStatus> {
    match value {
        "claimed" => Ok(AutoTopUpAttemptStatus::Claimed),
        "pending" => Ok(AutoTopUpAttemptStatus::Pending),
        "paid" => Ok(AutoTopUpAttemptStatus::Paid),
        "failed" => Ok(AutoTopUpAttemptStatus::Failed),
        _ => Err(BillingError::Persistence(format!(
            "Unknown auto-top-up status {value:?}"
        ))),
    }
}

fn status_as_str(status: AutoTopUpAttemptStatus) -> &'static str {
    match status {
        AutoTopUpAttemptStatus::Claimed => "claimed",
        AutoTopUpAttemptStatus::Pending => "pending",
        AutoTopUpAttemptStatus::Paid => "paid",
        AutoTopUpAttemptStatus::Failed => "failed",
    }
}

type UserRow = (
    String,
    Option<String>,
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<i64>,
    Option<i64>,
);
type ApiKeyRow = (String, String, Option<String>, i64);
type HoldRow = (String, String, String, String, i64, Option<String>, String);
type RewardRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    String,
    String,
    i64,
    Option<i64>,
);
type PackPurchaseRow = (String, String);
type QuestRow = (String, String);
type CheckoutRow = (String, String, String, String, String, i64);
type AttemptRow = (
    String,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    i64,
    i64,
    Option<i64>,
);

fn user_from_row(row: UserRow) -> Result<UserRecord> {
    let (id, tier, pack, restricted, last_pack, low_balance, github_id) = row;
    Ok(UserRecord {
        id,
        tier_balance: optional_decimal(tier)?,
        pack_balance: optional_decimal(pack)?,
        quest_pollen_restricted: restricted.map(|value| value != 0),
        last_pack_pollen: optional_decimal(last_pack)?,
        low_balance_notified_at: low_balance,
        github_id,
    })
}

fn api_key_from_row(row: ApiKeyRow) -> Result<ApiKeyRecord> {
    let (id, user_id, balance, quest_only) = row;
    Ok(ApiKeyRecord {
        id,
        user_id,
        pollen_balance: optional_decimal(balance)?,
        quest_pollen_only: quest_only != 0,
    })
}

fn hold_from_row(row: HoldRow) -> Result<WalletHoldRecord> {
    let (id, user_id, bucket, amount, created_at, api_key_id, key_amount) = row;
    Ok(WalletHoldRecord {
        id,
        user_id,
        bucket: bucket_from_str(&bucket)?,
        amount: required_decimal(amount)?,
        created_at,
        api_key_id,
        key_amount: required_decimal(key_amount)?,
    })
}

fn reward_from_row(row: RewardRow) -> Result<RewardRecord> {
    let (id, idempotency_key, user_id, quest_id, title, url, amount, bucket, earned_at, claimed_at) =
        row;
    Ok(RewardRecord {
        id,
        idempotency_key,
        user_id,
        quest_id,
        title,
        url,
        pollen_amount: required_decimal(amount)?,
        balance_bucket: bucket_from_str(&bucket)?,
        earned_at,
        claimed_at,
    })
}

fn pack_purchase_from_row(row: PackPurchaseRow) -> Result<PackPurchase> {
    let (user_id, amount) = row;
    Ok(PackPurchase {
        user_id,
        pollen_credited: required_decimal(amount)?,
    })
}

fn quest_from_row(row: QuestRow) -> Result<QuestBackupSpendRecord> {
    let (day, amount) = row;
    Ok(QuestBackupSpendRecord {
        day,
        amount: required_decimal(amount)?,
    })
}

fn checkout_from_row(row: CheckoutRow) -> Result<StripeCheckoutCreditRecord> {
    let (session_id, event_id, event_type, user_id, amount, created_at) = row;
    Ok(StripeCheckoutCreditRecord {
        session_id,
        event_id,
        event_type,
        user_id,
        pollen_credited: required_decimal(amount)?,
        created_at,
    })
}

fn attempt_from_row(row: AttemptRow) -> Result<AutoTopUpAttemptRecord> {
    let (
        id,
        user_id,
        invoice_id,
        amount,
        status,
        failure_reason,
        created_at,
        updated_at,
        completed_at,
    ) = row;
    Ok(AutoTopUpAttemptRecord {
        id,
        user_id,
        stripe_invoice_id: invoice_id,
        amount_usd: required_decimal(amount)?,
        status: status_from_str(&status)?,
        failure_reason,
        created_at,
        updated_at,
        completed_at,
    })
}

/// SQLx/SQLite-backed implementation of all billing persistence traits.
///
/// This is a synchronous adapter over SQLx's async API. Call it from synchronous
/// code, not from inside an already-running Tokio runtime.
pub struct SqliteBilling {
    // Keep the pool before the runtime so the pool is dropped first.
    pool: SqlitePool,
    runtime: Runtime,
    state: InMemoryBilling,
    in_transaction: bool,
}

impl SqliteBilling {
    /// Open or create a local SQLite database file.
    pub fn new(path: impl AsRef<Path>) -> Result<Self> {
        if path.as_ref() == Path::new(":memory:") {
            return Self::in_memory();
        }
        let options = SqliteConnectOptions::new()
            .filename(path.as_ref())
            .create_if_missing(true);
        Self::connect(options)
    }

    /// Alias for `new`, useful at call sites that prefer database terminology.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::new(path)
    }

    /// Open a private in-memory SQLite database. The pool is limited to one
    /// connection so the database remains visible for the adapter's lifetime.
    pub fn in_memory() -> Result<Self> {
        let options = SqliteConnectOptions::from_str("sqlite::memory:").map_err(error)?;
        Self::connect(options)
    }

    fn connect(options: SqliteConnectOptions) -> Result<Self> {
        let runtime = Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(error)?;
        let pool = runtime
            .block_on(
                SqlitePoolOptions::new()
                    .max_connections(1)
                    .connect_with(options),
            )
            .map_err(error)?;
        let mut billing = Self {
            pool,
            runtime,
            state: InMemoryBilling::new(),
            in_transaction: false,
        };
        billing.initialize()?;
        Ok(billing)
    }

    fn initialize(&mut self) -> Result<()> {
        let pool = self.pool.clone();
        self.runtime.block_on(async move {
            for statement in SQLITE_SCHEMA_SQL.split(';') {
                let statement = statement.trim();
                if statement.is_empty() {
                    continue;
                }
                sqlx::query(statement).execute(&pool).await.map_err(error)?;
            }
            Ok::<(), BillingError>(())
        })?;
        self.reload()
    }

    /// Reload the durable state from SQLite.
    pub fn refresh(&mut self) -> Result<()> {
        if self.in_transaction {
            return Err(BillingError::Persistence(
                "Cannot refresh SQLite state during a transaction".to_owned(),
            ));
        }
        self.reload()
    }

    fn reload(&mut self) -> Result<()> {
        let pool = self.pool.clone();
        let (user_rows, api_key_rows, hold_rows, reward_rows, purchase_rows, quest_rows, attempt_rows, checkout_rows) = self.runtime.block_on(async move {
            let user_rows = sqlx::query_as::<_, UserRow>(
                "SELECT id, tier_balance, pack_balance, quest_pollen_restricted, last_pack_pollen, low_balance_notified_at, github_id FROM \"user\"",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let api_key_rows = sqlx::query_as::<_, ApiKeyRow>(
                "SELECT id, user_id, pollen_balance, quest_pollen_only FROM apikey",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let hold_rows = sqlx::query_as::<_, HoldRow>(
                "SELECT id, user_id, bucket, amount, created_at, api_key_id, key_amount FROM wallet_hold",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let reward_rows = sqlx::query_as::<_, RewardRow>(
                "SELECT id, idempotency_key, user_id, quest_id, title, url, pollen_amount, balance_bucket, earned_at, claimed_at FROM rewards",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let purchase_rows = sqlx::query_as::<_, PackPurchaseRow>(
                "SELECT user_id, pollen_credited FROM pack_purchase",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let quest_rows = sqlx::query_as::<_, QuestRow>(
                "SELECT day, amount FROM quest_backup_spend",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let attempt_rows = sqlx::query_as::<_, AttemptRow>(
                "SELECT id, user_id, stripe_invoice_id, amount_usd, status, failure_reason, created_at, updated_at, completed_at FROM stripe_auto_top_up_attempt",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            let checkout_rows = sqlx::query_as::<_, CheckoutRow>(
                "SELECT session_id, event_id, event_type, user_id, pollen_credited, created_at FROM stripe_checkout_credits",
            )
            .fetch_all(&pool)
            .await
            .map_err(error)?;
            Ok::<_, BillingError>((
                user_rows,
                api_key_rows,
                hold_rows,
                reward_rows,
                purchase_rows,
                quest_rows,
                attempt_rows,
                checkout_rows,
            ))
        })?;

        let mut state = InMemoryBilling::new();
        for row in user_rows {
            let record = user_from_row(row)?;
            state.users.insert(record.id.clone(), record);
        }
        for row in api_key_rows {
            let record = api_key_from_row(row)?;
            state.api_keys.insert(record.id.clone(), record);
        }
        for row in hold_rows {
            let record = hold_from_row(row)?;
            state.holds.insert(record.id.clone(), record);
        }
        for row in reward_rows {
            let record = reward_from_row(row)?;
            state.rewards.insert(record.id.clone(), record);
        }
        for row in purchase_rows {
            state.pack_purchases.push(pack_purchase_from_row(row)?);
        }
        for row in quest_rows {
            let record = quest_from_row(row)?;
            state.quest_backup_spend.insert(record.day.clone(), record);
        }
        for row in attempt_rows {
            let record = attempt_from_row(row)?;
            state.auto_top_up_attempts.insert(record.id.clone(), record);
        }
        for row in checkout_rows {
            let record = checkout_from_row(row)?;
            state
                .checkout_credits
                .insert(record.session_id.clone(), record);
        }
        self.state = state;
        Ok(())
    }

    fn persist(&mut self) -> Result<()> {
        let pool = self.pool.clone();
        let state = self.state.clone();
        self.runtime.block_on(async move {
            let mut tx = pool.begin().await.map_err(error)?;
            macro_rules! execute {
                ($sql:expr) => {
                    sqlx::query($sql)
                        .execute(&mut *tx)
                        .await
                        .map_err(error)?;
                };
            }
            execute!("DELETE FROM stripe_auto_top_up_attempt");
            execute!("DELETE FROM stripe_checkout_credits");
            execute!("DELETE FROM quest_backup_spend");
            execute!("DELETE FROM pack_purchase");
            execute!("DELETE FROM rewards");
            execute!("DELETE FROM wallet_hold");
            execute!("DELETE FROM apikey");
            execute!("DELETE FROM \"user\"");

            for user in state.users.values() {
                sqlx::query(
                    "INSERT INTO \"user\" (id, tier_balance, pack_balance, quest_pollen_restricted, last_pack_pollen, low_balance_notified_at, github_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(user.id.clone())
                .bind(user.tier_balance.map(|value| value.to_string()))
                .bind(user.pack_balance.map(|value| value.to_string()))
                .bind(user.quest_pollen_restricted.map(|value| if value { 1_i64 } else { 0 }))
                .bind(user.last_pack_pollen.map(|value| value.to_string()))
                .bind(user.low_balance_notified_at)
                .bind(user.github_id)
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            for key in state.api_keys.values() {
                sqlx::query(
                    "INSERT INTO apikey (id, user_id, pollen_balance, quest_pollen_only) VALUES (?, ?, ?, ?)",
                )
                .bind(key.id.clone())
                .bind(key.user_id.clone())
                .bind(key.pollen_balance.map(|value| value.to_string()))
                .bind(if key.quest_pollen_only { 1_i64 } else { 0 })
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            for hold in state.holds.values() {
                sqlx::query(
                    "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at, api_key_id, key_amount) VALUES (?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(hold.id.clone())
                .bind(hold.user_id.clone())
                .bind(hold.bucket.as_str())
                .bind(hold.amount.to_string())
                .bind(hold.created_at)
                .bind(hold.api_key_id.clone())
                .bind(hold.key_amount.to_string())
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            for reward in state.rewards.values() {
                sqlx::query(
                    "INSERT INTO rewards (id, idempotency_key, user_id, quest_id, title, url, pollen_amount, balance_bucket, earned_at, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(reward.id.clone())
                .bind(reward.idempotency_key.clone())
                .bind(reward.user_id.clone())
                .bind(reward.quest_id.clone())
                .bind(reward.title.clone())
                .bind(reward.url.clone())
                .bind(reward.pollen_amount.to_string())
                .bind(reward.balance_bucket.as_str())
                .bind(reward.earned_at)
                .bind(reward.claimed_at)
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            for purchase in &state.pack_purchases {
                sqlx::query("INSERT INTO pack_purchase (user_id, pollen_credited) VALUES (?, ?)")
                    .bind(purchase.user_id.clone())
                    .bind(purchase.pollen_credited.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(error)?;
            }
            for spend in state.quest_backup_spend.values() {
                sqlx::query("INSERT INTO quest_backup_spend (day, amount) VALUES (?, ?)")
                    .bind(spend.day.clone())
                    .bind(spend.amount.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(error)?;
            }
            for attempt in state.auto_top_up_attempts.values() {
                sqlx::query(
                    "INSERT INTO stripe_auto_top_up_attempt (id, user_id, stripe_invoice_id, amount_usd, status, failure_reason, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(attempt.id.clone())
                .bind(attempt.user_id.clone())
                .bind(attempt.stripe_invoice_id.clone())
                .bind(attempt.amount_usd.to_string())
                .bind(status_as_str(attempt.status))
                .bind(attempt.failure_reason.clone())
                .bind(attempt.created_at)
                .bind(attempt.updated_at)
                .bind(attempt.completed_at)
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            for credit in state.checkout_credits.values() {
                sqlx::query(
                    "INSERT INTO stripe_checkout_credits (session_id, event_id, event_type, user_id, pollen_credited, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                )
                .bind(credit.session_id.clone())
                .bind(credit.event_id.clone())
                .bind(credit.event_type.clone())
                .bind(credit.user_id.clone())
                .bind(credit.pollen_credited.to_string())
                .bind(credit.created_at)
                .execute(&mut *tx)
                .await
                .map_err(error)?;
            }
            tx.commit().await.map_err(error)?;
            Ok::<(), BillingError>(())
        })
    }

    fn read_state<T>(&mut self, f: impl FnOnce(&mut InMemoryBilling) -> Result<T>) -> Result<T> {
        if self.in_transaction {
            return f(&mut self.state);
        }
        self.reload()?;
        f(&mut self.state)
    }

    fn write_state<T>(&mut self, f: impl FnOnce(&mut InMemoryBilling) -> Result<T>) -> Result<T> {
        if self.in_transaction {
            let snapshot = self.state.clone();
            return match f(&mut self.state) {
                Ok(value) => Ok(value),
                Err(error) => {
                    self.state = snapshot;
                    Err(error)
                }
            };
        }
        self.reload()?;
        let snapshot = self.state.clone();
        match f(&mut self.state) {
            Ok(value) => {
                if let Err(error) = self.persist() {
                    self.state = snapshot;
                    let _ = self.reload();
                    return Err(error);
                }
                Ok(value)
            }
            Err(error) => {
                self.state = snapshot;
                Err(error)
            }
        }
    }

    pub fn insert_user(&mut self, user: UserRecord) -> Result<()> {
        self.write_state(|db| {
            db.insert_user(user);
            Ok(())
        })
    }

    pub fn insert_api_key(&mut self, api_key: ApiKeyRecord) -> Result<()> {
        self.write_state(|db| {
            db.insert_api_key(api_key);
            Ok(())
        })
    }

    pub fn insert_hold(&mut self, hold: WalletHoldRecord) -> Result<()> {
        self.write_state(|db| {
            db.insert_hold(hold);
            Ok(())
        })
    }

    pub fn insert_pack_purchase(&mut self, purchase: PackPurchase) -> Result<()> {
        self.write_state(|db| {
            db.insert_pack_purchase(purchase);
            Ok(())
        })
    }

    pub fn insert_reward(&mut self, reward: RewardRecord) -> Result<()> {
        self.write_state(|db| {
            db.insert_reward(reward);
            Ok(())
        })
    }

    pub fn insert_auto_top_up_attempt(&mut self, attempt: AutoTopUpAttemptRecord) -> Result<()> {
        self.write_state(|db| {
            db.insert_auto_top_up_attempt(attempt);
            Ok(())
        })
    }

    pub fn user(&self, user_id: &str) -> Option<&UserRecord> {
        self.state.user(user_id)
    }

    pub fn api_key(&self, api_key_id: &str) -> Option<&ApiKeyRecord> {
        self.state.api_key(api_key_id)
    }

    pub fn hold(&self, hold_id: &str) -> Option<&WalletHoldRecord> {
        self.state.hold(hold_id)
    }

    pub fn reward(&self, reward_id: &str) -> Option<&RewardRecord> {
        self.state.reward(reward_id)
    }

    pub fn rewards(&self) -> impl Iterator<Item = &RewardRecord> {
        self.state.rewards()
    }

    pub fn auto_top_up_attempt(&self, attempt_id: &str) -> Option<&AutoTopUpAttemptRecord> {
        self.state.auto_top_up_attempt(attempt_id)
    }

    pub fn auto_top_up_attempt_by_invoice(
        &self,
        invoice_id: &str,
    ) -> Option<&AutoTopUpAttemptRecord> {
        self.state.auto_top_up_attempt_by_invoice(invoice_id)
    }

    pub fn auto_top_up_attempts(&self) -> impl Iterator<Item = &AutoTopUpAttemptRecord> {
        self.state.auto_top_up_attempts()
    }

    pub fn checkout_credit(&self, session_id: &str) -> Option<&StripeCheckoutCreditRecord> {
        self.state.checkout_credit(session_id)
    }

    pub fn quest_backup_spend(&self, day: &str) -> Option<&QuestBackupSpendRecord> {
        self.state.quest_backup_spend(day)
    }
}

impl BillingPersistence for SqliteBilling {
    fn transaction<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T>
    where
        Self: Sized,
    {
        if self.in_transaction {
            let snapshot = self.state.clone();
            return match f(self) {
                Ok(value) => Ok(value),
                Err(error) => {
                    self.state = snapshot;
                    Err(error)
                }
            };
        }
        self.reload()?;
        let snapshot = self.state.clone();
        self.in_transaction = true;
        let result = f(self);
        self.in_transaction = false;
        match result {
            Ok(value) => {
                if let Err(error) = self.persist() {
                    self.state = snapshot;
                    let _ = self.reload();
                    Err(error)
                } else {
                    Ok(value)
                }
            }
            Err(error) => {
                self.state = snapshot;
                Err(error)
            }
        }
    }

    fn get_user_balance(&mut self, user_id: &str) -> Result<UserBalance> {
        self.read_state(|db| db.get_user_balance(user_id))
    }

    fn deduct_user_balance(
        &mut self,
        user_id: &str,
        amount: Decimal,
        options: DeductionOptions,
    ) -> Result<DeductionResult> {
        self.write_state(|db| db.deduct_user_balance(user_id, amount, options))
    }

    fn credit_user_balance(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        amount: Decimal,
    ) -> Result<CreditResult> {
        self.write_state(|db| db.credit_user_balance(user_id, bucket, amount))
    }

    fn credit_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<AutoTopUpCreditOutcome> {
        self.write_state(|db| db.credit_auto_top_up_invoice(invoice_id, now_ms))
    }

    fn reserve_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
        now: UnixTimestamp,
    ) -> Result<ApiKeyReserveResult> {
        self.write_state(|db| db.reserve_api_key_balance(api_key_id, amount, now))
    }

    fn adjust_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
    ) -> Result<ApiKeyAdjustResult> {
        self.write_state(|db| db.adjust_api_key_balance(api_key_id, amount))
    }

    fn reserve_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool> {
        self.write_state(|db| db.reserve_wallet_hold(hold, now))
    }

    fn move_wallet_hold_to_paid(
        &mut self,
        user_id: &str,
        hold_id: &str,
        minimum: Option<Decimal>,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>> {
        self.write_state(|db| db.move_wallet_hold_to_paid(user_id, hold_id, minimum, now))
    }

    fn raise_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool> {
        self.write_state(|db| db.raise_wallet_hold(hold, now))
    }

    fn reserve_key_hold(
        &mut self,
        hold_id: &str,
        api_key_id: &str,
        amount: Decimal,
        at_least: Decimal,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>> {
        self.write_state(|db| db.reserve_key_hold(hold_id, api_key_id, amount, at_least, now))
    }

    fn key_budget_left(
        &mut self,
        api_key_id: &str,
        now: UnixTimestamp,
    ) -> Result<Option<KeyBudgetLeft>> {
        self.read_state(|db| db.key_budget_left(api_key_id, now))
    }

    fn release_wallet_hold(&mut self, user_id: &str, hold_id: &str) -> Result<()> {
        self.write_state(|db| db.release_wallet_hold(user_id, hold_id))
    }

    fn settle_wallet_hold(
        &mut self,
        user_id: &str,
        hold_id: &str,
        actual: Decimal,
    ) -> Result<Option<WalletSettlement>> {
        self.write_state(|db| db.settle_wallet_hold(user_id, hold_id, actual))
    }

    fn at_request_limit(&mut self, user_id: &str, now: UnixTimestamp) -> Result<bool> {
        self.read_state(|db| db.at_request_limit(user_id, now))
    }

    fn has_bought_pack(&mut self, user_id: &str) -> Result<bool> {
        self.read_state(|db| db.has_bought_pack(user_id))
    }

    fn refill_internal_automation_bucket(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        target: Decimal,
        now: UnixTimestamp,
        grant_id: &str,
    ) -> Result<bool> {
        self.write_state(|db| {
            db.refill_internal_automation_bucket(user_id, bucket, target, now, grant_id)
        })
    }

    fn record_rewards(
        &mut self,
        inputs: Vec<RecordRewardInput>,
        earned_at: UnixTimestamp,
    ) -> Result<RecordRewardsResult> {
        self.write_state(|db| db.record_rewards(inputs, earned_at))
    }

    fn claim_reward(
        &mut self,
        reward_id: &str,
        user_id: &str,
        claimed_at: UnixTimestamp,
    ) -> Result<ClaimRewardResult> {
        self.write_state(|db| db.claim_reward(reward_id, user_id, claimed_at))
    }

    fn reserve_quest_backup_spend(&mut self, amount: Decimal, day: &str) -> Result<Option<String>> {
        self.write_state(|db| db.reserve_quest_backup_spend(amount, day))
    }

    fn record_quest_backup_spend(
        &mut self,
        amount: Decimal,
        day: Option<&str>,
        today: &str,
    ) -> Result<()> {
        self.write_state(|db| db.record_quest_backup_spend(amount, day, today))
    }
}

impl AutoTopUpPersistence for SqliteBilling {
    fn claim_auto_top_up_attempt(&mut self, attempt: &AutoTopUpAttemptRecord) -> Result<bool> {
        self.write_state(|db| db.claim_auto_top_up_attempt(attempt))
    }

    fn attach_auto_top_up_invoice(
        &mut self,
        attempt_id: &str,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool> {
        self.write_state(|db| db.attach_auto_top_up_invoice(attempt_id, invoice_id, now_ms))
    }

    fn fail_auto_top_up_attempt(
        &mut self,
        attempt_id: &str,
        reason: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool> {
        self.write_state(|db| db.fail_auto_top_up_attempt(attempt_id, reason, now_ms))
    }

    fn get_auto_top_up_attempt_by_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<AutoTopUpAttemptRecord>> {
        self.read_state(|db| db.get_auto_top_up_attempt_by_invoice(invoice_id))
    }
}

impl CheckoutCreditPersistence for SqliteBilling {
    fn credit_stripe_checkout_session(
        &mut self,
        credit: &VerifiedCheckoutSession,
        now: UnixTimestamp,
    ) -> Result<CheckoutCreditOutcome> {
        self.write_state(|db| db.credit_stripe_checkout_session(credit, now))
    }
}
