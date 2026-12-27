use std::path::Path;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pollinations_types::{sdk::*, Field};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageResponseExt {
    pub buffer: Vec<u8>,
    pub content_type: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoResponseExt {
    pub buffer: Vec<u8>,
    pub content_type: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioResponseExt {
    pub buffer: Vec<u8>,
    pub content_type: String,
}

macro_rules! impl_binary_extras {
    ($type:ty) => {
        impl $type {
            pub fn to_base64(&self) -> String {
                BASE64.encode(&self.buffer)
            }

            pub fn to_data_url(&self) -> String {
                format!("data:{};base64,{}", self.content_type, self.to_base64())
            }

            pub async fn save_to_file(&self, path: impl AsRef<Path>) -> std::io::Result<()> {
                tokio::fs::write(path, &self.buffer).await
            }
        }
    };
}

impl_binary_extras!(ImageResponseExt);
impl_binary_extras!(VideoResponseExt);
impl_binary_extras!(AudioResponseExt);

pub fn wrap_image_response(response: ImageResponse) -> ImageResponseExt {
    ImageResponseExt {
        buffer: response.buffer,
        content_type: response.content_type,
        url: response.url,
    }
}

pub fn wrap_video_response(response: VideoResponse) -> VideoResponseExt {
    VideoResponseExt {
        buffer: response.buffer,
        content_type: response.content_type,
        url: response.url,
    }
}

pub fn wrap_audio_response(response: AudioBinaryResponse) -> AudioResponseExt {
    AudioResponseExt {
        buffer: response.buffer,
        content_type: response.content_type,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatTokenUsage {
    pub input: u64,
    pub output: u64,
    pub total: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChatResponseExt {
    pub response: ChatResponse,
    pub text: String,
    pub tokens: ChatTokenUsage,
    pub actual_model: String,
    pub request_id: String,
}

impl std::ops::Deref for ChatResponseExt {
    type Target = ChatResponse;

    fn deref(&self) -> &Self::Target {
        &self.response
    }
}

pub fn wrap_chat_response(response: ChatResponse) -> ChatResponseExt {
    let text = response
        .choices
        .first()
        .and_then(|choice| {
            nonempty_field(&choice.message.content)
                .or_else(|| nonempty_field(&choice.message.refusal))
        })
        .unwrap_or_default()
        .to_string();
    let tokens = response
        .usage
        .as_ref()
        .map(|usage| ChatTokenUsage {
            input: usage.prompt_tokens,
            output: usage.completion_tokens,
            total: usage.total_tokens,
            cached: usage
                .prompt_tokens_details
                .as_ref()
                .and_then(|details| details.cached_tokens),
            reasoning: usage
                .completion_tokens_details
                .as_ref()
                .and_then(|details| details.reasoning_tokens),
        })
        .unwrap_or_default();
    let actual_model = response.model.clone();
    let request_id = response.id.clone();
    ChatResponseExt {
        response,
        text,
        tokens,
        actual_model,
        request_id,
    }
}

fn nonempty_field(field: &Field<String>) -> Option<&str> {
    match field {
        Field::Value(value) if !value.is_empty() => Some(value.as_str()),
        _ => None,
    }
}
