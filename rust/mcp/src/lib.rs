pub mod audio;
pub mod dispatch;
pub mod embeddings;
pub mod gateway;
pub mod get_balance;
pub mod get_earnings;
pub mod get_profile;
pub mod get_usage;
mod handler_utils;
pub mod http;
pub mod http_transport;
pub mod key_writes;
pub mod list_keys;
pub mod list_mcp_servers;
pub mod list_models;
pub mod list_quests;
pub mod list_sites;
pub mod list_skills;
pub mod media;
pub mod model_status;
pub mod protocol;
pub mod rate_limit;
pub mod registry;
pub mod server;
pub mod site_writes;
pub mod streaming;
pub mod text;

pub use audio::{
    change_voice_definition, isolate_speech_definition, separate_stems_definition,
    transcribe_audio_definition, ChangeVoiceHandler, IsolateSpeechHandler, SeparateStemsHandler,
    TranscribeAudioHandler,
};
pub use dispatch::{AuthInfo, Dispatcher, RequestContext, ToolError, ToolHandler};
pub use embeddings::{create_embeddings_definition, CreateEmbeddingsHandler};
pub use gateway::{
    build_url, fetch_json_with_auth, fetch_media_link, fetch_response_with_auth, fetch_with_auth,
    parse_api_error, read_media_link, request_media, validate_api_base_url, GatewayAdapter,
    GatewayRequest, GatewayResponse, MediaLink, MediaRequestOutcome, DEFAULT_API_BASE_URL,
};
pub use get_balance::{get_balance_definition, GetBalanceHandler, BALANCE_NOTE};
pub use get_earnings::{get_earnings_definition, GetEarningsHandler};
pub use get_profile::{get_profile_definition, GetProfileHandler};
pub use get_usage::{get_usage_definition, GetUsageHandler};
pub use http::{read_bearer_token, HttpAdapter, HttpRequest, HttpResponse, StatelessHttp};
pub use http_transport::{LoopbackGatewayAdapter, LoopbackHttpAdapter, LoopbackNetworkAdapter};
pub use key_writes::{
    create_key_definition, revoke_key_definition, CreateKeyHandler, RevokeKeyHandler,
};
pub use list_keys::{list_keys_definition, ListKeysHandler};
pub use list_mcp_servers::{list_mcp_servers_definition, ListMcpServersHandler};
pub use list_models::{list_models_definition, ListModelsHandler};
pub use list_quests::{list_quests_definition, ListQuestsHandler};
pub use list_sites::{list_sites_definition, ListSitesHandler};
pub use list_skills::{list_skills_definition, ListSkillsHandler};
pub use media::{
    generate_3d_definition, generate_audio_definition, generate_image_definition,
    generate_video_definition, get_generation_job_definition, Generate3DHandler, Generate3dHandler,
    GenerateAudioHandler, GenerateImageHandler, GenerateVideoHandler, GetGenerationJobHandler,
};
pub use model_status::{get_model_status_definition, GetModelStatusHandler};
pub use protocol::{
    ContentBlock, JsonRpcError, JsonRpcRequest, JsonRpcResponse, ToolCallParams, ToolDefinition,
    ToolResult,
};
pub use rate_limit::{
    InMemoryRateLimitAdapter, InMemoryRateLimiter, MockRateLimiter, RateLimitAdapter,
    RateLimitDecision,
};
pub use registry::{
    validate_model, ModelInfo, ModelKind, ModelValidation, RegistryAdapter, RegistryRequest,
    RegistryView,
};
pub use server::{build_dispatcher, build_dispatcher_with_registry, build_server};
pub use site_writes::{
    delete_site_definition, deploy_site_definition, DeleteSiteHandler, DeploySiteHandler,
};
pub use streaming::{CancellationToken, SseDecoder, SseEvent, SseResponse, SseStreamItem};
pub use text::{generate_text_definition, GenerateTextHandler};

pub const SERVER_NAME: &str = "pollinations-mcp";
pub const SERVER_VERSION: &str = "2.5.1";
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
