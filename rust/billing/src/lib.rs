//! Billing domain types and persistence boundaries for the Rust migration.
//!
//! The core domain is runtime-independent. Adapters implement
//! [`BillingPersistence`]; [`InMemoryBilling`] is a local transactional mock and
//! [`SqliteBilling`] provides durable local SQLx/SQLite persistence.

pub mod billing;
pub mod http_stripe;
pub mod money;
pub mod persistence;
pub mod runtime;
pub mod schema;
pub mod sqlite;
pub mod stripe;
pub mod topup;
pub mod types;
pub mod workflows;

pub use billing::*;
pub use http_stripe::LoopbackHttpStripe;
pub use money::{round_ledger, POLLEN_BILLING_PRECISION};
pub use persistence::{
    AutoTopUpPersistence, BillingPersistence, CheckoutCreditPersistence, InMemoryBilling,
};
pub use runtime::*;
pub use sqlite::SqliteBilling;
pub use stripe::*;
pub use topup::*;
pub use types::*;
pub use workflows::*;
