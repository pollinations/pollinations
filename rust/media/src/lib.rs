pub mod adapters;
pub mod catalog;
pub mod filesystem;
pub mod http;
pub mod key_guessing;
pub mod maintenance;
pub mod openapi;
pub mod privacy;
pub mod privacy_codec;
pub mod receipts;
pub mod service;
pub mod sqlite;
pub mod types;

use axum::Router;

pub use adapters::{
    DistributedRateLimitAdapter, EnterAdapter, InMemoryDistributedRateLimiter, LoopbackEnter,
};
pub use filesystem::{FilesystemStorage, LocalR2Storage};
pub use privacy::LoopbackPrivacyAdapter;
pub use privacy_codec::LocalPrivacyAdapter;
pub use receipts::{LibraryReceiptsAdapter, LoopbackLibraryReceipts};
pub use service::{MediaService, ServiceConfig};
pub use sqlite::{SqliteCatalog, SqliteStorage};

/// Build the Media HTTP application around explicit local or production
/// adapters. No Cloudflare binding is required by this crate.
pub fn app(service: MediaService) -> Router {
    http::router(service)
}
