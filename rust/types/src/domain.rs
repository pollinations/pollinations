use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiKeyType {
    Secret,
    Publishable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommunityEndpointType {
    #[serde(rename = "proxy")]
    Proxy,
    #[serde(rename = "prompt_agent")]
    PromptAgent,
    #[serde(rename = "code_agent")]
    CodeAgent,
    #[serde(rename = "endpoint_agent")]
    EndpointAgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelCategory {
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "image")]
    Image,
    #[serde(rename = "audio")]
    Audio,
    #[serde(rename = "video")]
    Video,
    #[serde(rename = "3d")]
    ThreeD,
    #[serde(rename = "embedding")]
    Embedding,
    #[serde(rename = "realtime")]
    Realtime,
    #[serde(rename = "decision")]
    Decision,
    #[serde(rename = "safety")]
    Safety,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelInputModality {
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "image")]
    Image,
    #[serde(rename = "audio")]
    Audio,
    #[serde(rename = "video")]
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelOutputModality {
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "image")]
    Image,
    #[serde(rename = "audio")]
    Audio,
    #[serde(rename = "video")]
    Video,
    #[serde(rename = "embedding")]
    Embedding,
    #[serde(rename = "3d")]
    ThreeD,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VideoCapability {
    #[serde(rename = "start_frame")]
    StartFrame,
    #[serde(rename = "end_frame")]
    EndFrame,
    #[serde(rename = "keyframes")]
    Keyframes,
    #[serde(rename = "reference_images")]
    ReferenceImages,
    #[serde(rename = "reference_videos")]
    ReferenceVideos,
    #[serde(rename = "reference_audios")]
    ReferenceAudios,
    #[serde(rename = "audio_output")]
    AudioOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelCapability {
    #[serde(rename = "tool_calling")]
    ToolCalling,
    #[serde(rename = "reasoning")]
    Reasoning,
    #[serde(rename = "web_search")]
    WebSearch,
    #[serde(rename = "code_execution")]
    CodeExecution,
    #[serde(rename = "pollinations_models")]
    PollinationsModels,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VideoTaskType {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "reference")]
    Reference,
    #[serde(rename = "edit")]
    Edit,
    #[serde(rename = "extend")]
    Extend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AspectRatio {
    #[serde(rename = "16:9")]
    Ratio16x9,
    #[serde(rename = "4:3")]
    Ratio4x3,
    #[serde(rename = "1:1")]
    Ratio1x1,
    #[serde(rename = "3:4")]
    Ratio3x4,
    #[serde(rename = "9:16")]
    Ratio9x16,
    #[serde(rename = "21:9")]
    Ratio21x9,
    #[serde(rename = "9:21")]
    Ratio9x21,
    #[serde(rename = "2:1")]
    Ratio2x1,
    #[serde(rename = "adaptive")]
    Adaptive,
}
