pub mod adapters;
pub mod discovery;
pub mod mock;
pub mod model;
pub mod operations;
pub mod routes;
pub mod shared;
pub mod sqlite;

pub use sqlite::SqlitePersistence;

// These aliases are used by the selectively included shared source modules.
pub(crate) use shared::require;
pub use shared::{billing_money as money, billing_types as types};
pub use shared::{Field, JsonObject, ValidationError, ValidationResult};

use std::sync::Arc;

use adapters::{
    AdapterError, AuthAdapter, BillingAdapter, CodeAgentAdapter, ModelRegistryAdapter,
    PersistenceAdapter, RateLimitAdapter, SiteDeploymentAdapter,
};
use axum::{
    extract::Request,
    http::{header, HeaderName, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
    Json, Router,
};
use serde_json::json;

#[derive(Clone)]
pub struct AppState {
    pub auth: Arc<dyn AuthAdapter>,
    pub billing: Arc<dyn BillingAdapter>,
    pub persistence: Arc<dyn PersistenceAdapter>,
    pub model_registry: Arc<dyn ModelRegistryAdapter>,
    pub rate_limit: Arc<dyn RateLimitAdapter>,
    pub code_agent: Arc<dyn CodeAgentAdapter>,
    pub site_deployment: Arc<dyn SiteDeploymentAdapter>,
}

impl AppState {
    pub fn new(
        auth: Arc<dyn AuthAdapter>,
        billing: Arc<dyn BillingAdapter>,
        persistence: Arc<dyn PersistenceAdapter>,
    ) -> Self {
        Self::with_adapters(
            auth,
            billing,
            persistence,
            Arc::new(operations::MockModelRegistry::new()),
            Arc::new(operations::MockRateLimit::new()),
            Arc::new(operations::MockCodeAgent::new()),
            Arc::new(operations::MockSiteDeployment::new()),
        )
    }

    pub fn with_adapters(
        auth: Arc<dyn AuthAdapter>,
        billing: Arc<dyn BillingAdapter>,
        persistence: Arc<dyn PersistenceAdapter>,
        model_registry: Arc<dyn ModelRegistryAdapter>,
        rate_limit: Arc<dyn RateLimitAdapter>,
        code_agent: Arc<dyn CodeAgentAdapter>,
        site_deployment: Arc<dyn SiteDeploymentAdapter>,
    ) -> Self {
        Self {
            auth,
            billing,
            persistence,
            model_registry,
            rate_limit,
            code_agent,
            site_deployment,
        }
    }

    pub fn with_model_registry(mut self, adapter: Arc<dyn ModelRegistryAdapter>) -> Self {
        self.model_registry = adapter;
        self
    }

    pub fn with_rate_limit(mut self, adapter: Arc<dyn RateLimitAdapter>) -> Self {
        self.rate_limit = adapter;
        self
    }

    pub fn with_code_agent(mut self, adapter: Arc<dyn CodeAgentAdapter>) -> Self {
        self.code_agent = adapter;
        self
    }

    pub fn with_site_deployment(mut self, adapter: Arc<dyn SiteDeploymentAdapter>) -> Self {
        self.site_deployment = adapter;
        self
    }
}

#[derive(Debug)]
pub enum Error {
    Unauthorized(String),
    Forbidden(String),
    NotFound(String),
    BadRequest(String),
    PayloadTooLarge(String),
    Conflict(String),
    TooManyRequests { message: String, retry_after: u64 },
    Internal,
}

impl Error {
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::Unauthorized(message.into())
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::BadRequest(message.into())
    }

    pub fn payload_too_large(message: impl Into<String>) -> Self {
        Self::PayloadTooLarge(message.into())
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict(message.into())
    }

    pub fn too_many_requests(message: impl Into<String>, retry_after: u64) -> Self {
        Self::TooManyRequests {
            message: message.into(),
            retry_after,
        }
    }
}

impl From<AdapterError> for Error {
    fn from(_: AdapterError) -> Self {
        Self::Internal
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let retry_after = match &self {
            Self::TooManyRequests { retry_after, .. } => Some(*retry_after),
            _ => None,
        };
        let (status, message) = match self {
            Self::Unauthorized(message) => (StatusCode::UNAUTHORIZED, message),
            Self::Forbidden(message) => (StatusCode::FORBIDDEN, message),
            Self::NotFound(message) => (StatusCode::NOT_FOUND, message),
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
            Self::PayloadTooLarge(message) => (StatusCode::PAYLOAD_TOO_LARGE, message),
            Self::Conflict(message) => (StatusCode::CONFLICT, message),
            Self::TooManyRequests { message, .. } => (StatusCode::TOO_MANY_REQUESTS, message),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal error".to_owned(),
            ),
        };
        let mut response =
            (status, Json(json!({ "error": { "message": message } }))).into_response();
        if let Some(retry_after) = retry_after {
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from_str(&retry_after.to_string())
                    .expect("retry-after contains only digits"),
            );
        }
        response
    }
}

async fn private_no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store, max-age=0"),
    );
    response.headers_mut().insert(
        HeaderName::from_static("pragma"),
        HeaderValue::from_static("no-cache"),
    );
    response
}

/// Native Enter account routes. The parent application can mount this router
/// without changing the standalone crate's adapter contract.
pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/account/profile", get(routes::profile))
        .route("/api/account/balance", get(routes::balance))
        .route(
            "/api/account/apps",
            get(discovery::apps).post(operations::create_listed_app),
        )
        .route(
            "/api/account/apps/{name}",
            patch(operations::update_listed_app)
                .put(operations::update_listed_app)
                .delete(operations::delete_listed_app),
        )
        .route("/api/account/sites", get(discovery::sites))
        .route(
            "/api/account/sites/{name}/upload",
            post(operations::site_upload),
        )
        .route(
            "/api/account/sites/{name}",
            put(operations::site_publish).delete(operations::site_delete),
        )
        .route(
            "/api/account/agents",
            get(discovery::agents).post(discovery::create_agent),
        )
        .route(
            "/api/account/agents/{id}",
            get(discovery::agent)
                .patch(discovery::update_agent)
                .delete(discovery::delete_agent),
        )
        .route(
            "/api/account/agents/{id}/sync",
            post(operations::sync_code_agent),
        )
        .route("/api/account/key", get(routes::key_info))
        .route("/api/account/key/usage", get(routes::key_usage))
        .route(
            "/api/account/keys",
            get(routes::list_keys).post(routes::create_key),
        )
        .route(
            "/api/account/keys/{id}",
            patch(routes::update_key).delete(routes::delete_key),
        )
        .route("/api/account/keys/{id}/rotate", post(routes::rotate_key))
        .route("/api/account/usage", get(routes::usage))
        .route("/api/account/usage/daily", get(routes::daily_usage))
        .route("/api/account/earnings", get(routes::earnings))
        .route(
            "/api/account/earnings/transactions",
            get(routes::earnings_transactions),
        )
        .route("/api/account/quests", get(routes::quests))
        .route("/api/account/quests/rewards", get(routes::quest_rewards))
        .route("/api/account/quests/check", post(routes::check_quests))
        .route(
            "/api/account/quests/rewards/{reward_id}/claim",
            post(routes::claim_quest_reward),
        )
        .layer(middleware::from_fn(private_no_store))
        .with_state(state)
}
