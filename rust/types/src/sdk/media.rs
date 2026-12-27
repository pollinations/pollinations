use serde::{Deserialize, Serialize};

use super::StringOrStrings;
use crate::{require, ValidationResult};

pub type ImageModel = String;
pub type VideoModel = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageQuality {
    Low,
    Medium,
    High,
    Hd,
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageReasoningMode {
    Fast,
    Balanced,
    Pro,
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
pub enum Model3dResolution {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Reasoning {
    Bool(bool),
    Mode(ImageReasoningMode),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerateOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ImageModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<ImageQuality>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<ImageOutputFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_duration_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_image: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transparent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guidance_scale: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<Reasoning>,
}

impl ImageGenerateOptions {
    pub fn validate(&self) -> ValidationResult {
        if let Some(scale) = self.guidance_scale {
            require((1.0..=20.0).contains(&scale), "guidanceScale must be 1-20")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImageEditSource {
    Url(String),
    Bytes(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ImageEditInput {
    One(ImageEditSource),
    Many(Vec<ImageEditSource>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEditOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ImageModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageEditInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageResponse {
    pub buffer: Vec<u8>,
    pub content_type: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaJobResult {
    pub buffer: Vec<u8>,
    pub content_type: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaJobSubmissionStatus {
    Pending,
    Succeeded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MediaJobSucceededStatus {
    #[serde(rename = "succeeded")]
    Succeeded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaJobPendingSubmission {
    pub id: String,
    pub status: MediaJobSubmissionStatus,
    pub status_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaJobCompletedSubmission {
    pub status: MediaJobSucceededStatus,
    pub result: MediaJobResult,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MediaJobSubmission {
    Pending(MediaJobPendingSubmission),
    Completed(MediaJobCompletedSubmission),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaJobStatusValue {
    Pending,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaJobError {
    pub http_status: u16,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaJobStatus {
    pub id: String,
    pub status: MediaJobStatusValue,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<MediaJobError>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoGenerateOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<VideoModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_image: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_images: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_videos: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audios: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoResponse {
    pub buffer: Vec<u8>,
    pub content_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model3dGenerateOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_image: Option<StringOrStrings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Model3dResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model3dResponse {
    pub buffer: Vec<u8>,
    pub content_type: String,
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageV1ResponseFormat {
    #[serde(rename = "url")]
    Url,
    #[serde(rename = "b64_json")]
    B64Json,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerateV1Options {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ImageModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<ImageV1ResponseFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<Reasoning>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<ImageQuality>,
}

impl ImageGenerateV1Options {
    pub fn validate(&self) -> ValidationResult {
        if let Some(size) = &self.size {
            let trimmed = size.trim();
            let valid = trimmed == "auto"
                || trimmed
                    .split_once(['x', 'X'])
                    .map(|(width, height)| {
                        !width.trim().is_empty()
                            && !height.trim().is_empty()
                            && width.trim().chars().all(|c| c.is_ascii_digit())
                            && height.trim().chars().all(|c| c.is_ascii_digit())
                            && width.trim().len() <= 15
                            && height.trim().len() <= 15
                    })
                    .unwrap_or(false);
            require(valid, "size must be `auto` or WIDTHxHEIGHT")?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_options_use_native_camel_case_and_reasoning_union() {
        let options = ImageGenerateOptions {
            reasoning: Some(Reasoning::Bool(true)),
            guidance_scale: Some(20.0),
            ..Default::default()
        };
        options.validate().unwrap();
        let json = serde_json::to_value(options).unwrap();
        assert_eq!(json["reasoning"], true);
        assert!(json.get("outputFormat").is_none());
    }

    #[test]
    fn media_job_submission_distinguishes_id_and_result_forms() {
        let pending: MediaJobSubmission =
            serde_json::from_str(r#"{"id":"job","status":"pending","status_url":"/job"}"#).unwrap();
        assert!(matches!(pending, MediaJobSubmission::Pending(_)));
        let completed: MediaJobSubmission = serde_json::from_str(
            r#"{"status":"succeeded","result":{"buffer":[1,2],"contentType":"image/png"}}"#,
        )
        .unwrap();
        assert!(matches!(completed, MediaJobSubmission::Completed(_)));
    }
}
