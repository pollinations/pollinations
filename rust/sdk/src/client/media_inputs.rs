use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use pollinations_types::sdk::{
    ImageEditInput as WireImageEditInput, ImageEditSource as WireImageEditSource,
};

use super::*;
use crate::Result;

/// A native file part with the metadata that browser `Blob`/`File` objects
/// carried in the TypeScript SDK.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaFile {
    pub data: Vec<u8>,
    pub name: Option<String>,
    pub content_type: String,
}

impl MediaFile {
    pub fn new(
        data: impl Into<Vec<u8>>,
        name: impl Into<String>,
        content_type: impl Into<String>,
    ) -> Self {
        Self {
            data: data.into(),
            name: Some(name.into()),
            content_type: content_type.into(),
        }
    }

    pub fn unnamed(data: impl Into<Vec<u8>>, content_type: impl Into<String>) -> Self {
        Self {
            data: data.into(),
            name: None,
            content_type: content_type.into(),
        }
    }

    fn into_part(self, default_name: &str, default_content_type: &str) -> Result<Part> {
        let name = self
            .name
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| default_name.to_string());
        let content_type = if self.content_type.is_empty() {
            default_content_type
        } else {
            &self.content_type
        };
        Part::bytes(self.data)
            .file_name(name)
            .mime_str(content_type)
            .map_err(|_| invalid_input("Invalid file content type"))
    }
}

/// Binary response used by endpoints such as stem separation whose payload is
/// not necessarily audio.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryResponse {
    pub buffer: Vec<u8>,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageEditReference {
    Url(String),
    File(MediaFile),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageEditSourceList {
    One(ImageEditReference),
    Many(Vec<ImageEditReference>),
}

impl ImageEditSourceList {
    fn has_files(&self) -> bool {
        match self {
            Self::One(ImageEditReference::File(_)) => true,
            Self::One(ImageEditReference::Url(_)) => false,
            Self::Many(references) => references
                .iter()
                .any(|reference| matches!(reference, ImageEditReference::File(_))),
        }
    }

    fn into_references(self) -> Vec<ImageEditReference> {
        match self {
            Self::One(reference) => vec![reference],
            Self::Many(references) => references,
        }
    }
}

/// Native image-edit request. `From<ImageEditOptions>` is provided so the
/// existing wire contract remains accepted; new callers can use `MediaFile`
/// to preserve filenames and MIME types.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImageEditRequest {
    pub model: Option<String>,
    pub image: Option<ImageEditSourceList>,
}

impl From<ImageEditOptions> for ImageEditRequest {
    fn from(options: ImageEditOptions) -> Self {
        Self {
            model: options.model,
            image: options.image.map(|input| match input {
                WireImageEditInput::One(source) => {
                    ImageEditSourceList::One(convert_image_source(source))
                }
                WireImageEditInput::Many(sources) => ImageEditSourceList::Many(
                    sources.into_iter().map(convert_image_source).collect(),
                ),
            }),
        }
    }
}

fn convert_image_source(source: WireImageEditSource) -> ImageEditReference {
    match source {
        WireImageEditSource::Url(url) => ImageEditReference::Url(url),
        WireImageEditSource::Bytes(data) => {
            ImageEditReference::File(MediaFile::unnamed(data, "application/octet-stream"))
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptionResult {
    Text(TranscriptionResponse),
    Verbose(TranscriptionVerboseResponse),
    Diarized(TranscriptionDiarizedResponse),
}

impl TranscriptionResult {
    pub fn text(&self) -> &str {
        match self {
            Self::Text(response) => &response.text,
            Self::Verbose(response) => &response.text,
            Self::Diarized(response) => &response.text,
        }
    }
}

impl PollinationsClient {
    /// Edit an image using URL JSON or multipart file inputs.
    pub async fn image_edit<O>(&self, prompt: &str, options: O) -> Result<ImageResponse>
    where
        O: Into<ImageEditRequest>,
    {
        if prompt.is_empty() {
            return Err(invalid_input("Prompt is required and must be a string"));
        }
        let request = options.into();
        let has_files = request
            .image
            .as_ref()
            .is_some_and(ImageEditSourceList::has_files);
        let response = if has_files {
            let ImageEditRequest { model, image } = request;
            let mut form = Form::new().text("prompt", prompt.to_string());
            if let Some(model) = model {
                form = form.text("model", model);
            }
            if let Some(image) = image {
                for reference in image.into_references() {
                    form = match reference {
                        ImageEditReference::Url(url) => form.text("image", url),
                        ImageEditReference::File(file) => form.part(
                            "image",
                            file.into_part("upload", "application/octet-stream")?,
                        ),
                    };
                }
            }
            let request = self.request_builder(Method::POST, self.endpoint("/v1/images/edits"));
            self.send_multipart(request, form, self.image_timeout)
                .await?
        } else {
            let ImageEditRequest { model, image } = request;
            let mut body = Map::new();
            body.insert("prompt".to_string(), Value::String(prompt.to_string()));
            if let Some(model) = model {
                body.insert("model".to_string(), Value::String(model));
            }
            if let Some(image) = image {
                body.insert("image".to_string(), image_edit_json(image)?);
            }
            self.send_json(
                Method::POST,
                self.endpoint("/v1/images/edits"),
                Some(Value::Object(body)),
                self.image_timeout,
            )
            .await?
        };
        self.resolve_image_edit_response(response).await
    }

    async fn resolve_image_edit_response(&self, response: Response) -> Result<ImageResponse> {
        let bytes = response.bytes().await.map_err(transport_error)?;
        let value = parse_json_value(&bytes)?;
        let item = value
            .get("data")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .cloned()
            .ok_or_else(|| make_error("No image data in response", "NO_IMAGE", 500))?;
        let item: ImageItem = serde_json::from_value(item).map_err(|_| {
            invalid_response_status("Unexpected response format from image edit", 500)
        })?;
        self.resolve_image_item(item).await
    }

    /// Transcribe an audio file. The result variant is selected by
    /// `TranscribeOptions::response_format`.
    pub async fn transcribe(
        &self,
        audio: MediaFile,
        options: TranscribeOptions,
    ) -> Result<TranscriptionResult> {
        options.validate().map_err(validation_error)?;
        let response_format = options.response_format;
        let default_name = transcription_file_name(&audio.content_type);
        let default_content_type = if audio.content_type.is_empty() {
            "audio/mpeg".to_string()
        } else {
            audio.content_type.clone()
        };
        let part = audio.into_part(&default_name, &default_content_type)?;
        let mut form = Form::new().part("file", part);
        form = with_text_option(form, "model", options.model)?;
        form = with_text_option(form, "language", options.language)?;
        form = with_text_option(form, "response_format", response_format)?;
        form = with_text_option(form, "prompt", options.prompt)?;
        form = with_text_option(form, "temperature", options.temperature)?;
        form = with_text_option(form, "speakers_expected", options.speakers_expected)?;
        let request = self.request_builder(Method::POST, self.endpoint("/v1/audio/transcriptions"));
        let response = self
            .send_multipart(request, form, self.text_timeout)
            .await?;
        match response_format {
            Some(
                TranscriptionResponseFormat::Text
                | TranscriptionResponseFormat::Srt
                | TranscriptionResponseFormat::Vtt,
            ) => Ok(TranscriptionResult::Text(TranscriptionResponse {
                text: response_text(response).await?,
            })),
            Some(TranscriptionResponseFormat::VerboseJson) => {
                Ok(TranscriptionResult::Verbose(response_json(response).await?))
            }
            Some(TranscriptionResponseFormat::DiarizedJson) => Ok(TranscriptionResult::Diarized(
                response_json(response).await?,
            )),
            _ => Ok(TranscriptionResult::Text(response_json(response).await?)),
        }
    }

    /// Transform an uploaded audio file or isolate speech from it.
    pub async fn audio_transform(
        &self,
        audio: MediaFile,
        options: AudioTransformOptions,
    ) -> Result<AudioBinaryResponse> {
        let operation = match options.operation {
            AudioTransformOperation::VoiceChanger => "voice-changer",
            AudioTransformOperation::VoiceIsolator => "voice-isolator",
        };
        let part = audio.into_part("upload", "audio/mpeg")?;
        let mut form = Form::new().part("audio", part);
        form = with_text_option(form, "model", options.model)?;
        if options.operation == AudioTransformOperation::VoiceChanger {
            form = with_text_option(form, "voice", options.voice)?;
            form = with_text_option(form, "response_format", options.response_format)?;
        }
        let request = self.request_builder(
            Method::POST,
            self.endpoint(&format!("/v1/audio/{operation}")),
        );
        let response = self
            .send_multipart(request, form, self.text_timeout)
            .await?;
        let content_type = response_content_type(response.headers(), "audio/mpeg");
        let buffer = response.bytes().await.map_err(transport_error)?;
        Ok(AudioBinaryResponse {
            buffer: buffer.to_vec(),
            content_type,
        })
    }

    /// Separate an audio clip into the requested stem archive.
    pub async fn separate_stems(
        &self,
        file: MediaFile,
        options: StemSeparationOptions,
    ) -> Result<BinaryResponse> {
        let part = file.into_part("upload", "application/octet-stream")?;
        let mut form = Form::new().part("file", part);
        form = with_text_option(form, "model", options.model)?;
        form = with_text_option(form, "stem_variation_id", options.stem_variation_id)?;
        let request =
            self.request_builder(Method::POST, self.endpoint("/alpha/audio/stem-separation"));
        let response = self
            .send_multipart(request, form, self.text_timeout)
            .await?;
        let content_type = response_content_type(response.headers(), "application/zip");
        let buffer = response.bytes().await.map_err(transport_error)?;
        Ok(BinaryResponse {
            buffer: buffer.to_vec(),
            content_type,
        })
    }

    /// Generate speech with normalized character timings and derive word
    /// timings using the same whitespace rules as the TypeScript SDK.
    pub async fn audio_speech_with_timestamps(
        &self,
        text: &str,
        options: AudioSpeechWithTimestampsOptions,
    ) -> Result<AudioSpeechWithTimestampsResponse> {
        if text.is_empty() {
            return Err(invalid_input("Text is required and must be a string"));
        }
        let mut body = snake_object(&options)?;
        body.insert("input".to_string(), Value::String(text.to_string()));
        let response = self
            .send_json(
                Method::POST,
                self.endpoint("/v1/audio/speech/with-timestamps"),
                Some(Value::Object(body)),
                self.text_timeout,
            )
            .await?;
        let bytes = response.bytes().await.map_err(transport_error)?;
        let wire: TimestampedSpeechWire = serde_json::from_slice(&bytes)
            .map_err(|_| invalid_response("Invalid timestamped speech response"))?;
        let words = match &wire.normalized_alignment {
            Field::Value(alignment) => words_from_alignment(alignment)?,
            Field::Null | Field::Undefined => Vec::new(),
        };
        Ok(AudioSpeechWithTimestampsResponse {
            audio_base64: wire.audio_base64,
            alignment: wire.alignment,
            normalized_alignment: wire.normalized_alignment,
            words,
        })
    }
}

#[derive(Debug, Deserialize)]
struct TimestampedSpeechWire {
    audio_base64: String,
    #[serde(default)]
    alignment: Field<SpeechAlignment>,
    #[serde(default)]
    normalized_alignment: Field<SpeechAlignment>,
}

fn image_edit_json(image: ImageEditSourceList) -> Result<Value> {
    match image {
        ImageEditSourceList::One(ImageEditReference::Url(url)) => Ok(Value::String(url)),
        ImageEditSourceList::One(ImageEditReference::File(_)) => {
            Err(invalid_input("File images require multipart form data"))
        }
        ImageEditSourceList::Many(references) => {
            let images = references
                .into_iter()
                .map(|reference| match reference {
                    ImageEditReference::Url(url) => Ok(serde_json::json!({ "image_url": url })),
                    ImageEditReference::File(_) => {
                        Err(invalid_input("File images require multipart form data"))
                    }
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(Value::Array(images))
        }
    }
}

fn with_text_option<T: Serialize>(mut form: Form, name: &str, value: Option<T>) -> Result<Form> {
    if let Some(value) = value {
        let value =
            serde_json::to_value(value).map_err(|error| invalid_input(error.to_string()))?;
        form = form.text(name.to_string(), query_scalar(&value)?);
    }
    Ok(form)
}

fn transcription_file_name(content_type: &str) -> String {
    let mime = content_type.split(';').next().unwrap_or_default().trim();
    let subtype = mime.strip_prefix("audio/").unwrap_or_default();
    let subtype = subtype.strip_prefix("x-").unwrap_or(subtype);
    let extension = if subtype.is_empty() || subtype == "mpeg" {
        "mp3"
    } else {
        subtype
    };
    format!("audio.{extension}")
}

fn words_from_alignment(alignment: &SpeechAlignment) -> Result<Vec<SpeechWordTiming>> {
    let length = alignment.characters.len();
    if alignment.character_start_times_seconds.len() != length
        || alignment.character_end_times_seconds.len() != length
        || alignment
            .character_start_times_seconds
            .iter()
            .chain(&alignment.character_end_times_seconds)
            .any(|value| !value.is_finite())
    {
        return Err(invalid_response("Invalid timestamped speech response"));
    }
    let mut words: Vec<SpeechWordTiming> = Vec::new();
    let mut current: Option<usize> = None;
    for (index, character) in alignment.characters.iter().enumerate() {
        let start = alignment.character_start_times_seconds[index];
        let end = alignment.character_end_times_seconds[index];
        if character.chars().any(char::is_whitespace) {
            current = None;
            continue;
        }
        if let Some(word_index) = current {
            words[word_index].word.push_str(character);
            words[word_index].end = end;
        } else {
            words.push(SpeechWordTiming {
                word: character.clone(),
                start,
                end,
            });
            current = Some(words.len() - 1);
        }
    }
    Ok(words)
}
