use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::Field;

pub use crate::domain::{ApiKeyType, CommunityEndpointType};
pub use crate::schema_runtime::{
    content_filter_results_to_event_params, price_to_event_params, usage_to_event_params,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventType {
    #[serde(rename = "generate.text")]
    GenerateText,
    #[serde(rename = "generate.image")]
    GenerateImage,
    #[serde(rename = "generate.audio")]
    GenerateAudio,
    #[serde(rename = "generate.embedding")]
    GenerateEmbedding,
    #[serde(rename = "generate.realtime")]
    GenerateRealtime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TinybirdEventType {
    #[serde(rename = "generate.text")]
    GenerateText,
    #[serde(rename = "generate.image")]
    GenerateImage,
    #[serde(rename = "generate.audio")]
    GenerateAudio,
    #[serde(rename = "generate.embedding")]
    GenerateEmbedding,
    #[serde(rename = "generate.realtime")]
    GenerateRealtime,
    #[serde(rename = "mcp.call")]
    McpCall,
    #[serde(rename = "sandbox.lease")]
    SandboxLease,
    #[serde(rename = "safety.scan")]
    SafetyScan,
}

impl From<EventType> for TinybirdEventType {
    fn from(value: EventType) -> Self {
        match value {
            EventType::GenerateText => Self::GenerateText,
            EventType::GenerateImage => Self::GenerateImage,
            EventType::GenerateAudio => Self::GenerateAudio,
            EventType::GenerateEmbedding => Self::GenerateEmbedding,
            EventType::GenerateRealtime => Self::GenerateRealtime,
        }
    }
}

/// Tinybird's event domain object. JavaScript `Date` values are represented by
/// their JSON ISO-8601 string representation; no runtime clock is required.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TinybirdEvent {
    pub id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_path: Option<String>,
    pub start_time: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_time: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_response_time: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_status: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    pub event_type: TinybirdEventType,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_hit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_key: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_tier: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_type: Option<ApiKeyType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_created_via: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_created_for_app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_created_for_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_created_by_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_origin_app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polli_client_version: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_meter_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_meter_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balances: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjustment_costs: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjustment_units: Option<BTreeMap<String, f64>>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip_subnet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip_hash: Option<String>,

    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub model_requested: Field<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_model_requested: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_endpoint_type: Option<CommunityEndpointType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_model: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_route: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_used: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_provider_used: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_used: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_final: Option<bool>,
    pub is_billed_usage: bool,

    pub token_price_prompt_text: f64,
    pub token_price_prompt_cached: f64,
    pub token_price_prompt_cache_write: f64,
    pub token_price_prompt_audio: f64,
    pub token_price_prompt_audio_seconds: f64,
    pub token_price_prompt_video_seconds: f64,
    pub token_price_prompt_image: f64,
    pub token_price_prompt_video: f64,
    pub token_price_completion_text: f64,
    pub token_price_completion_reasoning: f64,
    pub token_price_completion_audio: f64,
    pub token_price_completion_audio_seconds: f64,
    pub token_price_completion_image: f64,
    pub token_price_completion_video_seconds: f64,
    pub token_price_completion_video_tokens: f64,

    pub token_count_prompt_text: f64,
    pub token_count_prompt_audio: f64,
    pub token_count_prompt_cached: f64,
    pub token_count_prompt_cache_write: f64,
    pub token_count_prompt_image: f64,
    pub token_count_prompt_video: f64,
    pub token_count_completion_text: f64,
    pub token_count_completion_reasoning: f64,
    pub token_count_completion_audio: f64,
    pub token_count_completion_image: f64,
    pub token_count_completion_video_seconds: f64,
    pub token_count_completion_video_tokens: f64,
    pub token_count_prompt_audio_seconds: f64,
    pub token_count_prompt_video_seconds: f64,
    pub token_count_completion_audio_seconds: f64,

    pub total_cost: f64,
    pub total_price: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_price: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markup_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_model_reward_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_model_reward_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_model_reward_amount: Option<f64>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_hate_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_self_harm_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_sexual_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_violence_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_jailbreak_detected: Option<bool>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_hate_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_self_harm_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_sexual_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_violence_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_protected_material_code_detected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_protected_material_text_detected: Option<bool>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_status: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_response_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl TinybirdEvent {
    /// The event domain defaults an omitted `isFinal` flag to true.
    pub fn effective_is_final(&self) -> bool {
        self.is_final.unwrap_or(true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationEventPriceParams {
    pub token_price_prompt_text: f64,
    pub token_price_prompt_cached: f64,
    pub token_price_prompt_cache_write: f64,
    pub token_price_prompt_audio: f64,
    pub token_price_prompt_audio_seconds: f64,
    pub token_price_prompt_video_seconds: f64,
    pub token_price_prompt_image: f64,
    pub token_price_prompt_video: f64,
    pub token_price_completion_text: f64,
    pub token_price_completion_reasoning: f64,
    pub token_price_completion_audio: f64,
    pub token_price_completion_audio_seconds: f64,
    pub token_price_completion_image: f64,
    pub token_price_completion_video_seconds: f64,
    pub token_price_completion_video_tokens: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationEventUsageParams {
    pub token_count_prompt_text: f64,
    pub token_count_prompt_cached: f64,
    pub token_count_prompt_cache_write: f64,
    pub token_count_prompt_audio: f64,
    pub token_count_prompt_image: f64,
    pub token_count_prompt_video: f64,
    pub token_count_completion_text: f64,
    pub token_count_completion_reasoning: f64,
    pub token_count_completion_audio: f64,
    pub token_count_completion_image: f64,
    pub token_count_completion_video_seconds: f64,
    pub token_count_completion_video_tokens: f64,
    pub token_count_prompt_audio_seconds: f64,
    pub token_count_prompt_video_seconds: f64,
    pub token_count_completion_audio_seconds: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationEventContentFilterParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_hate_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_self_harm_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_sexual_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_violence_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_prompt_jailbreak_detected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_hate_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_self_harm_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_sexual_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_violence_severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_protected_material_text_detected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moderation_completion_protected_material_code_detected: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_type_names_keep_dots() {
        assert_eq!(
            serde_json::to_string(&TinybirdEventType::GenerateText).unwrap(),
            "\"generate.text\""
        );
        assert_eq!(
            serde_json::from_str::<TinybirdEventType>("\"mcp.call\"").unwrap(),
            TinybirdEventType::McpCall
        );
    }
}
