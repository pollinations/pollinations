use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{js_len, validate_safe_field};
use crate::safety::SafeValue;
use crate::{require, Field, JsonObject, ValidationResult};

pub const DEFAULT_IMAGE_MODEL: &str = "black-forest-labs/flux.1-schnell";
pub const DEFAULT_IMAGE_EDIT_MODEL: &str = "openai/gpt-image-1-mini";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageQuality {
    Standard,
    Hd,
    Low,
    Medium,
    High,
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageResolution {
    #[serde(rename = "1k")]
    K1,
    #[serde(rename = "2k")]
    K2,
    #[serde(rename = "360p")]
    P360,
    #[serde(rename = "480p")]
    P480,
    #[serde(rename = "720p")]
    P720,
    #[serde(rename = "768p")]
    P768,
    #[serde(rename = "1080p")]
    P1080,
    #[serde(rename = "4k")]
    K4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageOutputFormat {
    Png,
    Webp,
    Gif,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageBackground {
    Auto,
    Opaque,
    Transparent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageAspectRatio {
    #[serde(rename = "16:9")]
    Ratio16x9,
    #[serde(rename = "9:16")]
    Ratio9x16,
    #[serde(rename = "1:1")]
    Ratio1x1,
    #[serde(rename = "4:3")]
    Ratio4x3,
    #[serde(rename = "3:4")]
    Ratio3x4,
    #[serde(rename = "3:2")]
    Ratio3x2,
    #[serde(rename = "2:3")]
    Ratio2x3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageResponseFormat {
    #[serde(rename = "url")]
    Url,
    #[serde(rename = "b64_json")]
    B64Json,
}

fn default_image_model() -> String {
    DEFAULT_IMAGE_MODEL.to_owned()
}

fn default_image_edit_model() -> String {
    DEFAULT_IMAGE_EDIT_MODEL.to_owned()
}

fn default_one() -> u64 {
    1
}

fn default_image_size() -> String {
    "1024x1024".to_owned()
}

fn default_image_quality() -> ImageQuality {
    ImageQuality::Medium
}

fn default_image_response_format() -> ImageResponseFormat {
    ImageResponseFormat::B64Json
}

fn valid_size_side(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 15
        && value.chars().all(|character| character.is_ascii_digit())
}

/// Matches the schema's `auto` or WIDTHxHEIGHT pattern, including its
/// whitespace and 15-digit-per-side limits.
pub fn is_valid_image_size(value: &str) -> bool {
    let value = value.trim();
    if value == "auto" {
        return true;
    }
    let Some(index) = value.find(|character| character == 'x' || character == 'X') else {
        return false;
    };
    let (width, remainder) = value.split_at(index);
    let height = &remainder[1..];
    valid_size_side(width.trim()) && valid_size_side(height.trim())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImageReference {
    String(String),
    Strings(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageEditPart {
    pub image_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImageEditReference {
    String(String),
    Parts(Vec<ImageEditPart>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateImageRequest {
    pub prompt: String,
    #[serde(default = "default_image_model")]
    pub model: String,
    #[serde(default = "default_one")]
    pub n: u64,
    #[serde(default = "default_image_size")]
    pub size: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<ImageAspectRatio>,
    #[serde(default = "default_image_quality")]
    pub quality: ImageQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<ImageOutputFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<ImageBackground>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub seed: Field<i64>,
    #[serde(default = "default_image_response_format")]
    pub response_format: ImageResponseFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub image: Field<ImageReference>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reference_images: Field<Value>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reference_videos: Field<Value>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub reference_audios: Field<Value>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub task_type: Field<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<ImageResolution>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub safe: Field<SafeValue>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl CreateImageRequest {
    pub fn validate(&self) -> ValidationResult {
        validate_prompt(&self.prompt)?;
        require(!self.model.is_empty(), "model must not be empty")?;
        require(self.n == 1, "n must be exactly 1")?;
        require(is_valid_image_size(&self.size), "invalid image size")?;
        if let Some(frame_count) = self.frame_count {
            require((2..=16).contains(&frame_count), "frame_count must be 2-16")?;
        }
        if let Some(duration) = self.frame_duration_ms {
            require(
                (20..=2000).contains(&duration),
                "frame_duration_ms must be 20-2000",
            )?;
        }
        if let Field::Value(seed) = &self.seed {
            require((-1..=2_147_483_647).contains(seed), "seed is out of range")?;
        }
        if matches!(&self.image, Field::Null) {
            return Err(crate::ValidationError::new(
                "image must be a string or string array when present",
            ));
        }
        for field in [
            &self.reference_images,
            &self.reference_videos,
            &self.reference_audios,
            &self.task_type,
        ] {
            require(
                field.is_undefined(),
                "reference fields are not accepted here",
            )?;
        }
        validate_safe_field(&self.safe)
    }
}

fn validate_prompt(prompt: &str) -> ValidationResult {
    let length = js_len(prompt);
    require(
        (1..=32_000).contains(&length),
        "prompt must contain 1-32000 characters",
    )
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateImageEditRequest {
    pub prompt: String,
    pub image: ImageEditReference,
    #[serde(default = "default_image_edit_model")]
    pub model: String,
    #[serde(default = "default_one")]
    pub n: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(default = "default_image_quality")]
    pub quality: ImageQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<ImageOutputFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<ImageBackground>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub seed: Field<i64>,
    #[serde(default = "default_image_response_format")]
    pub response_format: ImageResponseFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<ImageResolution>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub safe: Field<SafeValue>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

impl CreateImageEditRequest {
    pub fn validate(&self) -> ValidationResult {
        validate_prompt(&self.prompt)?;
        require(!self.model.is_empty(), "model must not be empty")?;
        require(self.n == 1, "n must be exactly 1")?;
        if let Some(size) = &self.size {
            require(is_valid_image_size(size), "invalid image size")?;
        }
        if let Some(frame_count) = self.frame_count {
            require((2..=16).contains(&frame_count), "frame_count must be 2-16")?;
        }
        if let Some(duration) = self.frame_duration_ms {
            require(
                (20..=2000).contains(&duration),
                "frame_duration_ms must be 20-2000",
            )?;
        }
        if let Field::Value(seed) = &self.seed {
            require((-1..=2_147_483_647).contains(seed), "seed is out of range")?;
        }
        validate_safe_field(&self.safe)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageData {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub b64_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revised_prompt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageInputTokensDetails {
    pub text_tokens: u64,
    pub image_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub input_tokens_details: ImageInputTokensDetails,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateImageResponse {
    pub created: i64,
    pub data: Vec<ImageData>,
    pub usage: ImageUsage,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_size_pattern_and_defaults_match_schema() {
        assert!(is_valid_image_size(" 1024 X 768 "));
        assert!(is_valid_image_size("auto"));
        assert!(!is_valid_image_size("1024"));
        assert!(!is_valid_image_size("1234567890123456x1"));
        let request: CreateImageRequest = serde_json::from_str(r#"{"prompt":"a cat"}"#).unwrap();
        assert_eq!(request.model, DEFAULT_IMAGE_MODEL);
        assert_eq!(request.size, "1024x1024");
        assert_eq!(request.n, 1);
        request.validate().unwrap();
    }

    #[test]
    fn forbidden_reference_fields_reject_even_null() {
        let request: CreateImageRequest =
            serde_json::from_str(r#"{"prompt":"x","reference_images":null}"#).unwrap();
        assert!(request.validate().is_err());
    }

    #[test]
    fn edit_model_has_its_own_default() {
        let request: CreateImageEditRequest =
            serde_json::from_str(r#"{"prompt":"edit","image":"https://example.com/a.png"}"#)
                .unwrap();
        assert_eq!(request.model, DEFAULT_IMAGE_EDIT_MODEL);
        request.validate().unwrap();
    }
}
