use std::{
    pin::Pin,
    time::{Duration, SystemTime},
};

use async_stream::try_stream;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{Stream, StreamExt};
use pollinations_types::{sdk::*, Field};
use reqwest::{
    header::{HeaderMap, AUTHORIZATION, CONTENT_TYPE, LINK, RETRY_AFTER},
    Method, RequestBuilder, Response, StatusCode,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{sse::SseDecoder, Result};

const DEFAULT_MEDIA_BASE_URL: &str = "https://media.pollinations.ai";
const DEFAULT_AUTH_BASE_URL: &str = "https://enter.pollinations.ai";

mod catalog;
mod media_inputs;
mod oauth;

pub use catalog::{fetch_model_catalog, FetchModelCatalogOptions, ModelCatalog};
pub use media_inputs::{
    BinaryResponse, ImageEditReference, ImageEditRequest, ImageEditSourceList, MediaFile,
    TranscriptionResult,
};
pub use oauth::{
    authorize_device, authorize_device_with_base_url, authorize_url, DeviceAuthorizationHandle,
    DevicePoll,
};

/// A boxed, sendable stream of SDK results.
pub type SdkStream<T> = Pin<Box<dyn Stream<Item = Result<T>> + Send + 'static>>;

/// Backwards-compatible short name for the native client.
pub type Pollinations = PollinationsClient;

/// Native asynchronous Pollinations HTTP client.
#[derive(Clone)]
pub struct PollinationsClient {
    api_key: String,
    base_url: String,
    media_base_url: String,
    auth_base_url: String,
    http: reqwest::Client,
    text_timeout: Duration,
    image_timeout: Duration,
    video_timeout: Duration,
}

impl PollinationsClient {
    /// Build a client from the shared SDK configuration. The API key is
    /// explicit; this crate does not read credentials from the environment.
    pub fn new(config: PollinationsConfig) -> Result<Self> {
        let PollinationsConfig {
            api_key,
            base_url,
            timeout,
            text_timeout,
            image_timeout,
            video_timeout,
        } = config;
        let api_key = api_key
            .filter(|key| !key.is_empty())
            .ok_or_else(|| make_error("API key is required", "API_KEY", 401))?;
        let default_timeout = timeout.unwrap_or(DEFAULT_TIMEOUT_MS);
        let text_timeout = text_timeout.unwrap_or(default_timeout);
        let image_timeout = image_timeout.unwrap_or_else(|| {
            if timeout.is_some() {
                default_timeout
            } else {
                DEFAULT_IMAGE_TIMEOUT_MS
            }
        });
        let video_timeout = video_timeout.unwrap_or_else(|| {
            if timeout.is_some() {
                default_timeout
            } else {
                DEFAULT_VIDEO_TIMEOUT_MS
            }
        });
        let http = reqwest::Client::builder()
            .build()
            .map_err(transport_error)?;
        Ok(Self {
            api_key,
            base_url: normalize_base_url(base_url.unwrap_or_else(|| DEFAULT_BASE_URL.to_string())),
            media_base_url: DEFAULT_MEDIA_BASE_URL.to_string(),
            auth_base_url: DEFAULT_AUTH_BASE_URL.to_string(),
            http,
            text_timeout: Duration::from_millis(text_timeout),
            image_timeout: Duration::from_millis(image_timeout),
            video_timeout: Duration::from_millis(video_timeout),
        })
    }

    /// Construct a client with the default production URL. No request is made
    /// until one of the async methods is awaited.
    pub fn with_api_key(api_key: impl Into<String>) -> Result<Self> {
        Self::new(PollinationsConfig {
            api_key: Some(api_key.into()),
            ..Default::default()
        })
    }

    /// Override the generation/account base URL, primarily for a reverse proxy
    /// or a local mock server.
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = normalize_base_url(base_url.into());
        self
    }

    /// Override the media upload host without changing generation requests.
    pub fn with_media_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.media_base_url = normalize_base_url(base_url.into());
        self
    }

    /// Override the authentication host used by `user_info`.
    pub fn with_auth_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.auth_base_url = normalize_base_url(base_url.into());
        self
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn endpoint(&self, path: &str) -> String {
        endpoint_on(&self.base_url, path)
    }

    fn media_endpoint(&self, path: &str) -> String {
        endpoint_on(&self.media_base_url, path)
    }

    fn auth_endpoint(&self, path: &str) -> String {
        endpoint_on(&self.auth_base_url, path)
    }

    fn request_builder(&self, method: Method, url: String) -> RequestBuilder {
        self.http
            .request(method, url)
            .header(AUTHORIZATION, format!("Bearer {}", self.api_key))
    }

    fn json_request_builder(
        &self,
        method: Method,
        url: String,
        body: Option<Value>,
    ) -> Result<RequestBuilder> {
        let mut request = self.request_builder(method, url);
        if let Some(body) = body {
            let bytes =
                serde_json::to_vec(&body).map_err(|error| invalid_input(error.to_string()))?;
            request = request.header(CONTENT_TYPE, "application/json").body(bytes);
        }
        Ok(request)
    }

    async fn send(&self, request: RequestBuilder, timeout: Duration) -> Result<Response> {
        let response = request
            .timeout(timeout)
            .send()
            .await
            .map_err(transport_error)?;
        ensure_success(response).await
    }

    /// Apply the timeout to response headers only. The returned body stream
    /// remains alive for long-running generations, as in the TypeScript SDK.
    async fn send_stream(&self, request: RequestBuilder, timeout: Duration) -> Result<Response> {
        let response = tokio::time::timeout(timeout, request.send())
            .await
            .map_err(|_| timeout_error(timeout))?
            .map_err(transport_error)?;
        ensure_success(response).await
    }

    async fn send_json(
        &self,
        method: Method,
        url: String,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Response> {
        let request = self.json_request_builder(method, url, body)?;
        self.send(request, timeout).await
    }

    async fn send_multipart(
        &self,
        request: RequestBuilder,
        form: reqwest::multipart::Form,
        timeout: Duration,
    ) -> Result<Response> {
        self.send(request.multipart(form), timeout).await
    }

    async fn get_json<T: DeserializeOwned>(&self, url: String) -> Result<T> {
        let response = self
            .send_json(Method::GET, url, None, self.text_timeout)
            .await?;
        response_json(response).await
    }

    async fn post_json<T: DeserializeOwned>(&self, url: String, body: Value) -> Result<T> {
        let response = self
            .send_json(Method::POST, url, Some(body), self.text_timeout)
            .await?;
        response_json(response).await
    }

    async fn get_text(&self, url: String) -> Result<String> {
        let response = self
            .send_json(Method::GET, url, None, self.text_timeout)
            .await?;
        response_text(response).await
    }

    // -------------------------------------------------------------------------
    // Text and chat completions
    // -------------------------------------------------------------------------

    pub async fn text(&self, prompt: &str, options: TextGenerateOptions) -> Result<String> {
        let (messages, chat_options) = build_text_request(prompt, &options)?;
        let response = self.chat(messages, chat_options).await?;
        let Some(choice) = response.choices.first() else {
            return Ok(String::new());
        };
        let content = field_string(&choice.message.content).filter(|value| !value.is_empty());
        let refusal = field_string(&choice.message.refusal).filter(|value| !value.is_empty());
        Ok(content.or(refusal).unwrap_or_default().to_string())
    }

    pub async fn text_stream(
        &self,
        prompt: &str,
        options: TextGenerateOptions,
    ) -> Result<SdkStream<String>> {
        let (messages, chat_options) = build_text_request(prompt, &options)?;
        let chunks = self.chat_stream(messages, chat_options).await?;
        Ok(Box::pin(try_stream! {
            let mut chunks = chunks;
            while let Some(item) = chunks.next().await {
                let chunk = item?;
                if let Some(choice) = chunk.choices.first() {
                    for value in [&choice.delta.content, &choice.delta.refusal] {
                        if let Field::Value(text) = value {
                            if !text.is_empty() {
                                yield text.clone();
                            }
                        }
                    }
                }
            }
        }))
    }

    pub async fn chat(&self, messages: Vec<Message>, options: ChatOptions) -> Result<ChatResponse> {
        if messages.is_empty() {
            return Err(invalid_input(
                "Messages array is required and cannot be empty",
            ));
        }
        let body = build_chat_body(&messages, &options, false)?;
        let response = self
            .send_json(
                Method::POST,
                self.endpoint("/v1/chat/completions"),
                Some(body),
                self.text_timeout,
            )
            .await?;
        let bytes = response.bytes().await.map_err(transport_error)?;
        let value = parse_json_value(&bytes)?;
        if !value.is_object() {
            return Err(invalid_response("Invalid chat completion response"));
        }
        if let Some(error) = chat_completion_error(&value) {
            return Err(error);
        }
        serde_json::from_value(value)
            .map_err(|_| invalid_response("Invalid chat completion response"))
    }

    pub async fn chat_stream(
        &self,
        messages: Vec<Message>,
        options: ChatOptions,
    ) -> Result<SdkStream<ChatStreamChunk>> {
        if messages.is_empty() {
            return Err(invalid_input(
                "Messages array is required and cannot be empty",
            ));
        }
        let body = build_chat_body(&messages, &options, true)?;
        let request = self.json_request_builder(
            Method::POST,
            self.endpoint("/v1/chat/completions"),
            Some(body),
        )?;
        let response = self.send_stream(request, self.text_timeout).await?;
        let mut events = event_stream(response);
        Ok(Box::pin(try_stream! {
            let mut completed = false;
            let mut done = false;
            while let Some(item) = events.next().await {
                let data = item?;
                if data.trim() == "[DONE]" {
                    done = true;
                    break;
                }
                let (chunk, finished) = parse_chat_stream_data(&data)?;
                completed |= finished;
                yield chunk;
            }
            if !completed && !done {
                Err(make_error(
                    "Chat completion stream closed before completion",
                    "INCOMPLETE_STREAM",
                    502,
                ))?;
            }
        }))
    }

    // -------------------------------------------------------------------------
    // Responses API and native event streaming
    // -------------------------------------------------------------------------

    pub async fn responses(&self, options: ResponsesOptions) -> Result<ResponsesResult> {
        let body = build_responses_body(&options, false)?;
        let response = self
            .send_json(
                Method::POST,
                self.endpoint("/v1/responses"),
                Some(body),
                self.text_timeout,
            )
            .await?;
        let bytes = response.bytes().await.map_err(transport_error)?;
        let value = parse_json_value(&bytes)?;
        if !value.is_object() {
            return Err(invalid_response("Invalid Responses response"));
        }
        if value.get("status").and_then(Value::as_str) == Some("failed") {
            return Err(responses_error(value.get("error")));
        }
        serde_json::from_value(value).map_err(|_| invalid_response("Invalid Responses response"))
    }

    pub async fn responses_stream(
        &self,
        options: ResponsesOptions,
    ) -> Result<SdkStream<ResponsesEvent>> {
        let body = build_responses_body(&options, true)?;
        let request =
            self.json_request_builder(Method::POST, self.endpoint("/v1/responses"), Some(body))?;
        let response = self.send_stream(request, self.text_timeout).await?;
        let mut events = event_stream(response);
        Ok(Box::pin(try_stream! {
            let mut failure = None;
            let mut completed = false;
            while let Some(item) = events.next().await {
                let data = item?;
                if data.trim() == "[DONE]" {
                    break;
                }
                let (event, event_type, value) = parse_responses_event(&data)?;
                match event_type.as_str() {
                    "error" => {
                        failure = Some(responses_error(
                            value.get("error").or(Some(&value)),
                        ));
                    }
                    "response.failed" => {
                        if failure.is_none() {
                            failure = Some(responses_error(
                                value.get("response").and_then(|response| response.get("error")),
                            ));
                        }
                    }
                    _ => {}
                }
                let is_complete = matches!(event_type.as_str(), "response.completed" | "response.incomplete");
                let is_failed = event_type == "response.failed";
                yield event;
                if is_complete {
                    completed = true;
                    break;
                }
                if is_failed {
                    break;
                }
            }
            if !completed {
                if let Some(error) = failure {
                    Err(error)?;
                } else {
                    Err(make_error(
                        "Responses stream closed before completion",
                        "INCOMPLETE_STREAM",
                        502,
                    ))?;
                }
            }
        }))
    }

    // -------------------------------------------------------------------------
    // Image, video, audio, and 3D generation
    // -------------------------------------------------------------------------

    pub async fn image(
        &self,
        prompt: &str,
        options: ImageGenerateOptions,
    ) -> Result<ImageResponse> {
        options.validate().map_err(validation_error)?;
        let url = self.build_media_url(MediaKind::Image, prompt, &options)?;
        let (buffer, content_type, stored_url) = self
            .fetch_binary(url, self.image_timeout, "image/jpeg")
            .await?;
        Ok(ImageResponse {
            buffer,
            content_type,
            url: stored_url.unwrap_or_default(),
        })
    }

    pub async fn image_url(&self, prompt: &str, options: ImageGenerateOptions) -> Result<String> {
        options.validate().map_err(validation_error)?;
        let url = self.build_media_url(MediaKind::Image, prompt, &options)?;
        let response = self
            .send_json(Method::GET, url, None, self.image_timeout)
            .await?;
        enclosure_url(response.headers()).ok_or_else(|| {
            make_error(
                "Image response did not include a stored media URL (rel=\"enclosure\" Link header)",
                "NO_IMAGE_URL",
                502,
            )
        })
    }

    pub async fn image_generate(
        &self,
        prompt: &str,
        options: ImageGenerateV1Options,
    ) -> Result<ImageResponse> {
        if prompt.is_empty() {
            return Err(invalid_input("Prompt is required and must be a string"));
        }
        options.validate().map_err(validation_error)?;
        let mut body = snake_object(&options)?;
        let size = options
            .size
            .clone()
            .or_else(|| match (options.width, options.height) {
                (Some(width), Some(height)) => Some(format!("{width}x{height}")),
                _ => None,
            });
        body.remove("width");
        body.remove("height");
        if let Some(size) = size {
            body.insert("size".to_string(), Value::String(size));
        }
        body.insert("prompt".to_string(), Value::String(prompt.to_string()));
        let response = self
            .send_json(
                Method::POST,
                self.endpoint("/v1/images/generations"),
                Some(Value::Object(body)),
                self.image_timeout,
            )
            .await?;
        let bytes = response.bytes().await.map_err(transport_error)?;
        let value = parse_json_value(&bytes)?;
        let item = value
            .get("data")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .cloned()
            .ok_or_else(|| make_error("No image data in response", "NO_IMAGE", 500))?;
        let item: ImageItem = serde_json::from_value(item)
            .map_err(|_| invalid_response_status("Unexpected image item shape in response", 500))?;
        self.resolve_image_item(item).await
    }

    pub async fn video(
        &self,
        prompt: &str,
        options: VideoGenerateOptions,
    ) -> Result<VideoResponse> {
        let url = self.build_media_url(MediaKind::Video, prompt, &options)?;
        let (buffer, content_type, stored_url) = self
            .fetch_binary(url, self.video_timeout, "video/mp4")
            .await?;
        Ok(VideoResponse {
            buffer,
            content_type,
            url: stored_url,
        })
    }

    pub async fn video_url(&self, prompt: &str, options: VideoGenerateOptions) -> Result<String> {
        let url = self.build_media_url(MediaKind::Video, prompt, &options)?;
        let response = self
            .send_json(Method::GET, url, None, self.video_timeout)
            .await?;
        enclosure_url(response.headers()).ok_or_else(|| {
            make_error(
                "Video response did not include a stored media URL (rel=\"enclosure\" Link header)",
                "NO_VIDEO_URL",
                502,
            )
        })
    }

    pub async fn audio(
        &self,
        text: &str,
        options: AudioGenerateOptions,
    ) -> Result<AudioBinaryResponse> {
        options.validate().map_err(validation_error)?;
        let url = self.build_media_url(MediaKind::Audio, text, &options)?;
        let (buffer, content_type, _) = self
            .fetch_binary(url, self.text_timeout, "audio/mpeg")
            .await?;
        Ok(AudioBinaryResponse {
            buffer,
            content_type,
        })
    }

    pub async fn audio_speech(
        &self,
        text: &str,
        options: AudioSpeechOptions,
    ) -> Result<AudioBinaryResponse> {
        if text.is_empty() {
            return Err(invalid_input("Text is required and must be a string"));
        }
        options.validate().map_err(validation_error)?;
        let mut body = snake_object(&options)?;
        body.insert("input".to_string(), Value::String(text.to_string()));
        let response = self
            .send_json(
                Method::POST,
                self.endpoint("/v1/audio/speech"),
                Some(Value::Object(body)),
                self.text_timeout,
            )
            .await?;
        let content_type = response_content_type(response.headers(), "audio/mpeg");
        let buffer = response.bytes().await.map_err(transport_error)?;
        Ok(AudioBinaryResponse {
            buffer: buffer.to_vec(),
            content_type,
        })
    }

    pub async fn model3d(
        &self,
        prompt: &str,
        options: Model3dGenerateOptions,
    ) -> Result<Model3dResponse> {
        let url = self.build_media_url(MediaKind::Model3d, prompt, &options)?;
        let generation_url = url.clone();
        let (buffer, content_type, stored_url) = self
            .fetch_binary(url, self.video_timeout, "model/gltf-binary")
            .await?;
        Ok(Model3dResponse {
            buffer,
            content_type,
            url: stored_url.unwrap_or(generation_url),
        })
    }

    async fn fetch_binary(
        &self,
        url: String,
        timeout: Duration,
        default_content_type: &str,
    ) -> Result<(Vec<u8>, String, Option<String>)> {
        let response = self.send_json(Method::GET, url, None, timeout).await?;
        let stored_url = enclosure_url(response.headers());
        let content_type = response_content_type(response.headers(), default_content_type);
        let buffer = response.bytes().await.map_err(transport_error)?;
        Ok((buffer.to_vec(), content_type, stored_url))
    }

    async fn resolve_image_item(&self, item: ImageItem) -> Result<ImageResponse> {
        if let Some(url) = item.url.filter(|url| !url.is_empty()) {
            let response = self
                .http
                .get(url.clone())
                .timeout(self.image_timeout)
                .send()
                .await
                .map_err(transport_error)?;
            let response = ensure_success(response).await?;
            let content_type = response_content_type(response.headers(), "image/png");
            let buffer = response.bytes().await.map_err(transport_error)?;
            return Ok(ImageResponse {
                buffer: buffer.to_vec(),
                content_type,
                url,
            });
        }
        if let Some(data) = item.b64_json.filter(|data| !data.is_empty()) {
            let buffer = BASE64
                .decode(data)
                .map_err(|_| invalid_response_status("Invalid base64 image data", 500))?;
            return Ok(ImageResponse {
                buffer,
                content_type: item.media_type.unwrap_or_else(|| "image/png".to_string()),
                url: String::new(),
            });
        }
        Err(invalid_response_status(
            "Unexpected image item shape in response",
            500,
        ))
    }

    // -------------------------------------------------------------------------
    // Asynchronous media jobs
    // -------------------------------------------------------------------------

    pub async fn image_async(
        &self,
        prompt: &str,
        options: ImageGenerateOptions,
    ) -> Result<MediaJobSubmission> {
        options.validate().map_err(validation_error)?;
        let url = self.build_media_url(MediaKind::Image, prompt, &options)?;
        self.submit_media(url).await
    }

    pub async fn video_async(
        &self,
        prompt: &str,
        options: VideoGenerateOptions,
    ) -> Result<MediaJobSubmission> {
        let url = self.build_media_url(MediaKind::Video, prompt, &options)?;
        self.submit_media(url).await
    }

    pub async fn audio_async(
        &self,
        text: &str,
        options: AudioGenerateOptions,
    ) -> Result<MediaJobSubmission> {
        options.validate().map_err(validation_error)?;
        let url = self.build_media_url(MediaKind::Audio, text, &options)?;
        self.submit_media(url).await
    }

    pub async fn model3d_async(
        &self,
        prompt: &str,
        options: Model3dGenerateOptions,
    ) -> Result<MediaJobSubmission> {
        let url = self.build_media_url(MediaKind::Model3d, prompt, &options)?;
        self.submit_media(url).await
    }

    async fn submit_media(&self, url: String) -> Result<MediaJobSubmission> {
        let request = self
            .request_builder(Method::GET, url)
            .header("Prefer", "respond-async");
        let response = self.send(request, self.text_timeout).await?;
        if response.status() == StatusCode::ACCEPTED {
            let bytes = response.bytes().await.map_err(transport_error)?;
            let value = parse_json_value(&bytes)?;
            let pending: MediaJobPendingSubmission = serde_json::from_value(value)
                .map_err(|_| invalid_response("Invalid media job response"))?;
            if !valid_job_id(&pending.id) {
                return Err(invalid_response("Invalid media job response"));
            }
            return Ok(MediaJobSubmission::Pending(pending));
        }
        let content_type = response_content_type(response.headers(), "application/octet-stream");
        let buffer = response.bytes().await.map_err(transport_error)?;
        Ok(MediaJobSubmission::Completed(MediaJobCompletedSubmission {
            status: MediaJobSucceededStatus::Succeeded,
            result: MediaJobResult {
                buffer: buffer.to_vec(),
                content_type,
            },
        }))
    }

    pub async fn job(&self, id: &str) -> Result<MediaJobStatus> {
        let path = self.job_path(id)?;
        self.get_json(self.endpoint(&path)).await
    }

    pub async fn job_result(&self, id: &str) -> Result<MediaJobResult> {
        let path = format!("{}/result", self.job_path(id)?);
        let (buffer, content_type, _) = self
            .fetch_binary(
                self.endpoint(&path),
                self.video_timeout,
                "application/octet-stream",
            )
            .await?;
        Ok(MediaJobResult {
            buffer,
            content_type,
        })
    }

    fn job_path(&self, id: &str) -> Result<String> {
        if !valid_job_id(id) {
            return Err(invalid_input("Invalid media job id"));
        }
        Ok(format!("/v1/jobs/{id}"))
    }

    fn build_media_url<T: Serialize>(
        &self,
        kind: MediaKind,
        input: &str,
        options: &T,
    ) -> Result<String> {
        if input.is_empty() {
            let label = if kind == MediaKind::Audio {
                "Text"
            } else {
                "Prompt"
            };
            return Err(invalid_input(format!(
                "{label} is required and must be a string"
            )));
        }
        let query = media_query(options, kind)?;
        let mut url = self.endpoint(&format!(
            "/{}/{}",
            kind.as_str(),
            encode_path_segment(input)
        ));
        if !query.is_empty() {
            url.push('?');
            url.push_str(&query);
        }
        Ok(url)
    }

    // -------------------------------------------------------------------------
    // Model discovery and embeddings
    // -------------------------------------------------------------------------

    pub async fn models(&self, kind: Option<ModelKind>) -> Result<Vec<ModelInfo>> {
        let path = match kind {
            Some(kind) => format!("/{}/models", model_kind(kind)),
            None => "/models".to_string(),
        };
        self.get_json(self.endpoint(&path)).await
    }

    pub async fn model_status(&self, options: ModelStatusOptions) -> Result<ModelStatusResponse> {
        let query = options_query(&options)?;
        let path = with_query("/models/status", &query);
        self.get_json(self.endpoint(&path)).await
    }

    pub async fn embeddings(
        &self,
        input: EmbeddingInput,
        options: EmbeddingsOptions,
    ) -> Result<EmbeddingsResponse> {
        validate_embedding_input(&input)?;
        options.validate().map_err(validation_error)?;
        let mut body = snake_object(&options)?;
        body.insert(
            "input".to_string(),
            serde_json::to_value(input).map_err(|error| invalid_input(error.to_string()))?,
        );
        self.post_json(self.endpoint("/v1/embeddings"), Value::Object(body))
            .await
    }

    pub async fn decision(&self, options: DecisionOptions) -> Result<DecisionResponse> {
        options.validate().map_err(validation_error)?;
        let body =
            serde_json::to_value(options).map_err(|error| invalid_input(error.to_string()))?;
        self.post_json(self.endpoint("/alpha/decisions"), body)
            .await
    }

    // -------------------------------------------------------------------------
    // Media upload
    // -------------------------------------------------------------------------

    pub async fn upload(
        &self,
        data: impl Into<Vec<u8>>,
        options: UploadOptions,
    ) -> Result<UploadResponse> {
        let content_type = options
            .content_type
            .clone()
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let name = options.name.clone().unwrap_or_else(|| "upload".to_string());
        let part = reqwest::multipart::Part::bytes(data.into())
            .file_name(name)
            .mime_str(&content_type)
            .map_err(|_| invalid_input("Invalid upload content type"))?;
        let mut form = reqwest::multipart::Form::new().part("file", part);
        if let Some(tags) = options.tags.filter(|tags| !tags.is_empty()) {
            form = form.text("tags", tags.join(","));
        }
        let request = self.request_builder(Method::POST, self.media_endpoint("/upload"));
        let response = self
            .send_multipart(request, form, self.image_timeout)
            .await?;
        response_json(response).await
    }

    // -------------------------------------------------------------------------
    // Account, usage, keys, and sites
    // -------------------------------------------------------------------------

    pub async fn account_profile(&self) -> Result<AccountProfile> {
        self.get_json(self.endpoint("/account/profile")).await
    }

    pub async fn account_balance(&self) -> Result<AccountBalance> {
        self.get_json(self.endpoint("/account/balance")).await
    }

    pub async fn account_quests(&self) -> Result<AccountQuestsResponse> {
        self.get_json(self.endpoint("/account/quests")).await
    }

    pub async fn account_usage(&self, options: UsageOptions) -> Result<UsageResponse> {
        self.account_json("/account/usage", &options).await
    }

    pub async fn account_usage_csv(&self, mut options: UsageOptions) -> Result<String> {
        options.format = Some(UsageFormat::Csv);
        self.account_text("/account/usage", &options).await
    }

    pub async fn account_key_usage(&self, options: UsageOptions) -> Result<UsageResponse> {
        self.account_json("/account/key/usage", &options).await
    }

    pub async fn account_key_usage_csv(&self, mut options: UsageOptions) -> Result<String> {
        options.format = Some(UsageFormat::Csv);
        self.account_text("/account/key/usage", &options).await
    }

    pub async fn account_usage_daily(
        &self,
        options: DailyUsageOptions,
    ) -> Result<DailyUsageResponse> {
        self.account_json("/account/usage/daily", &options).await
    }

    pub async fn account_usage_daily_csv(&self, mut options: DailyUsageOptions) -> Result<String> {
        options.format = Some(UsageFormat::Csv);
        self.account_text("/account/usage/daily", &options).await
    }

    pub async fn account_earnings(
        &self,
        options: EarningsOptions,
    ) -> Result<DeveloperEarningsResponse> {
        self.account_json("/account/earnings", &options).await
    }

    pub async fn account_earnings_csv(&self, mut options: EarningsOptions) -> Result<String> {
        options.format = Some(UsageFormat::Csv);
        self.account_text("/account/earnings", &options).await
    }

    async fn account_json<T: DeserializeOwned, O: AccountOptions>(
        &self,
        path: &str,
        options: &O,
    ) -> Result<T> {
        options.validate_account()?;
        options.validate_json_account()?;
        let query = options_query(options)?;
        self.get_json(self.endpoint(&with_query(path, &query)))
            .await
    }

    async fn account_text<O: AccountOptions>(&self, path: &str, options: &O) -> Result<String> {
        options.validate_account()?;
        let query = options_query(options)?;
        self.get_text(self.endpoint(&with_query(path, &query)))
            .await
    }

    pub async fn validate_key(&self) -> Result<KeyInfo> {
        self.get_json(self.endpoint("/account/key")).await
    }

    pub async fn list_keys(&self) -> Result<Vec<AccountKey>> {
        #[derive(Deserialize)]
        struct Envelope {
            data: Vec<AccountKey>,
        }
        let envelope: Envelope = self.get_json(self.endpoint("/account/keys")).await?;
        Ok(envelope.data)
    }

    pub async fn create_key(&self, options: CreateKeyOptions) -> Result<CreatedKey> {
        if options.name.is_empty() {
            return Err(invalid_input("name is required when creating a key"));
        }
        let mut body = wire_object(&options)?;
        body.entry("type".to_string())
            .or_insert_with(|| Value::String("secret".to_string()));
        self.post_json(self.endpoint("/account/keys"), Value::Object(body))
            .await
    }

    pub async fn revoke_key(&self, id: &str) -> Result<()> {
        if id.is_empty() {
            return Err(invalid_input("Key id is required"));
        }
        let response = self
            .send_json(
                Method::DELETE,
                self.endpoint(&format!("/account/keys/{}", encode_path_segment(id))),
                None,
                self.text_timeout,
            )
            .await?;
        drop(response);
        Ok(())
    }

    pub async fn list_sites(&self) -> Result<SitesResponse> {
        self.get_json(self.endpoint("/account/sites")).await
    }

    pub async fn deploy_site(&self, name: &str, files: Vec<SiteFile>) -> Result<Site> {
        if name.is_empty() {
            return Err(invalid_input("Site name is required"));
        }
        let body = serde_json::json!({ "files": files });
        let response = self
            .send_json(
                Method::PUT,
                self.endpoint(&format!("/account/sites/{}", encode_path_segment(name))),
                Some(body),
                self.text_timeout,
            )
            .await?;
        response_json(response).await
    }

    pub async fn delete_site(&self, name: &str) -> Result<()> {
        if name.is_empty() {
            return Err(invalid_input("Site name is required"));
        }
        let response = self
            .send_json(
                Method::DELETE,
                self.endpoint(&format!("/account/sites/{}", encode_path_segment(name))),
                None,
                self.text_timeout,
            )
            .await?;
        drop(response);
        Ok(())
    }

    pub async fn user_info(&self) -> Result<UserInfo> {
        self.get_json(self.auth_endpoint("/api/device/userinfo"))
            .await
    }
}

// Account option structs have different Rust types but the same query
// serialization contract. This private trait keeps their validation local to
// the client instead of changing the shared wire-type crate.
trait AccountOptions: Serialize {
    fn validate_account(&self) -> Result<()>;
    fn validate_json_account(&self) -> Result<()>;
}

impl AccountOptions for UsageOptions {
    fn validate_account(&self) -> Result<()> {
        self.validate().map_err(validation_error)
    }

    fn validate_json_account(&self) -> Result<()> {
        reject_csv_format(self.format.as_ref())
    }
}

impl AccountOptions for DailyUsageOptions {
    fn validate_account(&self) -> Result<()> {
        self.validate().map_err(validation_error)
    }

    fn validate_json_account(&self) -> Result<()> {
        reject_csv_format(self.format.as_ref())
    }
}

impl AccountOptions for EarningsOptions {
    fn validate_account(&self) -> Result<()> {
        Ok(())
    }

    fn validate_json_account(&self) -> Result<()> {
        reject_csv_format(self.format.as_ref())
    }
}

fn reject_csv_format(format: Option<&UsageFormat>) -> Result<()> {
    if matches!(format, Some(&UsageFormat::Csv)) {
        Err(invalid_input(
            "CSV format requires the corresponding _csv method",
        ))
    } else {
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MediaKind {
    Image,
    Video,
    Audio,
    Model3d,
}

impl MediaKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
            Self::Model3d => "3d",
        }
    }
}

#[derive(Debug, Deserialize)]
struct ImageItem {
    url: Option<String>,
    b64_json: Option<String>,
    media_type: Option<String>,
}

/// Build the canonical chat messages and options used by simple text APIs.
pub fn build_text_request(
    prompt: &str,
    options: &TextGenerateOptions,
) -> Result<(Vec<Message>, ChatOptions)> {
    if prompt.is_empty() {
        return Err(invalid_input("Prompt is required and must be a string"));
    }
    options.validate().map_err(validation_error)?;
    let mut messages = Vec::new();
    if let Some(system_prompt) = &options.system_prompt {
        messages.push(text_message(MessageRole::System, system_prompt));
    }
    messages.push(text_message(MessageRole::User, prompt));
    let mut chat_options = ChatOptions {
        model: options.model.clone(),
        temperature: options.temperature,
        max_tokens: options.max_tokens,
        frequency_penalty: options.frequency_penalty,
        presence_penalty: options.presence_penalty,
        seed: options.seed,
        ..Default::default()
    };
    if options.json.unwrap_or(false) {
        chat_options.response_format = Some(ResponseFormat::JsonObject(ResponseFormatJsonObject {
            r#type: ResponseFormatJsonObjectType::JsonObject,
        }));
    }
    Ok((messages, chat_options))
}

fn text_message(role: MessageRole, content: &str) -> Message {
    Message {
        role,
        content: Field::Value(MessageContent::String(content.to_string())),
        tool_calls: None,
        name: None,
        tool_call_id: None,
    }
}

fn field_string(field: &Field<String>) -> Option<&str> {
    match field {
        Field::Value(value) => Some(value.as_str()),
        Field::Null | Field::Undefined => None,
    }
}

fn build_chat_body(messages: &[Message], options: &ChatOptions, stream: bool) -> Result<Value> {
    options.validate().map_err(validation_error)?;
    let mut body = snake_object(options)?;
    if let Some(routing) = body.remove("routing") {
        let mut metadata = routing.as_object().cloned().unwrap_or_default();
        if let Some(text) = metadata.remove("text") {
            metadata.insert("model".to_string(), text);
        }
        body.insert("metadata".to_string(), Value::Object(metadata));
    }
    body.insert(
        "messages".to_string(),
        serde_json::to_value(messages).map_err(|error| invalid_input(error.to_string()))?,
    );
    body.insert("stream".to_string(), Value::Bool(stream));
    Ok(Value::Object(body))
}

fn build_responses_body(options: &ResponsesOptions, stream: bool) -> Result<Value> {
    options.validate().map_err(validation_error)?;
    let mut body = snake_object(options)?;
    body.insert("stream".to_string(), Value::Bool(stream));
    Ok(Value::Object(body))
}

fn validate_embedding_input(input: &EmbeddingInput) -> Result<()> {
    let empty = match input {
        EmbeddingInput::String(value) => value.is_empty(),
        EmbeddingInput::Strings(values) => values.is_empty(),
        EmbeddingInput::Parts(values) => values.is_empty(),
        EmbeddingInput::Part(_) => false,
    };
    if empty {
        Err(invalid_input("Input is required and cannot be empty"))
    } else {
        Ok(())
    }
}

fn event_stream(response: Response) -> SdkStream<String> {
    Box::pin(try_stream! {
        let mut decoder = SseDecoder::default();
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(transport_error)?;
            let events = decoder
                .push(&chunk)
                .map_err(|_| malformed_stream("Invalid SSE stream"))?;
            for event in events {
                yield event;
            }
        }
    })
}

fn parse_chat_stream_data(data: &str) -> Result<(ChatStreamChunk, bool)> {
    let value: Value = serde_json::from_str(data)
        .map_err(|_| malformed_stream("Invalid JSON in chat completion stream"))?;
    if let Some(error) = chat_completion_error(&value) {
        return Err(error);
    }
    let choices = value
        .get("choices")
        .and_then(Value::as_array)
        .ok_or_else(|| malformed_stream("Invalid chat completion stream event"))?;
    if choices.iter().any(|choice| !choice.is_object()) {
        return Err(malformed_stream("Invalid chat completion stream event"));
    }
    let completed = choices.iter().any(|choice| {
        choice
            .get("finish_reason")
            .is_some_and(|reason| !reason.is_null())
    });
    let chunk = serde_json::from_value(value)
        .map_err(|_| malformed_stream("Invalid chat completion stream event"))?;
    Ok((chunk, completed))
}

fn chat_completion_error(value: &Value) -> Option<PollinationsError> {
    let object = value.as_object()?;
    let failed = object
        .get("choices")
        .and_then(Value::as_array)
        .is_some_and(|choices| {
            choices
                .iter()
                .any(|choice| choice.get("finish_reason").and_then(Value::as_str) == Some("error"))
        });
    let error = object.get("error").filter(|value| !value.is_null());
    if error.is_none() && !failed {
        return None;
    }
    let mut message = "Chat completion failed".to_string();
    let mut status = 502;
    let mut code = "STREAM_ERROR".to_string();
    match error {
        Some(Value::String(value)) => message = value.clone(),
        Some(Value::Object(error)) => {
            if let Some(value) = error.get("message").and_then(Value::as_str) {
                message = value.to_string();
            }
            let status_value = error.get("status").or_else(|| error.get("code"));
            if let Some(numeric) = status_value.and_then(numeric_status) {
                status = numeric;
            }
            if let Some(value) = error.get("code").and_then(Value::as_str) {
                if numeric_status(&Value::String(value.to_string())).is_none() && !value.is_empty()
                {
                    code = value.to_string();
                }
            }
        }
        _ => {}
    }
    Some(make_error(message, code, status))
}

fn numeric_status(value: &Value) -> Option<u16> {
    let number = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(value) => value.parse::<f64>().ok(),
        _ => None,
    }?;
    if number.is_finite() && number.fract() == 0.0 && (400.0..=599.0).contains(&number) {
        Some(number as u16)
    } else {
        None
    }
}

fn parse_responses_event(data: &str) -> Result<(ResponsesEvent, String, Value)> {
    let value: Value = serde_json::from_str(data)
        .map_err(|_| malformed_stream("Invalid JSON in Responses stream"))?;
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| malformed_stream("Invalid Responses stream event"))?
        .to_string();
    let event = serde_json::from_value(value.clone())
        .map_err(|_| malformed_stream("Invalid Responses stream event"))?;
    Ok((event, event_type, value))
}

fn responses_error(error: Option<&Value>) -> PollinationsError {
    let message = error
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("Response failed")
        .to_string();
    let code = error
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str)
        .filter(|code| !code.is_empty())
        .unwrap_or("RESPONSE_FAILED")
        .to_string();
    make_error(message, code, 502)
}

fn malformed_stream(message: &str) -> PollinationsError {
    make_error(message, "MALFORMED_STREAM", 502)
}

fn wire_object<T: Serialize>(value: &T) -> Result<Map<String, Value>> {
    match serde_json::to_value(value).map_err(|error| invalid_input(error.to_string()))? {
        Value::Object(object) => Ok(object),
        _ => Err(invalid_input("Expected an object")),
    }
}

fn snake_object<T: Serialize>(value: &T) -> Result<Map<String, Value>> {
    Ok(wire_object(value)?
        .into_iter()
        .map(|(key, value)| (camel_to_snake(&key), value))
        .collect())
}

fn camel_to_snake(key: &str) -> String {
    let mut result = String::with_capacity(key.len() + 4);
    for (index, character) in key.chars().enumerate() {
        if character.is_ascii_uppercase() {
            if index > 0 && !result.ends_with('_') {
                result.push('_');
            }
            result.push(character.to_ascii_lowercase());
        } else {
            result.push(character);
        }
    }
    result
}

fn media_query<T: Serialize>(options: &T, kind: MediaKind) -> Result<String> {
    let object = wire_object(options)?;
    let mut renamed = Map::new();
    for (key, value) in object {
        let key = match key.as_str() {
            "referenceImage" => "image".to_string(),
            "aspectRatio" if kind == MediaKind::Video => "aspectRatio".to_string(),
            _ => camel_to_snake(&key),
        };
        renamed.insert(key, value);
    }
    query_from_object(&renamed)
}

fn options_query<T: Serialize>(options: &T) -> Result<String> {
    query_from_object(&wire_object(options)?)
}

fn query_from_object(object: &Map<String, Value>) -> Result<String> {
    let mut pairs = Vec::new();
    for (key, value) in object {
        append_query_value(&mut pairs, key, value)?;
    }
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs {
        serializer.append_pair(&key, &value);
    }
    Ok(serializer.finish())
}

fn append_query_value(pairs: &mut Vec<(String, String)>, key: &str, value: &Value) -> Result<()> {
    if value.is_null() {
        return Ok(());
    }
    if let Value::Array(values) = value {
        let separator = if matches!(
            key,
            "image" | "reference_images" | "reference_videos" | "reference_audios"
        ) {
            "|"
        } else {
            ","
        };
        let values = values
            .iter()
            .map(query_scalar)
            .collect::<Result<Vec<_>>>()?;
        pairs.push((key.to_string(), values.join(separator)));
    } else {
        pairs.push((key.to_string(), query_scalar(value)?));
    }
    Ok(())
}

fn query_scalar(value: &Value) -> Result<String> {
    match value {
        Value::String(value) => Ok(value.clone()),
        Value::Bool(value) => Ok(value.to_string()),
        Value::Number(value) => Ok(value.to_string()),
        _ => Err(invalid_input(
            "Query values must be scalar or string arrays",
        )),
    }
}

fn with_query(path: &str, query: &str) -> String {
    if query.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{query}")
    }
}

fn endpoint_on(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn normalize_base_url(base: String) -> String {
    base.trim_end_matches('/').to_string()
}

fn encode_path_segment(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                *byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn model_kind(kind: ModelKind) -> &'static str {
    match kind {
        ModelKind::Text => "text",
        ModelKind::Image => "image",
        ModelKind::Video => "video",
        ModelKind::Audio => "audio",
        ModelKind::ThreeD => "3d",
        ModelKind::Embeddings => "embeddings",
    }
}

fn valid_job_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn enclosure_url(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(LINK)?.to_str().ok()?;
    let mut rest = value;
    while let Some(start) = rest.find('<') {
        let after_start = &rest[start + 1..];
        let end = after_start.find('>')?;
        let url = &after_start[..end];
        let parameters = &after_start[end + 1..];
        if parameters.split(';').any(|parameter| {
            let parameter = parameter.trim();
            parameter == "rel=\"enclosure\"" || parameter == "rel=enclosure"
        }) {
            return Some(url.to_string());
        }
        rest = &after_start[end + 1..];
    }
    None
}

fn response_content_type(headers: &HeaderMap, default: &str) -> String {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .unwrap_or(default)
        .to_string()
}

async fn response_json<T: DeserializeOwned>(response: Response) -> Result<T> {
    let bytes = response.bytes().await.map_err(transport_error)?;
    decode_json(&bytes)
}

async fn response_text(response: Response) -> Result<String> {
    response.text().await.map_err(transport_error)
}

fn decode_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    let value = parse_json_value(bytes)?;
    if value.is_null() {
        return Err(invalid_response("Invalid response"));
    }
    serde_json::from_value(value).map_err(|_| invalid_response("Invalid response shape"))
}

fn parse_json_value(bytes: &[u8]) -> Result<Value> {
    serde_json::from_slice(bytes).map_err(|_| invalid_response("Invalid JSON response"))
}

async fn ensure_success(response: Response) -> Result<Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.bytes().await.unwrap_or_default();
    Err(error_from_response(status, &headers, &body))
}

fn parse_retry_after(value: &str) -> Option<f64> {
    if value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value
            .parse::<f64>()
            .ok()
            .filter(|seconds| seconds.is_finite());
    }

    let date = httpdate::parse_http_date(value).ok()?;
    let delay = date.duration_since(SystemTime::now()).ok()?;
    if delay.is_zero() {
        return None;
    }
    let seconds = delay.as_secs_f64().ceil();
    seconds.is_finite().then_some(seconds)
}

fn error_from_response(status: StatusCode, headers: &HeaderMap, body: &[u8]) -> PollinationsError {
    let payload = serde_json::from_slice::<Value>(body).ok();
    let record = payload.as_ref().and_then(Value::as_object);
    let nested = record
        .and_then(|record| record.get("error"))
        .and_then(Value::as_object)
        .or(record);
    let message = nested
        .and_then(|nested| nested.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            record
                .and_then(|record| record.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| format!("Request failed with status {}", status.as_u16()));
    let code = nested
        .and_then(|nested| nested.get("code"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if status == StatusCode::UNAUTHORIZED {
                "UNAUTHORIZED".to_string()
            } else {
                "UNKNOWN_ERROR".to_string()
            }
        });
    let details = nested
        .and_then(|nested| nested.get("details"))
        .and_then(Value::as_object)
        .cloned();
    let request_id = nested
        .and_then(|nested| nested.get("requestId"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            headers
                .get("x-request-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        });
    let retry_after = headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_retry_after);
    PollinationsError {
        message,
        code,
        status: status.as_u16(),
        details,
        request_id,
        retry_after,
    }
}

fn make_error(
    message: impl Into<String>,
    code: impl Into<String>,
    status: u16,
) -> PollinationsError {
    PollinationsError {
        message: message.into(),
        code: code.into(),
        status,
        details: None,
        request_id: None,
        retry_after: None,
    }
}

fn invalid_input(message: impl Into<String>) -> PollinationsError {
    make_error(message, "INVALID_INPUT", 400)
}

fn invalid_response(message: impl Into<String>) -> PollinationsError {
    invalid_response_status(message, 502)
}

fn invalid_response_status(message: impl Into<String>, status: u16) -> PollinationsError {
    make_error(message, "INVALID_RESPONSE", status)
}

fn validation_error(error: pollinations_types::ValidationError) -> PollinationsError {
    invalid_input(error.message().to_string())
}

fn timeout_error(timeout: Duration) -> PollinationsError {
    make_error(
        format!("Request timed out after {}ms", timeout.as_millis()),
        "TIMEOUT",
        408,
    )
}

fn transport_error(error: reqwest::Error) -> PollinationsError {
    if error.is_timeout() {
        make_error(error.to_string(), "TIMEOUT", 408)
    } else {
        make_error(error.to_string(), "NETWORK_ERROR", 0)
    }
}
