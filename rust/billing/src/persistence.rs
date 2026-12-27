use crate::billing::{
    apply_credit, apply_deduction, has_bought_pack, held_amount, held_from_key,
    is_internal_automation_account, record_quest_backup_amount, reserve_quest_backup_amount,
    user_balance_from_record, validate_reward_amount, within_request_limit, REFILL_AT_POLLEN,
};
use crate::money::round_ledger;
use crate::types::*;
use rust_decimal::Decimal;
use std::collections::BTreeMap;
use uuid::Uuid;

/// Atomic persistence operations required by the billing domain.
///
/// Implementations must perform each check-and-write sequence in one transaction
/// (or an equivalent serialized operation). The in-memory implementation uses
/// `&mut self`, so a call cannot interleave with another call on the same mock.
pub trait BillingPersistence {
    /// Run a workflow atomically, rolling back all writes if the closure fails.
    /// Implementations must provide the same transaction boundary as their
    /// individual check-and-write operations.
    fn transaction<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T>
    where
        Self: Sized;

    fn get_user_balance(&mut self, user_id: &str) -> Result<UserBalance>;

    fn deduct_user_balance(
        &mut self,
        user_id: &str,
        amount: Decimal,
        options: DeductionOptions,
    ) -> Result<DeductionResult>;

    fn credit_user_balance(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        amount: Decimal,
    ) -> Result<CreditResult>;

    /// Atomically credit an already-verified auto-top-up invoice. The attempt
    /// row supplies the owner and amount; no Stripe verification happens here.
    fn credit_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<AutoTopUpCreditOutcome>;

    fn reserve_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
        now: UnixTimestamp,
    ) -> Result<ApiKeyReserveResult>;

    fn adjust_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
    ) -> Result<ApiKeyAdjustResult>;

    fn reserve_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool>;

    fn move_wallet_hold_to_paid(
        &mut self,
        user_id: &str,
        hold_id: &str,
        minimum: Option<Decimal>,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>>;

    fn raise_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool>;

    fn reserve_key_hold(
        &mut self,
        hold_id: &str,
        api_key_id: &str,
        amount: Decimal,
        at_least: Decimal,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>>;

    fn key_budget_left(
        &mut self,
        api_key_id: &str,
        now: UnixTimestamp,
    ) -> Result<Option<KeyBudgetLeft>>;

    fn release_wallet_hold(&mut self, user_id: &str, hold_id: &str) -> Result<()>;

    fn settle_wallet_hold(
        &mut self,
        user_id: &str,
        hold_id: &str,
        actual: Decimal,
    ) -> Result<Option<WalletSettlement>>;

    fn at_request_limit(&mut self, user_id: &str, now: UnixTimestamp) -> Result<bool>;

    fn has_bought_pack(&mut self, user_id: &str) -> Result<bool>;

    /// Insert and apply one system-owned internal automation grant. The reward
    /// is already claimed, and the balance guard makes retries idempotent.
    fn refill_internal_automation_bucket(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        target: Decimal,
        now: UnixTimestamp,
        grant_id: &str,
    ) -> Result<bool>;

    fn record_rewards(
        &mut self,
        inputs: Vec<RecordRewardInput>,
        earned_at: UnixTimestamp,
    ) -> Result<RecordRewardsResult>;

    fn claim_reward(
        &mut self,
        reward_id: &str,
        user_id: &str,
        claimed_at: UnixTimestamp,
    ) -> Result<ClaimRewardResult>;

    fn reserve_quest_backup_spend(&mut self, amount: Decimal, day: &str) -> Result<Option<String>>;

    fn record_quest_backup_spend(
        &mut self,
        amount: Decimal,
        day: Option<&str>,
        today: &str,
    ) -> Result<()>;
}

/// Auto-top-up attempt lifecycle persistence. This is separate from
/// `BillingPersistence` so existing wallet adapters remain source-compatible.
/// Implementations must make each check-and-write operation atomic.
pub trait AutoTopUpPersistence {
    /// Insert a new claimed attempt, rejecting duplicate ids and unknown users.
    fn claim_auto_top_up_attempt(&mut self, attempt: &AutoTopUpAttemptRecord) -> Result<bool>;

    /// Attach an invoice to a claimed attempt and move it to pending.
    fn attach_auto_top_up_invoice(
        &mut self,
        attempt_id: &str,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool>;

    /// Mark a non-paid attempt failed. Paid attempts are never changed.
    fn fail_auto_top_up_attempt(
        &mut self,
        attempt_id: &str,
        reason: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool>;

    fn get_auto_top_up_attempt_by_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<AutoTopUpAttemptRecord>>;
}

/// Atomic, idempotent credit persistence for a verified Stripe checkout.
pub trait CheckoutCreditPersistence {
    fn credit_stripe_checkout_session(
        &mut self,
        credit: &VerifiedCheckoutSession,
        now: UnixTimestamp,
    ) -> Result<CheckoutCreditOutcome>;
}

/// Local transactional mock. It intentionally has no database, clock, secret,
/// or network dependency; callers supply Unix time and UTC day strings.
#[derive(Default, Clone)]
pub struct InMemoryBilling {
    pub(crate) users: BTreeMap<String, UserRecord>,
    pub(crate) api_keys: BTreeMap<String, ApiKeyRecord>,
    pub(crate) holds: BTreeMap<String, WalletHoldRecord>,
    pub(crate) rewards: BTreeMap<String, RewardRecord>,
    pub(crate) pack_purchases: Vec<PackPurchase>,
    pub(crate) quest_backup_spend: BTreeMap<String, QuestBackupSpendRecord>,
    pub(crate) auto_top_up_attempts: BTreeMap<String, AutoTopUpAttemptRecord>,
    pub(crate) checkout_credits: BTreeMap<String, StripeCheckoutCreditRecord>,
}

impl InMemoryBilling {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert_user(&mut self, user: UserRecord) {
        self.users.insert(user.id.clone(), user);
    }

    pub fn insert_api_key(&mut self, api_key: ApiKeyRecord) {
        self.api_keys.insert(api_key.id.clone(), api_key);
    }

    pub fn insert_hold(&mut self, hold: WalletHoldRecord) {
        self.holds.insert(hold.id.clone(), hold);
    }

    pub fn insert_pack_purchase(&mut self, purchase: PackPurchase) {
        self.pack_purchases.push(purchase);
    }

    pub fn insert_reward(&mut self, reward: RewardRecord) {
        self.rewards.insert(reward.id.clone(), reward);
    }

    pub fn insert_auto_top_up_attempt(&mut self, attempt: AutoTopUpAttemptRecord) {
        self.auto_top_up_attempts
            .insert(attempt.id.clone(), attempt);
    }

    pub fn user(&self, user_id: &str) -> Option<&UserRecord> {
        self.users.get(user_id)
    }

    pub fn api_key(&self, api_key_id: &str) -> Option<&ApiKeyRecord> {
        self.api_keys.get(api_key_id)
    }

    pub fn hold(&self, hold_id: &str) -> Option<&WalletHoldRecord> {
        self.holds.get(hold_id)
    }

    pub fn reward(&self, reward_id: &str) -> Option<&RewardRecord> {
        self.rewards.get(reward_id)
    }

    pub fn rewards(&self) -> impl Iterator<Item = &RewardRecord> {
        self.rewards.values()
    }

    pub fn auto_top_up_attempt(&self, attempt_id: &str) -> Option<&AutoTopUpAttemptRecord> {
        self.auto_top_up_attempts.get(attempt_id)
    }

    pub fn auto_top_up_attempt_by_invoice(
        &self,
        invoice_id: &str,
    ) -> Option<&AutoTopUpAttemptRecord> {
        self.auto_top_up_attempts
            .values()
            .find(|attempt| attempt.stripe_invoice_id.as_deref() == Some(invoice_id))
    }

    pub fn auto_top_up_attempts(&self) -> impl Iterator<Item = &AutoTopUpAttemptRecord> {
        self.auto_top_up_attempts.values()
    }

    pub fn checkout_credit(&self, session_id: &str) -> Option<&StripeCheckoutCreditRecord> {
        self.checkout_credits.get(session_id)
    }

    pub fn quest_backup_spend(&self, day: &str) -> Option<&QuestBackupSpendRecord> {
        self.quest_backup_spend.get(day)
    }

    fn holds(&self) -> Vec<WalletHoldRecord> {
        self.holds.values().cloned().collect()
    }
}

fn credit_pack_wallet(user: &mut UserRecord, pollen_credited: Decimal) {
    user.pack_balance = Some(round_ledger(
        user.pack_balance.unwrap_or(Decimal::ZERO) + pollen_credited,
    ));
    user.last_pack_pollen = Some(pollen_credited);
    user.quest_pollen_restricted = Some(false);
    user.low_balance_notified_at = None;
}

impl BillingPersistence for InMemoryBilling {
    fn transaction<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T>
    where
        Self: Sized,
    {
        let snapshot = self.clone();
        match f(self) {
            Ok(value) => Ok(value),
            Err(error) => {
                *self = snapshot;
                Err(error)
            }
        }
    }

    fn get_user_balance(&mut self, user_id: &str) -> Result<UserBalance> {
        Ok(user_balance_from_record(self.users.get(user_id)))
    }

    fn deduct_user_balance(
        &mut self,
        user_id: &str,
        amount: Decimal,
        options: DeductionOptions,
    ) -> Result<DeductionResult> {
        if amount <= Decimal::ZERO {
            return Ok(DeductionResult::noop());
        }
        let Some(user) = self.users.get_mut(user_id) else {
            return Ok(DeductionResult::not_found());
        };
        Ok(apply_deduction(user, amount, options))
    }

    fn credit_user_balance(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        amount: Decimal,
    ) -> Result<CreditResult> {
        if amount <= Decimal::ZERO {
            return Ok(CreditResult {
                ok: true,
                new_balance: None,
            });
        }
        let Some(user) = self.users.get_mut(user_id) else {
            return Ok(CreditResult {
                ok: false,
                new_balance: None,
            });
        };
        Ok(apply_credit(user, bucket, amount))
    }

    fn credit_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<AutoTopUpCreditOutcome> {
        let mut matches = self
            .auto_top_up_attempts
            .values()
            .filter(|attempt| attempt.stripe_invoice_id.as_deref() == Some(invoice_id));
        let Some(attempt) = matches.next().cloned() else {
            return Ok(AutoTopUpCreditOutcome::UnknownAttempt);
        };
        if matches.next().is_some() {
            return Ok(AutoTopUpCreditOutcome::NotCreditable);
        }
        if attempt.status == AutoTopUpAttemptStatus::Paid {
            return Ok(AutoTopUpCreditOutcome::AlreadyCredited);
        }
        if !matches!(
            attempt.status,
            AutoTopUpAttemptStatus::Pending | AutoTopUpAttemptStatus::Failed
        ) || attempt.amount_usd <= Decimal::ZERO
        {
            return Ok(AutoTopUpCreditOutcome::NotCreditable);
        }
        let Some(mut user) = self.users.get(&attempt.user_id).cloned() else {
            return Ok(AutoTopUpCreditOutcome::NotCreditable);
        };

        let pollen_credited = attempt.amount_usd;
        // Enter rounds pack_balance but stores the authoritative attempt amount here.
        credit_pack_wallet(&mut user, pollen_credited);

        let mut paid_attempt = attempt;
        paid_attempt.status = AutoTopUpAttemptStatus::Paid;
        paid_attempt.completed_at = Some(now_ms);
        paid_attempt.updated_at = now_ms;
        paid_attempt.failure_reason = None;
        self.users.insert(paid_attempt.user_id.clone(), user);
        self.auto_top_up_attempts
            .insert(paid_attempt.id.clone(), paid_attempt);
        Ok(AutoTopUpCreditOutcome::Credited { pollen_credited })
    }

    fn reserve_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
        now: UnixTimestamp,
    ) -> Result<ApiKeyReserveResult> {
        if amount <= Decimal::ZERO {
            return Ok(ApiKeyReserveResult {
                ok: true,
                reserved: Decimal::ZERO,
            });
        }
        let holds = self.holds();
        let Some(key) = self.api_keys.get(api_key_id) else {
            return Ok(ApiKeyReserveResult {
                ok: false,
                reserved: Decimal::ZERO,
            });
        };
        let Some(budget) = key.pollen_balance else {
            return Ok(ApiKeyReserveResult {
                ok: false,
                reserved: Decimal::ZERO,
            });
        };
        let left = round_ledger(budget - held_from_key(&holds, api_key_id, None, now));
        if left < amount {
            return Ok(ApiKeyReserveResult {
                ok: false,
                reserved: Decimal::ZERO,
            });
        }
        let key = self
            .api_keys
            .get_mut(api_key_id)
            .expect("key checked above");
        key.pollen_balance = Some(round_ledger(budget - amount));
        Ok(ApiKeyReserveResult {
            ok: true,
            reserved: amount,
        })
    }

    fn adjust_api_key_balance(
        &mut self,
        api_key_id: &str,
        amount: Decimal,
    ) -> Result<ApiKeyAdjustResult> {
        if amount.is_zero() {
            return Ok(ApiKeyAdjustResult { ok: true });
        }
        let Some(key) = self.api_keys.get_mut(api_key_id) else {
            return Ok(ApiKeyAdjustResult { ok: false });
        };
        let Some(budget) = key.pollen_balance else {
            return Ok(ApiKeyAdjustResult { ok: false });
        };
        key.pollen_balance = Some(round_ledger(budget - amount));
        Ok(ApiKeyAdjustResult { ok: true })
    }

    fn reserve_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool> {
        if hold.amount <= Decimal::ZERO {
            return Err(BillingError::InvalidAmount(format!(
                "Invalid wallet hold {}",
                hold.amount
            )));
        }
        if self.holds.contains_key(&hold.id) {
            return Ok(false);
        }
        let Some(user) = self.users.get(&hold.user_id).cloned() else {
            return Ok(false);
        };
        if hold.bucket == BalanceBucket::Tier && user.quest_pollen_restricted == Some(true) {
            return Ok(false);
        }

        let holds = self.holds();
        let balance = user.balance(hold.bucket).unwrap_or(Decimal::ZERO);
        let available =
            round_ledger(balance - held_amount(&holds, &hold.user_id, hold.bucket, None, now));
        if available < hold.amount
            || !within_request_limit(&holds, &self.pack_purchases, &hold.user_id, now)
        {
            return Ok(false);
        }

        self.holds.insert(
            hold.id.clone(),
            WalletHoldRecord {
                id: hold.id.clone(),
                user_id: hold.user_id.clone(),
                bucket: hold.bucket,
                amount: hold.amount,
                created_at: now,
                api_key_id: None,
                key_amount: Decimal::ZERO,
            },
        );
        Ok(true)
    }

    fn move_wallet_hold_to_paid(
        &mut self,
        user_id: &str,
        hold_id: &str,
        minimum: Option<Decimal>,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>> {
        let Some(hold) = self.holds.get(hold_id).cloned() else {
            return Ok(None);
        };
        if hold.user_id != user_id
            || hold.bucket != BalanceBucket::Tier
            || !crate::billing::hold_is_active(&hold, now)
        {
            return Ok(None);
        }
        let Some(user) = self.users.get(user_id).cloned() else {
            return Ok(None);
        };
        let pack_balance = user.pack_balance.unwrap_or(Decimal::ZERO);
        let minimum_value = minimum.unwrap_or(Decimal::ZERO);
        if pack_balance <= Decimal::ZERO || pack_balance < minimum_value {
            return Ok(None);
        }
        let target = match minimum {
            Some(_) => hold.amount.min(pack_balance),
            None => hold.amount,
        };
        let holds = self.holds();
        let available = round_ledger(
            pack_balance - held_amount(&holds, user_id, BalanceBucket::Pack, None, now),
        );
        if available < target {
            return Ok(None);
        }
        let hold = self.holds.get_mut(hold_id).expect("hold checked above");
        hold.bucket = BalanceBucket::Pack;
        hold.amount = target;
        Ok(Some(target))
    }

    fn raise_wallet_hold(&mut self, hold: &WalletHoldInput, now: UnixTimestamp) -> Result<bool> {
        if hold.amount <= Decimal::ZERO {
            return Err(BillingError::InvalidAmount(format!(
                "Invalid wallet hold {}",
                hold.amount
            )));
        }
        let Some(existing) = self.holds.get(&hold.id).cloned() else {
            return Ok(false);
        };
        if existing.user_id != hold.user_id {
            return Ok(false);
        }
        let Some(user) = self.users.get(&hold.user_id).cloned() else {
            return Ok(false);
        };
        let holds = self.holds();
        let balance = user.balance(hold.bucket).unwrap_or(Decimal::ZERO);
        let other_holds = held_amount(
            &holds,
            &hold.user_id,
            hold.bucket,
            Some(hold.id.as_str()),
            now,
        );
        if round_ledger(balance - other_holds) < hold.amount {
            return Ok(false);
        }

        if let Some(api_key_id) = existing.api_key_id.as_deref() {
            if let Some(budget) = self
                .api_keys
                .get(api_key_id)
                .and_then(|key| key.pollen_balance)
            {
                let other_key_holds =
                    held_from_key(&holds, api_key_id, Some(hold.id.as_str()), now);
                if round_ledger(budget - other_key_holds) < existing.key_amount {
                    return Ok(false);
                }
            }
        }

        let existing = self.holds.get_mut(&hold.id).expect("hold checked above");
        existing.amount = hold.amount;
        existing.created_at = now;
        Ok(true)
    }

    fn reserve_key_hold(
        &mut self,
        hold_id: &str,
        api_key_id: &str,
        amount: Decimal,
        at_least: Decimal,
        now: UnixTimestamp,
    ) -> Result<Option<Decimal>> {
        if at_least < Decimal::ZERO || at_least > amount {
            return Err(BillingError::InvalidAmount(format!(
                "Invalid key hold {at_least} to {amount}"
            )));
        }
        if !self.holds.contains_key(hold_id) {
            return Ok(None);
        }
        let holds = self.holds();
        let Some(key) = self.api_keys.get(api_key_id) else {
            return Ok(None);
        };
        let Some(budget) = key.pollen_balance else {
            return Ok(None);
        };
        let left = round_ledger(budget - held_from_key(&holds, api_key_id, Some(hold_id), now));
        if left < at_least || left <= Decimal::ZERO {
            return Ok(None);
        }
        let key_amount = amount.min(left);
        let hold = self.holds.get_mut(hold_id).expect("hold checked above");
        hold.api_key_id = Some(api_key_id.to_owned());
        hold.key_amount = key_amount;
        Ok(Some(key_amount))
    }

    fn key_budget_left(
        &mut self,
        api_key_id: &str,
        now: UnixTimestamp,
    ) -> Result<Option<KeyBudgetLeft>> {
        let Some(key) = self.api_keys.get(api_key_id) else {
            return Ok(None);
        };
        let Some(budget) = key.pollen_balance else {
            return Ok(None);
        };
        let left = round_ledger(budget - held_from_key(&self.holds(), api_key_id, None, now));
        Ok(Some(KeyBudgetLeft { budget, left }))
    }

    fn release_wallet_hold(&mut self, user_id: &str, hold_id: &str) -> Result<()> {
        if self
            .holds
            .get(hold_id)
            .is_some_and(|hold| hold.user_id == user_id)
        {
            self.holds.remove(hold_id);
        }
        Ok(())
    }

    fn settle_wallet_hold(
        &mut self,
        user_id: &str,
        hold_id: &str,
        actual: Decimal,
    ) -> Result<Option<WalletSettlement>> {
        if actual < Decimal::ZERO {
            return Err(BillingError::InvalidAmount(format!(
                "Invalid wallet hold charge {actual}"
            )));
        }
        let Some(hold) = self.holds.get(hold_id).cloned() else {
            return Ok(None);
        };
        if hold.user_id != user_id {
            return Ok(None);
        }
        let Some(mut user) = self.users.get(user_id).cloned() else {
            return Ok(None);
        };

        let new_balance = round_ledger(user.balance(hold.bucket).unwrap_or(Decimal::ZERO) - actual);
        user.set_balance(hold.bucket, Some(new_balance));
        let settlement = WalletSettlement {
            bucket: hold.bucket,
            held: hold.amount,
            tier_balance: user.tier_balance,
            pack_balance: user.pack_balance,
            last_pack_pollen: user.last_pack_pollen,
        };
        self.users.insert(user_id.to_owned(), user);

        if let Some(api_key_id) = hold.api_key_id.as_deref() {
            if let Some(key) = self.api_keys.get_mut(api_key_id) {
                if let Some(budget) = key.pollen_balance {
                    key.pollen_balance = Some(round_ledger(budget - actual));
                }
            }
        }
        self.holds.remove(hold_id);
        Ok(Some(settlement))
    }

    fn at_request_limit(&mut self, user_id: &str, now: UnixTimestamp) -> Result<bool> {
        Ok(!within_request_limit(
            &self.holds(),
            &self.pack_purchases,
            user_id,
            now,
        ))
    }

    fn has_bought_pack(&mut self, user_id: &str) -> Result<bool> {
        Ok(has_bought_pack(&self.pack_purchases, user_id))
    }

    fn refill_internal_automation_bucket(
        &mut self,
        user_id: &str,
        bucket: BalanceBucket,
        target: Decimal,
        now: UnixTimestamp,
        grant_id: &str,
    ) -> Result<bool> {
        if !is_internal_automation_account(user_id) {
            return Ok(false);
        }
        let Some(user) = self.users.get(user_id).cloned() else {
            return Ok(false);
        };
        let current = user.balance(bucket).unwrap_or(Decimal::ZERO);
        if current > REFILL_AT_POLLEN {
            return Ok(false);
        }
        let amount = round_ledger(target - current);
        if amount <= Decimal::ZERO {
            return Err(BillingError::InvalidAmount(format!(
                "Invalid internal refill amount {amount}"
            )));
        }
        let idempotency_key = format!("internal-automation:{bucket}:{grant_id}");
        if self.rewards.contains_key(grant_id)
            || self
                .rewards
                .values()
                .any(|reward| reward.idempotency_key.as_str() == idempotency_key.as_str())
        {
            return Err(BillingError::Persistence(format!(
                "Internal refill grant {grant_id} already exists"
            )));
        }
        let title = match bucket {
            BalanceBucket::Tier => "Internal automation Quest credit",
            BalanceBucket::Pack => "Internal automation Paid credit",
        };
        self.rewards.insert(
            grant_id.to_owned(),
            RewardRecord {
                id: grant_id.to_owned(),
                idempotency_key,
                user_id: Some(user_id.to_owned()),
                quest_id: None,
                title: title.to_owned(),
                url: None,
                pollen_amount: amount,
                balance_bucket: bucket,
                earned_at: now,
                claimed_at: Some(now),
            },
        );
        let user = self.users.get_mut(user_id).expect("user checked above");
        let new_balance = round_ledger(user.balance(bucket).unwrap_or(Decimal::ZERO) + amount);
        user.set_balance(bucket, Some(new_balance));
        Ok(true)
    }

    fn record_rewards(
        &mut self,
        inputs: Vec<RecordRewardInput>,
        earned_at: UnixTimestamp,
    ) -> Result<RecordRewardsResult> {
        for input in &inputs {
            validate_reward_amount(input.amount)?;
        }
        let mut result = RecordRewardsResult {
            recorded: 0,
            reward_ids: Vec::new(),
        };
        for input in inputs {
            if self
                .rewards
                .values()
                .any(|reward| reward.idempotency_key.as_str() == input.idempotency_key.as_str())
            {
                continue;
            }
            let id = loop {
                let id = Uuid::new_v4().to_string();
                if !self.rewards.contains_key(&id) {
                    break id;
                }
            };
            let reward = RewardRecord {
                id: id.clone(),
                idempotency_key: input.idempotency_key,
                user_id: Some(input.user_id),
                quest_id: input.quest_id,
                title: input.title,
                url: input.url,
                pollen_amount: input.amount,
                balance_bucket: input.bucket,
                earned_at,
                claimed_at: None,
            };
            self.rewards.insert(id.clone(), reward);
            result.recorded += 1;
            result.reward_ids.push(id);
        }
        Ok(result)
    }

    fn claim_reward(
        &mut self,
        reward_id: &str,
        user_id: &str,
        claimed_at: UnixTimestamp,
    ) -> Result<ClaimRewardResult> {
        let Some(reward) = self.rewards.get(reward_id).cloned() else {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: None,
                new_balance: None,
            });
        };
        if reward.user_id.as_deref() != Some(user_id) {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: None,
                new_balance: None,
            });
        }
        if reward.claimed_at.is_some() {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: Some(reward.snapshot()),
                new_balance: None,
            });
        }
        validate_reward_amount(reward.pollen_amount)?;
        let Some(mut user) = self.users.get(user_id).cloned() else {
            return Ok(ClaimRewardResult {
                claimed: false,
                reward: Some(reward.snapshot()),
                new_balance: None,
            });
        };

        let new_balance = round_ledger(
            user.balance(reward.balance_bucket).unwrap_or(Decimal::ZERO) + reward.pollen_amount,
        );
        user.set_balance(reward.balance_bucket, Some(new_balance));
        self.users.insert(user_id.to_owned(), user);
        let mut claimed_reward = reward;
        claimed_reward.claimed_at = Some(claimed_at);
        self.rewards
            .insert(reward_id.to_owned(), claimed_reward.clone());
        Ok(ClaimRewardResult {
            claimed: true,
            reward: Some(claimed_reward.snapshot()),
            new_balance: Some(new_balance),
        })
    }

    fn reserve_quest_backup_spend(&mut self, amount: Decimal, day: &str) -> Result<Option<String>> {
        let current = self.quest_backup_spend.get(day).map(|row| row.amount);
        let Some(next) = reserve_quest_backup_amount(current, amount) else {
            return Ok(None);
        };
        self.quest_backup_spend.insert(
            day.to_owned(),
            QuestBackupSpendRecord {
                day: day.to_owned(),
                amount: next,
            },
        );
        Ok(Some(day.to_owned()))
    }

    fn record_quest_backup_spend(
        &mut self,
        amount: Decimal,
        day: Option<&str>,
        today: &str,
    ) -> Result<()> {
        if amount.is_zero() {
            return Ok(());
        }
        let day = day.unwrap_or(today);
        let current = self.quest_backup_spend.get(day).map(|row| row.amount);
        if let Some(next) = record_quest_backup_amount(current, amount) {
            self.quest_backup_spend.insert(
                day.to_owned(),
                QuestBackupSpendRecord {
                    day: day.to_owned(),
                    amount: next,
                },
            );
        }
        Ok(())
    }
}

impl AutoTopUpPersistence for InMemoryBilling {
    fn claim_auto_top_up_attempt(&mut self, attempt: &AutoTopUpAttemptRecord) -> Result<bool> {
        if attempt.id.is_empty()
            || attempt.user_id.is_empty()
            || attempt.status != AutoTopUpAttemptStatus::Claimed
            || attempt.stripe_invoice_id.is_some()
            || !self.users.contains_key(&attempt.user_id)
            || self.auto_top_up_attempts.contains_key(&attempt.id)
        {
            return Ok(false);
        }
        self.auto_top_up_attempts
            .insert(attempt.id.clone(), attempt.clone());
        Ok(true)
    }

    fn attach_auto_top_up_invoice(
        &mut self,
        attempt_id: &str,
        invoice_id: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool> {
        if invoice_id.is_empty() {
            return Ok(false);
        }
        let Some(attempt) = self.auto_top_up_attempts.get(attempt_id).cloned() else {
            return Ok(false);
        };
        if attempt.status != AutoTopUpAttemptStatus::Claimed
            || attempt.stripe_invoice_id.is_some()
            || self.auto_top_up_attempts.values().any(|other| {
                other.id != attempt_id && other.stripe_invoice_id.as_deref() == Some(invoice_id)
            })
        {
            return Ok(false);
        }
        let attempt = self
            .auto_top_up_attempts
            .get_mut(attempt_id)
            .expect("attempt checked above");
        attempt.stripe_invoice_id = Some(invoice_id.to_owned());
        attempt.status = AutoTopUpAttemptStatus::Pending;
        attempt.updated_at = now_ms;
        Ok(true)
    }

    fn fail_auto_top_up_attempt(
        &mut self,
        attempt_id: &str,
        reason: &str,
        now_ms: UnixTimestampMs,
    ) -> Result<bool> {
        let Some(attempt) = self.auto_top_up_attempts.get(attempt_id) else {
            return Ok(false);
        };
        if attempt.status == AutoTopUpAttemptStatus::Paid {
            return Ok(false);
        }
        let attempt = self
            .auto_top_up_attempts
            .get_mut(attempt_id)
            .expect("attempt checked above");
        attempt.status = AutoTopUpAttemptStatus::Failed;
        attempt.failure_reason = Some(reason.to_owned());
        attempt.updated_at = now_ms;
        Ok(true)
    }

    fn get_auto_top_up_attempt_by_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<AutoTopUpAttemptRecord>> {
        Ok(self
            .auto_top_up_attempts
            .values()
            .find(|attempt| attempt.stripe_invoice_id.as_deref() == Some(invoice_id))
            .cloned())
    }
}

impl CheckoutCreditPersistence for InMemoryBilling {
    fn credit_stripe_checkout_session(
        &mut self,
        credit: &VerifiedCheckoutSession,
        now: UnixTimestamp,
    ) -> Result<CheckoutCreditOutcome> {
        if self.checkout_credits.contains_key(&credit.session_id) {
            return Ok(CheckoutCreditOutcome::AlreadyCredited);
        }
        if !credit.paid
            || credit.session_id.is_empty()
            || credit.event_id.is_empty()
            || credit.user_id.is_empty()
            || credit.event_type.as_str() != CHECKOUT_SESSION_COMPLETED_EVENT
            || credit.pollen_credited <= Decimal::ZERO
        {
            return Ok(CheckoutCreditOutcome::NotCreditable);
        }
        let Some(mut user) = self.users.get(&credit.user_id).cloned() else {
            return Ok(CheckoutCreditOutcome::NotCreditable);
        };
        credit_pack_wallet(&mut user, credit.pollen_credited);
        self.users.insert(credit.user_id.clone(), user);
        self.checkout_credits.insert(
            credit.session_id.clone(),
            StripeCheckoutCreditRecord {
                session_id: credit.session_id.clone(),
                event_id: credit.event_id.clone(),
                event_type: credit.event_type.clone(),
                user_id: credit.user_id.clone(),
                pollen_credited: credit.pollen_credited,
                created_at: now,
            },
        );
        Ok(CheckoutCreditOutcome::Credited {
            pollen_credited: credit.pollen_credited,
        })
    }
}
