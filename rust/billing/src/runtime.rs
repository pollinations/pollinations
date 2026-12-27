//! Enter billing runtime workflows behind persistence and Stripe traits.
//!
//! All provider access is injected. In-memory and loopback HTTP adapters make
//! these workflows runnable without external state.

use crate::persistence::{AutoTopUpPersistence, BillingPersistence, CheckoutCreditPersistence};
use crate::stripe::StripeBilling;
use crate::topup::{
    auto_top_up_amount_or_default, auto_top_up_skip_reason, expected_auto_top_up_minimum_cents,
    get_pollen_pack_by_amount, is_valid_auto_top_up_amount, AutoTopUpSkipReason,
};
use crate::types::*;
use rust_decimal::Decimal;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq)]
pub enum AutoTopUpEnrollmentOutcome {
    Skipped(AutoTopUpSkipReason),
    Created {
        attempt_id: String,
        invoice_id: String,
    },
}

/// Claim an attempt before calling the injected provider, then attach the
/// returned invoice. Provider failures leave a failed attempt for reconciliation.
pub fn enroll_auto_top_up<P, S>(
    db: &mut P,
    stripe: &mut S,
    user_id: &str,
    enabled: bool,
    pack_amount_usd: Option<Decimal>,
    now_ms: UnixTimestampMs,
) -> Result<AutoTopUpEnrollmentOutcome>
where
    P: BillingPersistence + AutoTopUpPersistence,
    S: StripeBilling,
{
    let balance = db.get_user_balance(user_id)?;
    let amount = auto_top_up_amount_or_default(pack_amount_usd);
    let mut skip_reason = auto_top_up_skip_reason(
        balance.is_quest_restricted(),
        enabled,
        Some(balance.pack_balance),
        Some(amount),
    );
    if skip_reason.is_none() && !is_valid_auto_top_up_amount(amount) {
        skip_reason = Some(AutoTopUpSkipReason::PackInvalid);
    }
    if let Some(reason) = skip_reason {
        return Ok(AutoTopUpEnrollmentOutcome::Skipped(reason));
    }

    let pack = get_pollen_pack_by_amount(Some(amount))
        .expect("a valid auto-top-up amount has a catalog pack");
    let attempt = AutoTopUpAttemptRecord {
        id: Uuid::new_v4().to_string(),
        user_id: user_id.to_owned(),
        stripe_invoice_id: None,
        amount_usd: amount,
        status: AutoTopUpAttemptStatus::Claimed,
        failure_reason: None,
        created_at: now_ms,
        updated_at: now_ms,
        completed_at: None,
    };
    if !db.claim_auto_top_up_attempt(&attempt)? {
        return Err(BillingError::Persistence(format!(
            "Could not claim auto-top-up attempt for {user_id}"
        )));
    }

    let request = CreateAutoTopUpInvoice {
        attempt_id: attempt.id.clone(),
        user_id: user_id.to_owned(),
        amount_usd: amount,
        total_cents: expected_auto_top_up_minimum_cents(pack),
    };
    let invoice_id = match stripe.create_auto_top_up_invoice(&request) {
        Ok(invoice_id) => invoice_id,
        Err(error) => {
            db.fail_auto_top_up_attempt(&attempt.id, &error.to_string(), now_ms)?;
            return Err(error);
        }
    };
    if !db.attach_auto_top_up_invoice(&attempt.id, &invoice_id, now_ms)? {
        return Err(BillingError::Persistence(format!(
            "Could not attach Stripe invoice {invoice_id} to attempt {}",
            attempt.id
        )));
    }

    Ok(AutoTopUpEnrollmentOutcome::Created {
        attempt_id: attempt.id,
        invoice_id,
    })
}

/// Verify a paid invoice and credit only the owner and amount stored on its
/// attempt. Replayed paid attempts remain inert in the persistence adapter.
pub fn credit_verified_auto_top_up<P, S>(
    db: &mut P,
    stripe: &mut S,
    invoice_id: &str,
    now_ms: UnixTimestampMs,
) -> Result<AutoTopUpCreditOutcome>
where
    P: BillingPersistence + AutoTopUpPersistence,
    S: StripeBilling,
{
    let Some(attempt) = db.get_auto_top_up_attempt_by_invoice(invoice_id)? else {
        return Ok(AutoTopUpCreditOutcome::UnknownAttempt);
    };
    if attempt.status == AutoTopUpAttemptStatus::Paid {
        return Ok(AutoTopUpCreditOutcome::AlreadyCredited);
    }
    let Some(verified) = stripe.verify_auto_top_up_invoice(invoice_id)? else {
        return Ok(AutoTopUpCreditOutcome::NotCreditable);
    };
    let expected_total =
        get_pollen_pack_by_amount(Some(attempt.amount_usd)).map(expected_auto_top_up_minimum_cents);
    if !verified.paid
        || verified.invoice_id.as_str() != invoice_id
        || verified.attempt_id.as_str() != attempt.id.as_str()
        || verified.user_id.as_str() != attempt.user_id.as_str()
        || verified.amount_usd != attempt.amount_usd
        || Some(verified.total_cents) != expected_total
    {
        return Ok(AutoTopUpCreditOutcome::NotCreditable);
    }
    db.credit_auto_top_up_invoice(invoice_id, now_ms)
}

/// Credit a verified completed checkout session exactly once per session id.
pub fn credit_verified_checkout_session<P, S>(
    db: &mut P,
    stripe: &mut S,
    session_id: &str,
    now: UnixTimestamp,
) -> Result<CheckoutCreditOutcome>
where
    P: CheckoutCreditPersistence,
    S: StripeBilling,
{
    let Some(credit) = stripe.verify_checkout_session(session_id)? else {
        return Ok(CheckoutCreditOutcome::NotCreditable);
    };
    if !credit.paid
        || credit.session_id.as_str() != session_id
        || credit.event_id.is_empty()
        || credit.user_id.is_empty()
        || credit.event_type.as_str() != CHECKOUT_SESSION_COMPLETED_EVENT
        || credit.pollen_credited <= Decimal::ZERO
    {
        return Ok(CheckoutCreditOutcome::NotCreditable);
    }
    db.credit_stripe_checkout_session(&credit, now)
}
