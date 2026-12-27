pub mod adapters;
mod auth;
mod catalog;
pub mod config;
mod decisions;
mod docs;
mod e2b;
mod embeddings;
pub mod job_store;
mod jobs;
mod llms_full;
mod mcp_discovery;
mod mcp_rpc;
mod media;
mod messages;
mod middleware;
mod proxy;
mod realtime;
mod responses;
mod routes;
mod static_routes;
mod status;
mod text;
pub mod websocket;

use std::{sync::Arc, time::Duration};

use adapters::{HttpProviderAdapter, ProviderAdapter};
use axum::{
    routing::{any, get, post},
    Router,
};
use config::Config;
use job_store::{InMemoryJobStore, JobPersistenceAdapter};

#[derive(Clone, Default)]
pub struct Extensions {
    pub merge_schema: bool,
    pub media_schema_adapter: Option<Arc<dyn ProviderAdapter>>,
    pub job_store: Option<Arc<dyn JobPersistenceAdapter>>,
    pub realtime_adapter: Option<Arc<dyn ProviderAdapter>>,
}

impl Extensions {
    /// Local native-test defaults: merge schemas through the supplied adapters
    /// and coordinate async media jobs in memory. No network binding is implied.
    pub fn local(gen_adapter: Arc<dyn ProviderAdapter>) -> Self {
        Self {
            merge_schema: true,
            media_schema_adapter: Some(gen_adapter),
            job_store: Some(Arc::new(InMemoryJobStore::new())),
            realtime_adapter: None,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub client: reqwest::Client,
    pub gen_upstream: config::Upstream,
    pub enter_upstream: config::Upstream,
    pub public_origin: Option<String>,
    pub(crate) catalog: Arc<catalog::Catalog>,
    pub gen_adapter: Arc<dyn ProviderAdapter>,
    pub enter_adapter: Arc<dyn ProviderAdapter>,
    pub media_schema_adapter: Option<Arc<dyn ProviderAdapter>>,
    pub job_store: Option<Arc<dyn JobPersistenceAdapter>>,
    pub realtime_adapter: Option<Arc<dyn ProviderAdapter>>,
    pub merge_schema: bool,
}

impl AppState {
    fn new(config: Config) -> Self {
        let client = build_client();
        let gen_adapter: Arc<dyn ProviderAdapter> = Arc::new(HttpProviderAdapter::new(
            client.clone(),
            config.gen_upstream.clone(),
        ));
        let enter_adapter: Arc<dyn ProviderAdapter> = Arc::new(HttpProviderAdapter::new(
            client.clone(),
            config.enter_upstream.clone(),
        ));
        Self::from_parts(
            config,
            client,
            gen_adapter,
            enter_adapter,
            Extensions::default(),
        )
    }

    fn with_extensions(
        config: Config,
        gen_adapter: Arc<dyn ProviderAdapter>,
        enter_adapter: Arc<dyn ProviderAdapter>,
        extensions: Extensions,
    ) -> Self {
        Self::from_parts(
            config,
            build_client(),
            gen_adapter,
            enter_adapter,
            extensions,
        )
    }

    fn from_parts(
        config: Config,
        client: reqwest::Client,
        gen_adapter: Arc<dyn ProviderAdapter>,
        enter_adapter: Arc<dyn ProviderAdapter>,
        extensions: Extensions,
    ) -> Self {
        Self {
            client,
            gen_upstream: config.gen_upstream,
            enter_upstream: config.enter_upstream,
            public_origin: config.public_origin,
            catalog: Arc::new(catalog::Catalog::new(
                pollinations_registry::bundled_registry(),
            )),
            gen_adapter,
            enter_adapter,
            media_schema_adapter: extensions.media_schema_adapter,
            job_store: extensions.job_store,
            realtime_adapter: extensions.realtime_adapter,
            merge_schema: extensions.merge_schema,
        }
    }
}

fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("failed to build HTTP client")
}

pub fn app(config: Config) -> Router {
    router(AppState::new(config))
}

/// Build a gateway with explicit provider adapters. This is the native-test
/// seam for loopback mocks; production bindings remain outside this crate.
pub fn app_with_adapters(
    config: Config,
    gen_adapter: Arc<dyn ProviderAdapter>,
    enter_adapter: Arc<dyn ProviderAdapter>,
) -> Router {
    let extensions = Extensions::local(gen_adapter.clone());
    app_with_extensions(config, gen_adapter, enter_adapter, extensions)
}

/// Build a gateway with independent schema, job-persistence, and realtime
/// adapters. Each extension is explicit, so default apps never contact Enter,
/// Media, or a realtime provider.
pub fn app_with_extensions(
    config: Config,
    gen_adapter: Arc<dyn ProviderAdapter>,
    enter_adapter: Arc<dyn ProviderAdapter>,
    extensions: Extensions,
) -> Router {
    router(AppState::with_extensions(
        config,
        gen_adapter,
        enter_adapter,
        extensions,
    ))
}

fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(routes::health))
        .route("/", get(static_routes::landing))
        .route("/robots.txt", get(routes::robots))
        .route("/sitemap.xml", get(static_routes::sitemap))
        .route("/llms.txt", get(static_routes::llms_txt))
        .route("/llms-full.txt", get(llms_full::llms_full))
        .route("/manifest.webmanifest", get(static_routes::manifest))
        .route("/connect.js", get(static_routes::connect))
        .route("/openapi.json", get(docs::openapi))
        .route("/docs", get(docs::docs_page))
        .route("/docs/", get(static_routes::docs_redirect))
        .route("/docs/llm.txt", get(llms_full::docs_llm))
        .route("/docs/openapi.json", get(docs::openapi_alias))
        .route("/docs/open-api/generate-schema", get(docs::legacy_openapi))
        .route("/docs/polli-skill.md", get(docs::docs_asset))
        .route("/docs/polli-tasks.md", get(docs::docs_asset))
        .route("/docs/logo.svg", get(docs::docs_asset))
        .route("/docs/mark.svg", get(docs::docs_asset))
        .route("/docs/guides", get(docs::guides_redirect))
        .route("/docs/guides/{id}", get(docs::guide_redirect))
        .route("/docs/tag/{*slug}", get(docs::docs_page))
        .route("/docs/tag-group/{*slug}", get(docs::docs_page))
        .route("/docs/description/{*slug}", get(docs::docs_page))
        .route("/.well-known/api-catalog", get(static_routes::api_catalog))
        .route(
            "/.well-known/oauth-protected-resource",
            get(static_routes::oauth_protected_resource),
        )
        .route("/quests/catalog", any(routes::quests_catalog))
        .route("/v1/models", get(catalog::list_openai_models))
        .route("/v1/models/{*model}", get(catalog::retrieve_openai_model))
        .route("/models/status", get(status::model_status))
        .route("/models/stats", get(status::model_stats))
        .route("/stats/{pipe}", get(status::public_stats))
        .route("/models", get(catalog::list_models))
        .route("/3d/models", get(catalog::list_models))
        .route("/image/models", get(catalog::list_models))
        .route("/video/models", get(catalog::list_models))
        .route("/text/models", get(catalog::list_models))
        .route("/audio/models", get(catalog::list_models))
        .route("/embeddings/models", get(catalog::list_models))
        .route("/mcp", get(mcp_discovery::list_servers))
        .route("/mcp/{serverId}", any(mcp_rpc::dispatch))
        .route(
            "/mcp/{serverId}/server-card",
            get(mcp_discovery::server_card),
        )
        .route(
            "/.well-known/mcp/server-card.json",
            get(mcp_discovery::default_server_card),
        )
        .route(
            "/.well-known/ai-catalog.json",
            get(mcp_discovery::ai_catalog),
        )
        .route("/ard.json", get(mcp_discovery::ard))
        .route("/.well-known/ard.json", get(mcp_discovery::ard))
        .route(
            "/.well-known/agent-skills/index.json",
            get(static_routes::agent_skills_index),
        )
        .route(
            "/.well-known/agent-skills/{name}/SKILL.md",
            get(static_routes::agent_skill),
        )
        .route("/alpha/decisions", post(decisions::create_decision))
        .route("/alpha/e2b", any(e2b::dispatch))
        .route("/alpha/e2b/{*path}", any(e2b::dispatch))
        .route("/v1/systemone", post(decisions::create_decision))
        .route("/v1/chat/completions", post(text::chat_completions))
        .route("/v1/responses", post(responses::create_response))
        .route("/v1/messages", post(messages::create_message))
        .route("/v1/embeddings", post(embeddings::create_embedding))
        .route("/v1/moderations", post(embeddings::create_moderation))
        .route("/v1/jobs/{id}", get(jobs::status))
        .route("/v1/jobs/{id}/result", get(jobs::result))
        .route("/image/{*prompt}", get(media::dispatch))
        .route("/video/{*prompt}", get(media::dispatch))
        .route("/3d/{*prompt}", any(media::dispatch))
        .route("/audio/{*text}", get(media::dispatch))
        .route("/v1/images/generations", post(media::dispatch))
        .route("/v1/images/edits", post(media::dispatch))
        .route("/v1/audio/speech", post(media::dispatch))
        .route("/v1/audio/speech/with-timestamps", post(media::dispatch))
        .route("/v1/audio/transcriptions", post(media::dispatch))
        .route("/v1/audio/voice-changer", post(media::dispatch))
        .route("/v1/audio/voice-isolator", post(media::dispatch))
        .route("/alpha/audio/stem-separation", post(media::dispatch))
        .route("/realtime", get(realtime::dispatch))
        .route("/v1/realtime", get(realtime::dispatch))
        .route("/text", post(text::text_content))
        .route("/text/{*prompt}", get(text::simple_text))
        .fallback(any(proxy::dispatch))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            middleware::gateway,
        ))
        .with_state(state)
}
