use crate::billing::{
    compute_billed_price, is_internal_automation_account, resolve_community_model_reward,
    resolve_dev_markup, PAID_TARGET_POLLEN, QUEST_TARGET_POLLEN, REFILL_AT_POLLEN,
};
use crate::money::round_ledger;
use crate::persistence::BillingPersistence;
use crate::types::*;
use rust_decimal::Decimal;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq)]
pub struct InternalRefill {
    pub bucket: BalanceBucket,
    pub target: Decimal,
    pub amount: Decimal,
    pub title: &'static str,
}

/// Plan the two system-owned grants using Enter's threshold and target values.
pub fn internal_refill_plan(balance: &UserBalance) -> Vec<InternalRefill> {
    let specs = [
        (
            BalanceBucket::Tier,
            QUEST_TARGET_POLLEN,
            "Internal automation Quest credit",
            balance.tier_balance,
        ),
        (
            BalanceBucket::Pack,
            PAID_TARGET_POLLEN,
            "Internal automation Paid credit",
            balance.pack_balance,
        ),
    ];
    specs
        .into_iter()
        .filter(|(_, _, _, current)| *current <= REFILL_AT_POLLEN)
        .map(|(bucket, target, title, current)| InternalRefill {
            bucket,
            target,
            amount: round_ledger(target - current),
            title,
        })
        .collect()
}

/// Refill the internal automation wallet before preflight. Each grant is a
/// claimed reward, and the transaction rechecks the balance before every write.
pub fn get_funded_user_balance<P: BillingPersistence>(
    db: &mut P,
    user_id: &str,
    now: UnixTimestamp,
) -> Result<UserBalance> {
    if !is_internal_automation_account(user_id) {
        return db.get_user_balance(user_id);
    }
    let initial = db.get_user_balance(user_id)?;
    if internal_refill_plan(&initial).is_empty() {
        return Ok(initial);
    }
    db.transaction(|db| {
        let balance = db.get_user_balance(user_id)?;
        for refill in internal_refill_plan(&balance) {
            // A concurrent caller may have refilled this bucket before the
            // transaction started; never grant twice.
            let current = db.get_user_balance(user_id)?;
            if current.balance(refill.bucket) > REFILL_AT_POLLEN {
                continue;
            }
            let grant_id = Uuid::new_v4().to_string();
            db.refill_internal_automation_bucket(
                user_id,
                refill.bucket,
                refill.target,
                now,
                &grant_id,
            )?;
        }
        db.get_user_balance(user_id)
    })
}

fn credit_workflow_result<P: BillingPersistence>(
    db: &mut P,
    user_id: &str,
    bucket: Option<BalanceBucket>,
    amount: Decimal,
) -> bool {
    let Some(bucket) = bucket else {
        return false;
    };
    db.credit_user_balance(user_id, bucket, amount)
        .map(|result| result.ok)
        .unwrap_or(false)
}

/// Execute Enter's billable-request ordering without route or provider code.
/// The payer debit is committed even when a later optional credit fails; only
/// that credit is suppressed from the returned workflow result.
pub fn handle_balance_deduction<P: BillingPersistence>(
    db: &mut P,
    input: BalanceDeductionInput,
) -> Result<BalanceDeductionResult> {
    if !input.is_billed_usage {
        return Ok(BalanceDeductionResult::empty());
    }
    let Some(total_price) = input.total_price else {
        return Ok(BalanceDeductionResult::empty());
    };
    if total_price.is_zero() {
        return Ok(BalanceDeductionResult::empty());
    }

    // Preserve optional-chaining semantics: with no reward input and no payer
    // id, both sides are undefined and Enter takes this early return.
    let reward_owner = input
        .community_model_reward
        .as_ref()
        .map(|reward| reward.user_id.as_str());
    if reward_owner == input.user_id.as_deref() {
        return Ok(BalanceDeductionResult::empty());
    }

    let markup = resolve_dev_markup(
        input.byop_client_key_id.as_deref(),
        input.byop_client.as_ref(),
        total_price,
        input.user_id.as_deref(),
        input.now,
    );
    let community_reward = resolve_community_model_reward(
        input.community_model_reward.as_ref(),
        total_price,
        input.user_id.as_deref(),
    );
    let billed_price = compute_billed_price(total_price, markup.as_ref());
    let has_wallet_hold = input
        .wallet_hold_id
        .as_deref()
        .is_some_and(|hold_id| !hold_id.is_empty());

    db.transaction(move |db| {
        let mut markup = markup;
        let mut community_reward = community_reward;
        let mut payer_bucket = None;
        let mut post_deduction_pack_balance = None;
        let mut last_pack_pollen = None;

        if let Some(user_id) = input.user_id.as_deref().filter(|id| !id.is_empty()) {
            let post_deduction_balance;
            if has_wallet_hold {
                let hold_id = input
                    .wallet_hold_id
                    .as_deref()
                    .expect("hold presence checked above");
                let Some(settled) = db.settle_wallet_hold(user_id, hold_id, billed_price)? else {
                    // An already-settled hold must not debit or pay credits twice.
                    return Ok(BalanceDeductionResult::empty());
                };
                payer_bucket = Some(settled.bucket);
                if settled.bucket == BalanceBucket::Pack {
                    post_deduction_pack_balance = settled.pack_balance;
                }
                last_pack_pollen = settled.last_pack_pollen;
                post_deduction_balance = match settled.bucket {
                    BalanceBucket::Tier => settled.tier_balance,
                    BalanceBucket::Pack => settled.pack_balance,
                };
            } else {
                let deduction = db.deduct_user_balance(
                    user_id,
                    billed_price,
                    DeductionOptions {
                        paid_only: input.model_paid_only,
                        quest_only: input.quest_pollen_only,
                    },
                )?;
                if !deduction.ok {
                    return Err(BillingError::Persistence(format!(
                        "User balance deduction affected 0 rows for {user_id}"
                    )));
                }
                payer_bucket = deduction.bucket;
                if deduction.bucket == Some(BalanceBucket::Pack) {
                    post_deduction_pack_balance = deduction.pack_balance;
                }
                last_pack_pollen = deduction.last_pack_pollen;
                post_deduction_balance = deduction.post_deduction_balance;
            }

            if post_deduction_balance.is_some_and(|balance| balance < Decimal::ZERO) {
                markup = None;
                community_reward = None;
            }
        }

        // A hold settlement already debited the key budget. Later API-key
        // failures are intentionally ignored after the committed payer debit.
        if !has_wallet_hold {
            if let (Some(api_key_id), Some(_budget)) =
                (input.api_key_id.as_deref(), input.api_key_pollen_balance)
            {
                if !api_key_id.is_empty() {
                    let _ = db.adjust_api_key_balance(api_key_id, billed_price);
                }
            }
        }

        if let Some(resolution) = markup.take() {
            let amount = round_ledger(resolution.dev_credit);
            if credit_workflow_result(db, &resolution.dev_user_id, payer_bucket, amount) {
                markup = Some(resolution);
            }
        }
        if let Some(resolution) = community_reward.take() {
            if credit_workflow_result(db, &resolution.user_id, payer_bucket, resolution.credit) {
                community_reward = Some(resolution);
            }
        }

        Ok(BalanceDeductionResult {
            markup,
            community_model_reward: community_reward,
            payer_bucket,
            post_deduction_pack_balance,
            last_pack_pollen,
            billed_price,
        })
    })
}
