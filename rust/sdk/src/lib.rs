//! Native asynchronous HTTP and WebSocket client for the Pollinations API.
//!
//! Wire and option types are re-exported from `pollinations-types` so
//! applications can share schemas.
//!
//! # Separate browser target
//!
//! React hooks and browser globals are a separate browser target. They are
//! intentionally not part of this native crate; native realtime configuration
//! uses explicit options instead of browser or environment globals.

mod sse;

pub mod client;
pub mod extras;
pub mod helpers;
pub mod realtime;

pub use client::*;
pub use extras::*;
pub use helpers::*;
pub use pollinations_types::safety::{SafeValue, SafetyFeature};
pub use pollinations_types::sdk;
pub use pollinations_types::sdk::*;
pub use pollinations_types::{Field, JsonObject, ValidationError, ValidationResult};
pub use realtime::*;

/// Result type used by the native client.
pub type Result<T> = std::result::Result<T, PollinationsError>;
