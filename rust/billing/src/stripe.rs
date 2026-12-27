//! Injectable Stripe boundary for billing runtime code.
//!
//! The trait contains no HTTP client or credentials. Production adapters must
//! verify paid status and amounts with Stripe; tests can use the in-memory
//! loopback below or the loopback-only HTTP adapter in `http_stripe`.

use crate::types::{
    BillingError, CreateAutoTopUpInvoice, Result, VerifiedAutoTopUpInvoice, VerifiedCheckoutSession,
};
use rust_decimal::Decimal;
use std::collections::BTreeMap;

/// Stripe operations needed by the local billing runtime.
pub trait StripeBilling {
    fn create_auto_top_up_invoice(&mut self, request: &CreateAutoTopUpInvoice) -> Result<String>;

    /// Return `None` for an unknown invoice. A returned invoice is not assumed
    /// to be paid; callers must check `paid` and all attempt identity fields.
    fn verify_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<VerifiedAutoTopUpInvoice>>;

    fn verify_checkout_session(
        &mut self,
        session_id: &str,
    ) -> Result<Option<VerifiedCheckoutSession>>;
}

#[derive(Debug, Clone)]
struct LoopbackInvoice {
    request: CreateAutoTopUpInvoice,
    paid: bool,
}

/// In-memory Stripe mock with explicit paid-state controls.
#[derive(Default, Clone)]
pub struct LoopbackStripe {
    invoices: BTreeMap<String, LoopbackInvoice>,
    checkout_sessions: BTreeMap<String, VerifiedCheckoutSession>,
    next_invoice_id: u64,
    fail_next_invoice_creation: bool,
}

impl LoopbackStripe {
    pub fn new() -> Self {
        Self::default()
    }

    /// Make a previously created invoice payable by the runtime verifier.
    pub fn mark_invoice_paid(&mut self, invoice_id: &str) -> bool {
        let Some(invoice) = self.invoices.get_mut(invoice_id) else {
            return false;
        };
        invoice.paid = true;
        true
    }

    pub fn insert_checkout_session(&mut self, session: VerifiedCheckoutSession) {
        self.checkout_sessions
            .insert(session.session_id.clone(), session);
    }

    /// Simulate a provider failure for the next invoice creation call.
    pub fn fail_next_invoice_creation(&mut self) {
        self.fail_next_invoice_creation = true;
    }

    pub fn invoice_count(&self) -> usize {
        self.invoices.len()
    }
}

impl StripeBilling for LoopbackStripe {
    fn create_auto_top_up_invoice(&mut self, request: &CreateAutoTopUpInvoice) -> Result<String> {
        if self.fail_next_invoice_creation {
            self.fail_next_invoice_creation = false;
            return Err(BillingError::Persistence(
                "loopback invoice creation failure".to_owned(),
            ));
        }
        if request.attempt_id.is_empty()
            || request.user_id.is_empty()
            || request.amount_usd <= Decimal::ZERO
            || request.total_cents <= 0
        {
            return Err(BillingError::InvalidAmount(
                "invalid loopback invoice request".to_owned(),
            ));
        }
        self.next_invoice_id += 1;
        let invoice_id = format!("loopback-invoice-{}", self.next_invoice_id);
        self.invoices.insert(
            invoice_id.clone(),
            LoopbackInvoice {
                request: request.clone(),
                paid: false,
            },
        );
        Ok(invoice_id)
    }

    fn verify_auto_top_up_invoice(
        &mut self,
        invoice_id: &str,
    ) -> Result<Option<VerifiedAutoTopUpInvoice>> {
        let Some(invoice) = self.invoices.get(invoice_id) else {
            return Ok(None);
        };
        Ok(Some(VerifiedAutoTopUpInvoice {
            invoice_id: invoice_id.to_owned(),
            attempt_id: invoice.request.attempt_id.clone(),
            user_id: invoice.request.user_id.clone(),
            amount_usd: invoice.request.amount_usd,
            total_cents: invoice.request.total_cents,
            paid: invoice.paid,
        }))
    }

    fn verify_checkout_session(
        &mut self,
        session_id: &str,
    ) -> Result<Option<VerifiedCheckoutSession>> {
        Ok(self.checkout_sessions.get(session_id).cloned())
    }
}
