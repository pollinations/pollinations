use std::sync::Arc;

use crate::audio::{
    change_voice_definition, isolate_speech_definition, separate_stems_definition,
    transcribe_audio_definition, ChangeVoiceHandler, IsolateSpeechHandler, SeparateStemsHandler,
    TranscribeAudioHandler,
};
use crate::dispatch::Dispatcher;
use crate::embeddings::{create_embeddings_definition, CreateEmbeddingsHandler};
use crate::gateway::GatewayAdapter;
use crate::get_balance::{get_balance_definition, GetBalanceHandler};
use crate::get_earnings::{get_earnings_definition, GetEarningsHandler};
use crate::get_profile::{get_profile_definition, GetProfileHandler};
use crate::get_usage::{get_usage_definition, GetUsageHandler};
use crate::list_keys::{list_keys_definition, ListKeysHandler};
use crate::list_mcp_servers::{list_mcp_servers_definition, ListMcpServersHandler};
use crate::list_models::{list_models_definition, ListModelsHandler};
use crate::list_quests::{list_quests_definition, ListQuestsHandler};
use crate::list_sites::{list_sites_definition, ListSitesHandler};
use crate::list_skills::{list_skills_definition, ListSkillsHandler};
use crate::media::{
    generate_3d_definition, generate_audio_definition, generate_image_definition,
    generate_video_definition, get_generation_job_definition, Generate3DHandler,
    GenerateAudioHandler, GenerateImageHandler, GenerateVideoHandler, GetGenerationJobHandler,
};
use crate::model_status::{get_model_status_definition, GetModelStatusHandler};
use crate::registry::RegistryAdapter;
use crate::site_writes::{
    delete_site_definition, deploy_site_definition, DeleteSiteHandler, DeploySiteHandler,
};
use crate::text::{generate_text_definition, GenerateTextHandler};

pub fn build_dispatcher(
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: impl Into<String>,
) -> Dispatcher {
    build_dispatcher_inner(gateway, None, api_base_url.into())
}

pub fn build_dispatcher_with_registry(
    gateway: Arc<dyn GatewayAdapter>,
    registry: Arc<dyn RegistryAdapter>,
    api_base_url: impl Into<String>,
) -> Dispatcher {
    build_dispatcher_inner(gateway, Some(registry), api_base_url.into())
}

/// Alias for callers that think of the dispatcher as the MCP server factory.
pub fn build_server(
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: impl Into<String>,
) -> Dispatcher {
    build_dispatcher(gateway, api_base_url)
}

fn build_dispatcher_inner(
    gateway: Arc<dyn GatewayAdapter>,
    registry: Option<Arc<dyn RegistryAdapter>>,
    api_base_url: String,
) -> Dispatcher {
    let mut dispatcher = Dispatcher::new();
    macro_rules! register {
        ($definition:expr, $handler:expr) => {
            dispatcher
                .register($definition, $handler)
                .expect("static MCP tool names are unique")
        };
    }
    macro_rules! gateway_handler {
        ($definition:expr, $handler:ident) => {
            register!(
                $definition,
                $handler::new(Arc::clone(&gateway), api_base_url.clone())
            )
        };
    }
    macro_rules! validated_handler {
        ($definition:expr, $handler:ident) => {{
            let handler = $handler::new(Arc::clone(&gateway), api_base_url.clone());
            let handler = match &registry {
                Some(registry) => handler.with_registry(Arc::clone(registry)),
                None => handler,
            };
            register!($definition, handler);
        }};
    }

    validated_handler!(generate_image_definition(), GenerateImageHandler);
    validated_handler!(generate_text_definition(), GenerateTextHandler);
    validated_handler!(generate_video_definition(), GenerateVideoHandler);
    gateway_handler!(generate_audio_definition(), GenerateAudioHandler);
    gateway_handler!(transcribe_audio_definition(), TranscribeAudioHandler);
    gateway_handler!(isolate_speech_definition(), IsolateSpeechHandler);
    gateway_handler!(change_voice_definition(), ChangeVoiceHandler);
    gateway_handler!(separate_stems_definition(), SeparateStemsHandler);
    validated_handler!(generate_3d_definition(), Generate3DHandler);
    gateway_handler!(get_generation_job_definition(), GetGenerationJobHandler);
    validated_handler!(create_embeddings_definition(), CreateEmbeddingsHandler);
    gateway_handler!(list_models_definition(), ListModelsHandler);
    gateway_handler!(get_model_status_definition(), GetModelStatusHandler);
    gateway_handler!(list_mcp_servers_definition(), ListMcpServersHandler);
    gateway_handler!(list_skills_definition(), ListSkillsHandler);
    gateway_handler!(get_balance_definition(), GetBalanceHandler);
    gateway_handler!(get_usage_definition(), GetUsageHandler);
    gateway_handler!(get_earnings_definition(), GetEarningsHandler);
    gateway_handler!(list_quests_definition(), ListQuestsHandler);
    gateway_handler!(get_profile_definition(), GetProfileHandler);
    gateway_handler!(list_keys_definition(), ListKeysHandler);
    gateway_handler!(list_sites_definition(), ListSitesHandler);
    gateway_handler!(deploy_site_definition(), DeploySiteHandler);
    gateway_handler!(delete_site_definition(), DeleteSiteHandler);
    dispatcher
}
