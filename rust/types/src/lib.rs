//! Serde representations of Pollinations' wire schemas and native SDK types.
//!
//! The `sdk` module retains the SDK's native JavaScript property names. The
//! schema modules retain the JSON/wire names used by the TypeScript schemas.

pub mod auth;
pub mod community_endpoints;
pub mod decisions;
pub mod domain;
pub mod generation_event;
#[path = "openapi/mod.rs"]
pub mod openapi;
pub mod registry;
pub mod response_function_items;
pub mod safety;
#[path = "schema_runtime.rs"]
pub mod schema_runtime;
pub mod sdk;
mod serde_util;

pub use serde_util::{Field, ValidationError, ValidationResult};

/// A JSON object with string keys, equivalent to `Record<string, unknown>`.
pub type JsonObject = serde_json::Map<String, serde_json::Value>;

pub(crate) fn require(condition: bool, message: impl Into<String>) -> ValidationResult {
    if condition {
        Ok(())
    } else {
        Err(ValidationError::new(message))
    }
}

pub(crate) fn is_integer(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0
}
