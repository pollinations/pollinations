use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Unix seconds, matching the Enter Drizzle timestamp columns.
pub type UnixTimestamp = i64;

/// Unix milliseconds for the auto-top-up attempt and notice timestamps.
pub type UnixTimestampMs = i64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BalanceBucket {
    Tier,
    Pack,
}

impl BalanceBucket {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tier => "tier",
            Self::Pack => "pack",
        }
    }

    pub const fn column(self) -> &'static str {
        match self {
            Self::Tier => "tier_balance",
            Self::Pack => "pack_balance",
        }
    }
}

impl fmt::Display for BalanceBucket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A three-state input field: omitted is different from SQL NULL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field<T> {
    Omitted,
    Null,
    Value(T),
}

impl<T> Default for Field<T> {
    fn default() -> Self {
        Self::Omitted
    }
}

impl<T> Field<T> {
    pub fn is_omitted(&self) -> bool {
        matches!(self, Self::Omitted)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BillingError {
    InvalidAmount(String),
    InvalidRewardAmount(String),
    MissingRewardIdentity(String),
    Persistence(String),
}

impl fmt::Display for BillingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidAmount(message)
            | Self::InvalidRewardAmount(message)
            | Self::MissingRewardIdentity(message)
            | Self::Persistence(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for BillingError {}

pub type Result<T> = std::result::Result<T, BillingError>;

/// Normalized wallet balances. `None` on the restriction flag means that the
/// database read omitted it (NULL or false), while `Some(true)` means frozen.
#[derive(Debug, Clone, PartialEq)]
pub struct UserBalance {
    pub tier_balance: Decimal,
    pub pack_balance: Decimal,
    pub quest_pollen_restricted: Option<bool>,
}

impl UserBalance {
    pub fn new(tier_balance: Decimal, pack_balance: Decimal) -> Self {
        Self {
            tier_balance,
            pack_balance,
            quest_pollen_restricted: None,
        }
    }

    pub fn is_quest_restricted(&self) -> bool {
        self.quest_pollen_restricted == Some(true)
    }

    pub fn balance(&self, bucket: BalanceBucket) -> Decimal {
        match bucket {
            BalanceBucket::Tier => self.tier_balance,
            BalanceBucket::Pack => self.pack_balance,
        }
    }
}

impl Default for UserBalance {
    fn default() -> Self {
        Self::new(Decimal::ZERO, Decimal::ZERO)
    }
}

/// Billing projection of the Enter `user` row. NULL balances remain NULL here;
/// normalization to zero happens only at the wallet-read boundary.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserRecord {
    pub id: String,
    pub tier_balance: Option<Decimal>,
    pub pack_balance: Option<Decimal>,
    /// NULL: not reviewed; false: explicitly cleared; true: Quest spending frozen.
    pub quest_pollen_restricted: Option<bool>,
    pub last_pack_pollen: Option<Decimal>,
    pub low_balance_notified_at: Option<UnixTimestampMs>,
    pub github_id: Option<i64>,
}

impl UserRecord {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            tier_balance: None,
            pack_balance: None,
            quest_pollen_restricted: None,
            last_pack_pollen: None,
            low_balance_notified_at: None,
            github_id: None,
        }
    }

    pub fn balance(&self, bucket: BalanceBucket) -> Option<Decimal> {
        match bucket {
            BalanceBucket::Tier => self.tier_balance,
            BalanceBucket::Pack => self.pack_balance,
        }
    }

    pub fn set_balance(&mut self, bucket: BalanceBucket, value: Option<Decimal>) {
        match bucket {
            BalanceBucket::Tier => self.tier_balance = value,
            BalanceBucket::Pack => self.pack_balance = value,
        }
    }
}

/// Authenticated-user input retains omitted versus NULL for all three fields.
#[derive(Debug, Clone, PartialEq)]
pub struct AuthenticatedUserBalance {
    pub id: String,
    pub tier_balance: Field<Decimal>,
    pub pack_balance: Field<Decimal>,
    pub quest_pollen_restricted: Field<bool>,
}

impl AuthenticatedUserBalance {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            tier_balance: Field::Omitted,
            pack_balance: Field::Omitted,
            quest_pollen_restricted: Field::Omitted,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiKeyRecord {
    pub id: String,
    pub user_id: String,
    /// NULL means that this key has no finite budget.
    pub pollen_balance: Option<Decimal>,
    pub quest_pollen_only: bool,
}

impl ApiKeyRecord {
    pub fn new(id: impl Into<String>, user_id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            user_id: user_id.into(),
            pollen_balance: None,
            quest_pollen_only: false,
        }
    }
}

/// The markup fields resolved by an adapter from the BYOP publishable key and
/// its metadata. `earnings_enabled` is the parsed `earningsEnabled` metadata flag.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ByopClientMarkupFields {
    pub user_id: Option<String>,
    pub prefix: Option<String>,
    pub enabled: Option<bool>,
    pub expires_at: Option<UnixTimestamp>,
    pub earnings_enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WalletHoldInput {
    pub id: String,
    pub user_id: String,
    pub bucket: BalanceBucket,
    pub amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WalletHoldRecord {
    pub id: String,
    pub user_id: String,
    pub bucket: BalanceBucket,
    pub amount: Decimal,
    pub created_at: UnixTimestamp,
    pub api_key_id: Option<String>,
    pub key_amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PackPurchase {
    pub user_id: String,
    pub pollen_credited: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RewardIdentity {
    pub github_id: Option<i64>,
    pub google_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RecordRewardInput {
    pub idempotency_key: String,
    pub user_id: String,
    pub amount: Decimal,
    pub bucket: BalanceBucket,
    pub quest_id: Option<String>,
    pub title: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RewardRecord {
    pub id: String,
    pub idempotency_key: String,
    /// The current schema permits NULL when an account is deleted.
    pub user_id: Option<String>,
    pub quest_id: Option<String>,
    pub title: String,
    pub url: Option<String>,
    pub pollen_amount: Decimal,
    pub balance_bucket: BalanceBucket,
    pub earned_at: UnixTimestamp,
    pub claimed_at: Option<UnixTimestamp>,
}

impl RewardRecord {
    pub fn snapshot(&self) -> RewardSnapshot {
        RewardSnapshot {
            id: self.id.clone(),
            quest_id: self.quest_id.clone(),
            title: self.title.clone(),
            pollen_amount: self.pollen_amount,
            balance_bucket: self.balance_bucket,
            earned_at: self.earned_at,
            claimed_at: self.claimed_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RewardSnapshot {
    pub id: String,
    pub quest_id: Option<String>,
    pub title: String,
    pub pollen_amount: Decimal,
    pub balance_bucket: BalanceBucket,
    pub earned_at: UnixTimestamp,
    pub claimed_at: Option<UnixTimestamp>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuestBackupSpendRecord {
    pub day: String,
    pub amount: Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoTopUpAttemptStatus {
    Claimed,
    Pending,
    Paid,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutoTopUpAttemptRecord {
    pub id: String,
    pub user_id: String,
    pub stripe_invoice_id: Option<String>,
    pub amount_usd: Decimal,
    pub status: AutoTopUpAttemptStatus,
    pub failure_reason: Option<String>,
    pub created_at: UnixTimestampMs,
    pub updated_at: UnixTimestampMs,
    pub completed_at: Option<UnixTimestampMs>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AutoTopUpCreditOutcome {
    Credited { pollen_credited: Decimal },
    AlreadyCredited,
    UnknownAttempt,
    NotCreditable,
}

/// Runtime-independent Stripe adapter input for auto-top-up invoice creation.
#[derive(Debug, Clone, PartialEq)]
pub struct CreateAutoTopUpInvoice {
    pub attempt_id: String,
    pub user_id: String,
    pub amount_usd: Decimal,
    /// Pack price plus the service fee, in integer cents.
    pub total_cents: i64,
}

/// An invoice verification result from a Stripe adapter. The runtime requires
/// `paid` and compares every field with the persisted attempt before crediting it.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedAutoTopUpInvoice {
    pub invoice_id: String,
    pub attempt_id: String,
    pub user_id: String,
    pub amount_usd: Decimal,
    pub total_cents: i64,
    pub paid: bool,
}

/// A checkout session verified by a Stripe adapter.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedCheckoutSession {
    pub session_id: String,
    pub event_id: String,
    pub event_type: String,
    pub user_id: String,
    pub pollen_credited: Decimal,
    pub paid: bool,
}

pub const CHECKOUT_SESSION_COMPLETED_EVENT: &str = "checkout.session.completed";

#[derive(Debug, Clone, PartialEq)]
pub struct StripeCheckoutCreditRecord {
    pub session_id: String,
    pub event_id: String,
    pub event_type: String,
    pub user_id: String,
    pub pollen_credited: Decimal,
    pub created_at: UnixTimestamp,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CheckoutCreditOutcome {
    Credited { pollen_credited: Decimal },
    AlreadyCredited,
    NotCreditable,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeductionOptions {
    pub paid_only: bool,
    pub quest_only: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeductionResult {
    pub ok: bool,
    pub bucket: Option<BalanceBucket>,
    pub pack_balance: Option<Decimal>,
    pub last_pack_pollen: Option<Decimal>,
    pub post_deduction_balance: Option<Decimal>,
}

impl DeductionResult {
    pub fn noop() -> Self {
        Self {
            ok: true,
            bucket: None,
            pack_balance: None,
            last_pack_pollen: None,
            post_deduction_balance: None,
        }
    }

    pub fn not_found() -> Self {
        Self {
            ok: false,
            ..Self::noop()
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CreditResult {
    pub ok: bool,
    pub new_balance: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiKeyReserveResult {
    pub ok: bool,
    pub reserved: Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApiKeyAdjustResult {
    pub ok: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct KeyBudgetLeft {
    pub budget: Decimal,
    pub left: Decimal,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WalletSettlement {
    pub bucket: BalanceBucket,
    pub held: Decimal,
    pub tier_balance: Option<Decimal>,
    pub pack_balance: Option<Decimal>,
    pub last_pack_pollen: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RecordRewardsResult {
    pub recorded: usize,
    pub reward_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaimRewardResult {
    pub claimed: bool,
    pub reward: Option<RewardSnapshot>,
    pub new_balance: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MarkupResolution {
    pub dev_user_id: String,
    pub dev_credit: Decimal,
    pub markup_rate: Decimal,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommunityModelRewardInput {
    pub user_id: String,
    pub reward_rate: Decimal,
    pub base_price: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommunityModelRewardResolution {
    pub user_id: String,
    pub reward_rate: Decimal,
    pub credit: Decimal,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModelBillingFlags {
    pub fallback_only: bool,
    pub paid_only: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ChargeCheckOptions {
    pub paid_only: bool,
    pub reserves_funds: bool,
}

/// Runtime-independent input for the Enter balance-deduction workflow. BYOP
/// client data and the API-key balance are supplied after the adapter resolves
/// them, keeping this module free of route and database concerns.
#[derive(Debug, Clone, PartialEq)]
pub struct BalanceDeductionInput {
    pub is_billed_usage: bool,
    pub total_price: Option<Decimal>,
    pub user_id: Option<String>,
    pub api_key_id: Option<String>,
    pub api_key_pollen_balance: Option<Decimal>,
    pub byop_client_key_id: Option<String>,
    pub byop_client: Option<ByopClientMarkupFields>,
    pub model_paid_only: bool,
    pub quest_pollen_only: bool,
    pub community_model_reward: Option<CommunityModelRewardInput>,
    pub wallet_hold_id: Option<String>,
    pub now: UnixTimestamp,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BalanceDeductionResult {
    pub markup: Option<MarkupResolution>,
    pub community_model_reward: Option<CommunityModelRewardResolution>,
    pub payer_bucket: Option<BalanceBucket>,
    pub post_deduction_pack_balance: Option<Decimal>,
    pub last_pack_pollen: Option<Decimal>,
    pub billed_price: Decimal,
}

impl BalanceDeductionResult {
    pub fn empty() -> Self {
        Self {
            markup: None,
            community_model_reward: None,
            payer_bucket: None,
            post_deduction_pack_balance: None,
            last_pack_pollen: None,
            billed_price: Decimal::ZERO,
        }
    }
}
