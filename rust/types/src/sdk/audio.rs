use serde::{Deserialize, Serialize};

use crate::safety::SafeValue;
use crate::{require, Field, ValidationResult};

pub type AudioVoice = String;
pub type AudioModel = String;
pub type TranscriptionModel = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioResponseFormat {
    Mp3,
    Opus,
    Aac,
    Flac,
    Wav,
    Pcm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioSpeechResponseFormat {
    Mp3,
    Opus,
    Aac,
    Wav,
    Pcm,
}

pub type AudioTransformResponseFormat = AudioSpeechResponseFormat;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioGenerateOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<AudioVoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AudioModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe: Option<SafeValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<AudioResponseFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrumental: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_video: Option<String>,
}

impl AudioGenerateOptions {
    pub fn validate(&self) -> ValidationResult {
        crate::safety::validate_safe_value(self.safe.as_ref())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AudioSpeechOptions {
    #[serde(flatten)]
    pub base: AudioGenerateOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_audio: Option<String>,
}

impl AudioSpeechOptions {
    pub fn validate(&self) -> ValidationResult {
        self.base.validate()?;
        if let Some(speed) = self.speed {
            require((0.25..=4.0).contains(&speed), "speed must be 0.25-4")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSpeechWithTimestampsOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AudioModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<AudioVoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<AudioSpeechResponseFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeechAlignment {
    pub characters: Vec<String>,
    pub character_start_times_seconds: Vec<f64>,
    pub character_end_times_seconds: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeechWordTiming {
    pub word: String,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioSpeechWithTimestampsResponse {
    pub audio_base64: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub alignment: Field<SpeechAlignment>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub normalized_alignment: Field<SpeechAlignment>,
    pub words: Vec<SpeechWordTiming>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AudioTransformOperation {
    #[serde(rename = "voice-changer")]
    VoiceChanger,
    #[serde(rename = "voice-isolator")]
    VoiceIsolator,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTransformOptions {
    pub operation: AudioTransformOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AudioModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<AudioVoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<AudioTransformResponseFormat>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StemVariationId {
    #[serde(rename = "two_stems_v1")]
    TwoStemsV1,
    #[serde(rename = "six_stems_v1")]
    SixStemsV1,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StemSeparationOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AudioModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stem_variation_id: Option<StemVariationId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioBinaryResponse {
    pub buffer: Vec<u8>,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioResponse {
    pub transcript: String,
    pub data: String,
    pub id: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionResponseFormat {
    #[serde(rename = "json")]
    Json,
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "verbose_json")]
    VerboseJson,
    #[serde(rename = "srt")]
    Srt,
    #[serde(rename = "vtt")]
    Vtt,
    #[serde(rename = "diarized_json")]
    DiarizedJson,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<TranscriptionModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<TranscriptionResponseFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speakers_expected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
}

impl TranscribeOptions {
    pub fn validate(&self) -> ValidationResult {
        if let Some(speakers) = self.speakers_expected {
            require(speakers > 0, "speakersExpected must be positive")?;
        }
        if let Some(temperature) = self.temperature {
            require(
                (0.0..=1.0).contains(&temperature),
                "temperature must be 0-1",
            )?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptionResponse {
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionTask {
    #[serde(rename = "transcribe")]
    Transcribe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionDurationUsageType {
    #[serde(rename = "duration")]
    Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionTokensUsageType {
    #[serde(rename = "tokens")]
    Tokens,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptionDurationUsage {
    #[serde(rename = "type")]
    pub r#type: TranscriptionDurationUsageType,
    pub seconds: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptionInputTokenDetails {
    pub audio_tokens: u64,
    pub text_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptionTokensUsage {
    #[serde(rename = "type")]
    pub r#type: TranscriptionTokensUsageType,
    pub input_tokens: u64,
    pub input_token_details: TranscriptionInputTokenDetails,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TranscriptionUsage {
    Duration(TranscriptionDurationUsage),
    Tokens(TranscriptionTokensUsage),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptionSegmentType {
    #[serde(rename = "transcript.text.segment")]
    TranscriptTextSegment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptionSegment {
    #[serde(rename = "type")]
    pub r#type: TranscriptionSegmentType,
    pub id: String,
    pub speaker: String,
    pub text: String,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptionDiarizedResponse {
    pub text: String,
    pub task: TranscriptionTask,
    pub duration: f64,
    pub usage: TranscriptionUsage,
    pub segments: Vec<TranscriptionSegment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptionVerboseSegment {
    pub id: u64,
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptionVerboseResponse {
    pub text: String,
    pub task: String,
    pub language: String,
    pub duration: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<SpeechWordTiming>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<TranscriptionVerboseSegment>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_options_flatten_base_fields_and_validate_speed() {
        let options = AudioSpeechOptions {
            base: AudioGenerateOptions {
                voice: Some("alloy".into()),
                ..Default::default()
            },
            speed: Some(4.1),
            reference_audio: None,
        };
        assert!(options.validate().is_err());
        let json = serde_json::to_value(AudioSpeechOptions {
            speed: Some(1.0),
            ..options
        })
        .unwrap();
        assert_eq!(json["voice"], "alloy");
        assert_eq!(json["speed"], 1.0);
    }

    #[test]
    fn transcription_usage_is_tagged() {
        let usage: TranscriptionUsage =
            serde_json::from_str(r#"{"type":"duration","seconds":1.5}"#).unwrap();
        assert!(matches!(usage, TranscriptionUsage::Duration(_)));
        assert_eq!(serde_json::to_value(usage).unwrap()["type"], "duration");
    }
}
