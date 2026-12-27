use crate::types::{BalanceBucket, BalanceCheckResult, ModelDefinition, UserBalance};
use rust_decimal::Decimal;
use std::collections::BTreeMap;

const fn decimal(value: u32, scale: u32) -> Decimal {
    Decimal::from_parts(value, 0, 0, false, scale)
}

pub const POLLEN_BILLING_PRECISION: u32 = 8;
pub const MARKUP_PCT: Decimal = decimal(25, 2);
pub const MAX_REWARD_AMOUNT: Decimal = decimal(10_000, 0);
pub const UNSIZED_HOLD: Decimal = decimal(25, 2);
pub const QUEST_BACKUP_DAILY_CAP: Decimal = decimal(25, 0);
pub const HOLD_TTL_SECONDS: u64 = 1_200;
pub const UNPAID_REQUESTS_AT_ONCE: u32 = 5;
pub const FREE_MODEL_RPM: u32 = 20;
pub const FREE_MODEL_DAILY_LIMIT: u32 = 2_000;

// Date.parse("2027-01-01T00:00:00Z") and Date.parse("2027-01-06T08:00:00Z").
pub const JEV_116_PROMOTION_END_MS: i64 = 1_798_761_600_000;
pub const FLUX31_VIDEO_PROMO_END_MS: i64 = 1_799_222_400_000;
pub const FLUX31_IMAGE_PROMO_END_MS: i64 = JEV_116_PROMOTION_END_MS;

fn max_zero(value: Decimal) -> Decimal {
    if value < Decimal::ZERO {
        Decimal::ZERO
    } else {
        value
    }
}

/// Round to the smallest billable increment using JavaScript Math.round's
/// tie direction (toward positive infinity), then collapse negative zero.
pub fn round_pollen_ledger_amount(amount: Decimal) -> Decimal {
    let factor = Decimal::from(100_000_000i64);
    let half = Decimal::new(5, 1);
    let rounded = ((amount * factor) + half).floor() / factor;
    if rounded.is_zero() {
        Decimal::ZERO
    } else {
        rounded
    }
}

/// Convert dollars per million units to dollars per unit.
pub fn per_million(dollars_per_million: Decimal) -> Decimal {
    dollars_per_million / Decimal::from(1_000_000i64)
}

pub fn jev116_input_token_cost_at(now_ms: i64) -> Decimal {
    per_million(if now_ms < JEV_116_PROMOTION_END_MS {
        Decimal::new(21, 3)
    } else {
        Decimal::new(42, 3)
    })
}

pub fn flux31_video_cost_at(list_price: Decimal, now_ms: i64) -> Decimal {
    list_price
        * if now_ms < FLUX31_VIDEO_PROMO_END_MS {
            Decimal::new(75, 2)
        } else {
            Decimal::ONE
        }
}

pub fn flux31_image_cost_at(list_price: Decimal, now_ms: i64) -> Decimal {
    list_price
        * if now_ms < FLUX31_IMAGE_PROMO_END_MS {
            Decimal::new(75, 2)
        } else {
            Decimal::ONE
        }
}

pub fn compute_dev_credit(baseline_price: Decimal) -> Decimal {
    if baseline_price <= Decimal::ZERO || MARKUP_PCT <= Decimal::ZERO {
        Decimal::ZERO
    } else {
        baseline_price * MARKUP_PCT
    }
}

pub fn with_byop_markup(baseline_price: Decimal, applies: bool) -> Decimal {
    let baseline = max_zero(baseline_price);
    if !applies {
        baseline
    } else {
        round_pollen_ledger_amount(baseline + compute_dev_credit(baseline))
    }
}

pub fn get_available_balance(balances: &UserBalance, is_paid_only: bool) -> Decimal {
    if is_paid_only || balances.quest_restricted() {
        max_zero(balances.pack_balance)
    } else {
        max_zero(balances.tier_balance) + max_zero(balances.pack_balance)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PayerMeter {
    pub selected_meter_id: String,
    pub selected_meter_slug: String,
}

pub fn payer_bucket_to_meter(bucket: BalanceBucket) -> PayerMeter {
    let bucket_name = match bucket {
        BalanceBucket::Tier => "tier",
        BalanceBucket::Pack => "pack",
    };
    PayerMeter {
        selected_meter_id: format!("local:{bucket_name}"),
        selected_meter_slug: format!("v1:meter:{bucket_name}"),
    }
}

pub fn create_balance_check_result(
    balances: &UserBalance,
    is_paid_only: bool,
) -> BalanceCheckResult {
    let paid_only = is_paid_only || balances.quest_restricted();
    let source = if paid_only {
        BalanceBucket::Pack
    } else if balances.tier_balance > Decimal::ZERO {
        BalanceBucket::Tier
    } else {
        BalanceBucket::Pack
    };
    let meter = payer_bucket_to_meter(source);
    let mut meter_balances = BTreeMap::new();
    meter_balances.insert(
        "v1:meter:tier".to_string(),
        if paid_only {
            Decimal::ZERO
        } else {
            balances.tier_balance
        },
    );
    meter_balances.insert("v1:meter:pack".to_string(), balances.pack_balance);
    BalanceCheckResult {
        selected_meter_id: meter.selected_meter_id,
        selected_meter_slug: meter.selected_meter_slug,
        balances: meter_balances,
    }
}

/// Pure form of the deduction CASE ladder. The database mutation remains in
/// the TypeScript service; this function only makes the selection testable.
pub fn deduction_bucket(
    amount: Decimal,
    is_paid_only: bool,
    quest_pollen_only: bool,
    balances: &UserBalance,
) -> Option<BalanceBucket> {
    if amount <= Decimal::ZERO {
        return None;
    }
    if is_paid_only {
        Some(BalanceBucket::Pack)
    } else if quest_pollen_only {
        Some(BalanceBucket::Tier)
    } else if balances.quest_restricted() {
        Some(BalanceBucket::Pack)
    } else if balances.tier_balance >= amount {
        Some(BalanceBucket::Tier)
    } else if balances.pack_balance > Decimal::ZERO {
        Some(BalanceBucket::Pack)
    } else {
        Some(BalanceBucket::Tier)
    }
}

pub fn can_cover_estimated_charge(
    balances: &UserBalance,
    estimated_cost: Decimal,
    paid_only: bool,
    reserves_funds: bool,
) -> bool {
    let threshold = max_zero(estimated_cost);
    if paid_only {
        return if reserves_funds {
            balances.pack_balance > Decimal::ZERO && balances.pack_balance >= threshold
        } else {
            balances.pack_balance > threshold
        };
    }

    let tier_balance = if balances.quest_restricted() {
        Decimal::ZERO
    } else {
        balances.tier_balance
    };
    let has_positive_balance =
        tier_balance > Decimal::ZERO || balances.pack_balance > Decimal::ZERO;
    if !has_positive_balance {
        return false;
    }
    tier_balance >= threshold || balances.pack_balance >= threshold
}

pub fn reward_key(
    quest_id: &str,
    github_id: Option<i64>,
    google_id: Option<&str>,
) -> Result<String, String> {
    if let Some(github_id) = github_id {
        return Ok(format!("quest:{quest_id}:github:{github_id}"));
    }
    if let Some(google_id) = google_id.filter(|id| !id.is_empty()) {
        return Ok(format!("quest:{quest_id}:google:{google_id}"));
    }
    Err(format!(
        "Reward {quest_id} requires a GitHub or Google identity"
    ))
}

pub fn validate_reward_amount(amount: Decimal) -> Result<(), String> {
    if amount <= Decimal::ZERO || amount > MAX_REWARD_AMOUNT {
        Err(format!(
            "reward amount must be > 0 and <= {MAX_REWARD_AMOUNT}, got: {amount}"
        ))
    } else {
        Ok(())
    }
}

pub fn is_paid_backup(
    served: Option<&ModelDefinition>,
    requested: Option<&ModelDefinition>,
) -> bool {
    served.is_some_and(|model| {
        model.fallback_only.unwrap_or(false)
            && model.paid_only
            && !requested.is_some_and(|model| model.paid_only)
    })
}

pub fn free_model_rpm(model_limit: Option<u32>) -> u32 {
    model_limit.unwrap_or(FREE_MODEL_RPM).min(FREE_MODEL_RPM)
}

pub fn free_model_limits() -> String {
    format!(
        "Each account gets {FREE_MODEL_RPM} requests per minute and 2,000 in any 24 hours across all free models."
    )
}

pub fn free_model_access(paid_only: bool) -> String {
    let balance = if paid_only { "paid" } else { "Quest or paid" };
    format!(
        "No charge per request, except for safety checks you turn on with safe. A positive {balance} balance is required. {}",
        free_model_limits()
    )
}
