//! Selective reuse of the pure wire and billing modules.
//!
//! The full `rust/types` and `rust/billing` crates currently contain unrelated
//! incomplete modules. Including only the modules used by Enter keeps this
//! standalone crate buildable without changing those out-of-scope crates.

#[path = "../../types/src/sdk/account.rs"]
pub mod types_account;
#[path = "../../types/src/domain.rs"]
pub mod types_domain;
#[path = "../../types/src/auth/metadata.rs"]
pub mod types_metadata;
#[path = "../../types/src/serde_util.rs"]
pub mod types_serde;

#[path = "../../billing/src/billing.rs"]
pub mod billing_domain;
#[path = "../../billing/src/money.rs"]
pub mod billing_money;
#[path = "../../billing/src/types.rs"]
pub mod billing_types;

pub use types_serde::{Field, ValidationError, ValidationResult};

pub type JsonObject = serde_json::Map<String, serde_json::Value>;

pub(crate) fn require(condition: bool, message: impl Into<String>) -> ValidationResult {
    if condition {
        Ok(())
    } else {
        Err(ValidationError::new(message))
    }
}

pub mod domain {
    pub use super::types_domain::*;
}

pub mod sdk {
    pub mod account {
        pub use super::super::types_account::*;
    }
}

pub mod auth {
    pub use super::types_metadata::*;
}

pub mod billing {
    pub use super::billing_domain::*;
    pub use super::billing_types::*;
}
