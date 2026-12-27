use crate::money::round_ledger;
use crate::types::*;
use rust_decimal::Decimal;
use std::collections::BTreeMap;

pub const HOLD_TTL_SECONDS: i64 = 1_200;
pub const UNPAID_REQUESTS_AT_ONCE: usize = 5;
pub const UNSIZED_HOLD: Decimal = Decimal::from_parts(25, 0, 0, false, 2);
pub const QUEST_BACKUP_DAILY_CAP: Decimal = Decimal::from_parts(25, 0, 0, false, 0);
pub const MAX_REWARD_AMOUNT: Decimal = Decimal::from_parts(10_000, 0, 0, false, 0);
pub const MARKUP_PCT: Decimal = Decimal::from_parts(25, 0, 0, false, 2);

pub const AUTO_TOP_UP_THRESHOLD_POLLEN: Decimal = Decimal::from_parts(5, 0, 0, false, 0);
pub const LOW_BALANCE_SHARE: Decimal = Decimal::from_parts(2, 0, 0, false, 1);
pub const AUTO_TOP_UP_PACK_MIN_USD: Decimal = Decimal::from_parts(5, 0, 0, false, 0);
pub const AUTO_TOP_UP_PACK_MAX_USD: Decimal = Decimal::from_parts(100, 0, 0, false, 0);

pub const INTERNAL_AUTOMATION_USER_ID: &str = "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt";
pub const REFILL_AT_POLLEN: Decimal = Decimal::from_parts(10, 0, 0, false, 0);
pub const QUEST_TARGET_POLLEN: Decimal = Decimal::from_parts(100, 0, 0, false, 0);
pub const PAID_TARGET_POLLEN: Decimal = Decimal::from_parts(20, 0, 0, false, 0);

pub fn is_internal_automation_account(user_id: &str) -> bool {
    user_id == INTERNAL_AUTOMATION_USER_ID
}

pub fn legacy_api_key_model(api_key_id: &str) -> Option<&'static str> {
    match api_key_id {
        "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz" => Some("lykon/dreamshaper-8-lcm"),
        "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps" => Some("nvidia/nemotron-3.5-lightning:classic"),
        _ => None,
    }
}

pub fn is_legacy_api_key(user_id: Option<&str>, api_key_id: Option<&str>) -> bool {
    user_id == Some(INTERNAL_AUTOMATION_USER_ID)
        && api_key_id.and_then(legacy_api_key_model).is_some()
}

pub fn may_overdraw(user_id: Option<&str>, api_key_id: Option<&str>, model: &str) -> bool {
    let Some(api_key_id) = api_key_id else {
        return false;
    };
    is_legacy_api_key(user_id, Some(api_key_id)) && legacy_api_key_model(api_key_id) == Some(model)
}

/// Convert a stored user row to the normalized wallet view. NULL balances are
/// empty buckets; only an explicit true restriction is exposed as `Some(true)`.
pub fn user_balance_from_record(user: Option<&UserRecord>) -> UserBalance {
    let Some(user) = user else {
        return UserBalance::default();
    };
    UserBalance {
        tier_balance: user.tier_balance.unwrap_or(Decimal::ZERO),
        pack_balance: user.pack_balance.unwrap_or(Decimal::ZERO),
        quest_pollen_restricted: user
            .quest_pollen_restricted
            .filter(|restricted| *restricted),
    }
}

/// Normalize authenticated-user input without losing the distinction between
/// an omitted field and a stored NULL. Omitted fields require a fresh read.
pub fn balance_from_authenticated_user(user: &AuthenticatedUserBalance) -> Option<UserBalance> {
    let tier_balance = match user.tier_balance {
        Field::Omitted => return None,
        Field::Null => Decimal::ZERO,
        Field::Value(value) => value,
    };
    let pack_balance = match user.pack_balance {
        Field::Omitted => return None,
        Field::Null => Decimal::ZERO,
        Field::Value(value) => value,
    };
    let quest_pollen_restricted = match user.quest_pollen_restricted {
        Field::Omitted => return None,
        Field::Null => Some(false),
        Field::Value(value) => Some(value),
    };

    // The internal automation account refreshes its wallet before preflight
    // when either bucket is low. The database refill itself remains an adapter
    // runtime concern.
    if user.id == INTERNAL_AUTOMATION_USER_ID
        && (tier_balance <= REFILL_AT_POLLEN || pack_balance <= REFILL_AT_POLLEN)
    {
        return None;
    }

    Some(UserBalance {
        tier_balance,
        pack_balance,
        quest_pollen_restricted,
    })
}

/// Total positive spendable balance, with paid-only and restricted accounts
/// limited to the paid bucket.
pub fn get_available_balance(balances: &UserBalance, is_paid_only: bool) -> Decimal {
    if is_paid_only || balances.is_quest_restricted() {
        return balances.pack_balance.max(Decimal::ZERO);
    }
    balances.tier_balance.max(Decimal::ZERO) + balances.pack_balance.max(Decimal::ZERO)
}

/// Preflight affordability, intentionally separate from the write-path ladder.
pub fn can_cover_estimated_charge(
    balances: &UserBalance,
    estimated_cost: Decimal,
    options: ChargeCheckOptions,
) -> bool {
    let threshold = estimated_cost.max(Decimal::ZERO);
    if options.paid_only {
        return if options.reserves_funds {
            balances.pack_balance > Decimal::ZERO && balances.pack_balance >= threshold
        } else {
            balances.pack_balance > threshold
        };
    }

    let tier_balance = if balances.is_quest_restricted() {
        Decimal::ZERO
    } else {
        balances.tier_balance
    };
    if tier_balance <= Decimal::ZERO && balances.pack_balance <= Decimal::ZERO {
        return false;
    }
    tier_balance >= threshold || balances.pack_balance >= threshold
}

/// The authoritative positive-charge bucket ladder from Enter's SQL update.
pub fn select_deduction_bucket(
    user: &UserRecord,
    amount: Decimal,
    options: DeductionOptions,
) -> Option<BalanceBucket> {
    if amount <= Decimal::ZERO {
        return None;
    }
    if options.paid_only {
        return Some(BalanceBucket::Pack);
    }
    if options.quest_only {
        return Some(BalanceBucket::Tier);
    }
    if user.quest_pollen_restricted == Some(true) {
        return Some(BalanceBucket::Pack);
    }

    let tier_balance = user.tier_balance.unwrap_or(Decimal::ZERO);
    let pack_balance = user.pack_balance.unwrap_or(Decimal::ZERO);
    if tier_balance >= amount {
        Some(BalanceBucket::Tier)
    } else if pack_balance > Decimal::ZERO {
        Some(BalanceBucket::Pack)
    } else {
        // The final Quest fall-through deliberately permits debt.
        Some(BalanceBucket::Tier)
    }
}

/// Apply a deduction to an existing row, preserving the other bucket's NULL
/// state and rounding only the bucket that changed.
pub fn apply_deduction(
    user: &mut UserRecord,
    amount: Decimal,
    options: DeductionOptions,
) -> DeductionResult {
    if amount <= Decimal::ZERO {
        return DeductionResult::noop();
    }
    let bucket = select_deduction_bucket(user, amount, options)
        .expect("a positive deduction always selects a bucket");
    let old_balance = user.balance(bucket).unwrap_or(Decimal::ZERO);
    let new_balance = round_ledger(old_balance - amount);
    user.set_balance(bucket, Some(new_balance));

    DeductionResult {
        ok: true,
        bucket: Some(bucket),
        pack_balance: user.pack_balance,
        last_pack_pollen: user.last_pack_pollen,
        post_deduction_balance: Some(new_balance),
    }
}

/// Credit a positive amount to one bucket. Non-positive credits are no-ops,
/// including their NULL result, just as in the Enter write path.
pub fn apply_credit(user: &mut UserRecord, bucket: BalanceBucket, amount: Decimal) -> CreditResult {
    if amount <= Decimal::ZERO {
        return CreditResult {
            ok: true,
            new_balance: None,
        };
    }
    let new_balance = round_ledger(user.balance(bucket).unwrap_or(Decimal::ZERO) + amount);
    user.set_balance(bucket, Some(new_balance));
    CreditResult {
        ok: true,
        new_balance: Some(new_balance),
    }
}

pub fn payer_bucket_to_meter(bucket: BalanceBucket) -> (String, &'static str) {
    let slug = match bucket {
        BalanceBucket::Tier => "v1:meter:tier",
        BalanceBucket::Pack => "v1:meter:pack",
    };
    (format!("local:{bucket}"), slug)
}

#[derive(Debug, Clone, PartialEq)]
pub struct BalanceCheckResult {
    pub selected_meter_id: String,
    pub selected_meter_slug: &'static str,
    pub balances: BTreeMap<&'static str, Decimal>,
}

/// Build the reporting view; this is not the authoritative deduction decision.
pub fn create_balance_check_result(
    balances: &UserBalance,
    is_paid_only: bool,
) -> BalanceCheckResult {
    let paid_only = is_paid_only || balances.is_quest_restricted();
    let source = if paid_only {
        BalanceBucket::Pack
    } else if balances.tier_balance > Decimal::ZERO {
        BalanceBucket::Tier
    } else {
        BalanceBucket::Pack
    };
    let (selected_meter_id, selected_meter_slug) = payer_bucket_to_meter(source);
    let mut meter_balances = BTreeMap::new();
    meter_balances.insert(
        "v1:meter:tier",
        if paid_only {
            Decimal::ZERO
        } else {
            balances.tier_balance
        },
    );
    meter_balances.insert("v1:meter:pack", balances.pack_balance);
    BalanceCheckResult {
        selected_meter_id,
        selected_meter_slug,
        balances: meter_balances,
    }
}

pub fn paid_balance_before_charge(
    payer_bucket: Option<BalanceBucket>,
    post_deduction_pack_balance: Option<Decimal>,
    billed_price: Decimal,
) -> Option<Decimal> {
    if payer_bucket == Some(BalanceBucket::Pack) {
        post_deduction_pack_balance.map(|balance| round_ledger(balance + billed_price))
    } else {
        None
    }
}

pub fn compute_dev_credit(baseline_price: Decimal) -> Decimal {
    if baseline_price <= Decimal::ZERO || MARKUP_PCT <= Decimal::ZERO {
        Decimal::ZERO
    } else {
        baseline_price * MARKUP_PCT
    }
}

pub fn byop_client_allows_markup(
    client: Option<&ByopClientMarkupFields>,
    payer_user_id: Option<&str>,
    now: UnixTimestamp,
) -> bool {
    let (Some(client), Some(payer_user_id)) = (client, payer_user_id) else {
        return false;
    };
    if client.user_id.as_deref().unwrap_or("").is_empty() || payer_user_id.is_empty() {
        return false;
    }
    if client.prefix.as_deref() != Some("pk") || client.enabled != Some(true) {
        return false;
    }
    if client
        .expires_at
        .is_some_and(|expires_at| expires_at <= now)
    {
        return false;
    }
    if client.earnings_enabled != Some(true) {
        return false;
    }
    client.user_id.as_deref() != Some(payer_user_id)
}

/// Resolve markup after the adapter has loaded the BYOP client row.
pub fn resolve_dev_markup(
    byop_client_key_id: Option<&str>,
    client: Option<&ByopClientMarkupFields>,
    baseline_price: Decimal,
    payer_user_id: Option<&str>,
    now: UnixTimestamp,
) -> Option<MarkupResolution> {
    if byop_client_key_id.unwrap_or("").is_empty() || payer_user_id.unwrap_or("").is_empty() {
        return None;
    }
    let dev_credit = compute_dev_credit(baseline_price);
    if dev_credit <= Decimal::ZERO || !byop_client_allows_markup(client, payer_user_id, now) {
        return None;
    }
    let dev_user_id = client?.user_id.clone()?;
    Some(MarkupResolution {
        dev_user_id,
        dev_credit,
        markup_rate: MARKUP_PCT,
    })
}

/// Baseline plus BYOP markup, snapped to ledger precision when markup applies.
pub fn with_byop_markup(baseline_price: Decimal, applies: bool) -> Decimal {
    let baseline = baseline_price.max(Decimal::ZERO);
    if !applies {
        return baseline;
    }
    round_ledger(baseline + compute_dev_credit(baseline))
}

pub fn compute_billed_price(total_price: Decimal, markup: Option<&MarkupResolution>) -> Decimal {
    round_ledger(total_price + markup.map_or(Decimal::ZERO, |resolution| resolution.dev_credit))
}

/// Resolve a community-owner reward without exceeding the actual charged base.
pub fn resolve_community_model_reward(
    reward: Option<&CommunityModelRewardInput>,
    baseline_price: Decimal,
    payer_user_id: Option<&str>,
) -> Option<CommunityModelRewardResolution> {
    let (Some(reward), Some(payer_user_id)) = (reward, payer_user_id) else {
        return None;
    };
    if payer_user_id.is_empty() {
        return None;
    }
    let reward_base = reward
        .base_price
        .unwrap_or(baseline_price)
        .min(baseline_price);
    if reward_base <= Decimal::ZERO || reward.reward_rate <= Decimal::ZERO {
        return None;
    }
    let credit = round_ledger(reward_base * reward.reward_rate);
    if credit <= Decimal::ZERO {
        return None;
    }
    Some(CommunityModelRewardResolution {
        user_id: reward.user_id.clone(),
        reward_rate: reward.reward_rate,
        credit,
    })
}

pub fn is_paid_backup(
    served: Option<ModelBillingFlags>,
    requested: Option<ModelBillingFlags>,
) -> bool {
    served.is_some_and(|served| {
        served.fallback_only
            && served.paid_only
            && !requested.is_some_and(|requested| requested.paid_only)
    })
}

/// GitHub identity takes precedence over Google, matching rewardKey().
pub fn reward_key(quest_id: &str, identity: &RewardIdentity) -> Result<String> {
    if let Some(github_id) = identity.github_id {
        return Ok(format!("quest:{quest_id}:github:{github_id}"));
    }
    if let Some(google_id) = identity
        .google_id
        .as_deref()
        .filter(|google_id| !google_id.is_empty())
    {
        return Ok(format!("quest:{quest_id}:google:{google_id}"));
    }
    Err(BillingError::MissingRewardIdentity(format!(
        "Reward {quest_id} requires a GitHub or Google identity"
    )))
}

pub fn validate_reward_amount(amount: Decimal) -> Result<()> {
    if amount <= Decimal::ZERO || amount > MAX_REWARD_AMOUNT {
        return Err(BillingError::InvalidRewardAmount(format!(
            "reward amount must be > 0 and <= {MAX_REWARD_AMOUNT}, got: {amount}"
        )));
    }
    Ok(())
}

pub fn hold_is_active(hold: &WalletHoldRecord, now: UnixTimestamp) -> bool {
    hold.created_at > now.saturating_sub(HOLD_TTL_SECONDS)
}

/// Sum unexpired wallet holds, optionally excluding one hold id.
pub fn held_amount(
    holds: &[WalletHoldRecord],
    user_id: &str,
    bucket: BalanceBucket,
    except_hold_id: Option<&str>,
    now: UnixTimestamp,
) -> Decimal {
    holds
        .iter()
        .filter(|hold| {
            hold.user_id == user_id
                && hold.bucket == bucket
                && hold_is_active(hold, now)
                && except_hold_id != Some(hold.id.as_str())
        })
        .map(|hold| hold.amount)
        .sum()
}

/// Sum unexpired holds reserving a finite API-key budget.
pub fn held_from_key(
    holds: &[WalletHoldRecord],
    api_key_id: &str,
    except_hold_id: Option<&str>,
    now: UnixTimestamp,
) -> Decimal {
    holds
        .iter()
        .filter(|hold| {
            hold.api_key_id.as_deref() == Some(api_key_id)
                && hold_is_active(hold, now)
                && except_hold_id != Some(hold.id.as_str())
        })
        .map(|hold| hold.key_amount)
        .sum()
}

pub fn active_hold_count(holds: &[WalletHoldRecord], user_id: &str, now: UnixTimestamp) -> usize {
    holds
        .iter()
        .filter(|hold| hold.user_id == user_id && hold_is_active(hold, now))
        .count()
}

pub fn has_bought_pack(purchases: &[PackPurchase], user_id: &str) -> bool {
    purchases.iter().any(|purchase| {
        purchase.user_id == user_id && purchase.pollen_credited >= Decimal::new(2, 0)
    })
}

pub fn within_request_limit(
    holds: &[WalletHoldRecord],
    purchases: &[PackPurchase],
    user_id: &str,
    now: UnixTimestamp,
) -> bool {
    has_bought_pack(purchases, user_id)
        || active_hold_count(holds, user_id, now) < UNPAID_REQUESTS_AT_ONCE
}

/// Reserve a daily Quest-backup amount and return its new rounded total.
/// The raw amount is checked against the cap before the same rounding used by
/// the SQL insert/update is applied.
pub fn reserve_quest_backup_amount(current: Option<Decimal>, amount: Decimal) -> Option<Decimal> {
    if amount > QUEST_BACKUP_DAILY_CAP {
        return None;
    }
    let next = round_ledger(current.unwrap_or(Decimal::ZERO) + round_ledger(amount));
    (next <= QUEST_BACKUP_DAILY_CAP).then_some(next)
}

/// Apply a settlement correction. Zero is a no-op; negative corrections release
/// budget and are rounded at the same ledger boundary as the SQL statement.
pub fn record_quest_backup_amount(current: Option<Decimal>, amount: Decimal) -> Option<Decimal> {
    if amount.is_zero() {
        return None;
    }
    Some(round_ledger(
        current.unwrap_or(Decimal::ZERO) + round_ledger(amount),
    ))
}
