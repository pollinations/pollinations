use std::sync::{OnceLock, RwLock};

use pollinations_types::sdk::*;

use crate::client::{
    ImageEditRequest, MediaFile, PollinationsClient, SdkStream, TranscriptionResult,
};
use crate::extras::{
    wrap_audio_response, wrap_chat_response, wrap_image_response, wrap_video_response,
    AudioResponseExt, ChatResponseExt, ImageResponseExt, VideoResponseExt,
};
use crate::Result;

static DEFAULT_CLIENT: OnceLock<RwLock<Option<PollinationsClient>>> = OnceLock::new();

fn default_slot() -> &'static RwLock<Option<PollinationsClient>> {
    DEFAULT_CLIENT.get_or_init(|| RwLock::new(None))
}

/// Configure the process-wide default client. No environment variable is read;
/// callers provide credentials explicitly.
pub fn configure(options: PollinationsConfig) -> Result<()> {
    configure_client(PollinationsClient::new(options)?);
    Ok(())
}

/// Configure a prebuilt client, including custom media/auth hosts for proxies
/// and loopback tests.
pub fn configure_client(client: PollinationsClient) {
    *default_slot().write().unwrap() = Some(client);
}

pub fn reset_client() {
    *default_slot().write().unwrap() = None;
}

/// Get an explicitly supplied client or the configured default client.
pub fn get_client(api_key: Option<&str>) -> Result<PollinationsClient> {
    match api_key {
        Some(api_key) => PollinationsClient::with_api_key(api_key),
        None => default_client(),
    }
}

fn default_client() -> Result<PollinationsClient> {
    default_slot().read().unwrap().clone().ok_or_else(|| {
        helper_error(
            "API key is required; call configure() first",
            "API_KEY",
            401,
        )
    })
}

pub async fn image_url(prompt: &str, options: ImageGenerateOptions) -> Result<String> {
    default_client()?.image_url(prompt, options).await
}

pub async fn generate_image(
    prompt: &str,
    options: ImageGenerateOptions,
) -> Result<ImageResponseExt> {
    Ok(wrap_image_response(
        default_client()?.image(prompt, options).await?,
    ))
}

pub async fn edit_image<O>(prompt: &str, options: O) -> Result<ImageResponseExt>
where
    O: Into<ImageEditRequest>,
{
    Ok(wrap_image_response(
        default_client()?.image_edit(prompt, options).await?,
    ))
}

pub async fn image_generate(
    prompt: &str,
    options: ImageGenerateV1Options,
) -> Result<ImageResponseExt> {
    Ok(wrap_image_response(
        default_client()?.image_generate(prompt, options).await?,
    ))
}

pub async fn video_url(prompt: &str, options: VideoGenerateOptions) -> Result<String> {
    default_client()?.video_url(prompt, options).await
}

pub async fn generate_video(
    prompt: &str,
    options: VideoGenerateOptions,
) -> Result<VideoResponseExt> {
    Ok(wrap_video_response(
        default_client()?.video(prompt, options).await?,
    ))
}

pub async fn generate_text(prompt: &str, options: TextGenerateOptions) -> Result<String> {
    default_client()?.text(prompt, options).await
}

pub async fn generate_text_raw(
    prompt: &str,
    options: TextGenerateOptions,
) -> Result<ChatResponseExt> {
    let client = default_client()?;
    let (messages, options) = crate::client::build_text_request(prompt, &options)?;
    Ok(wrap_chat_response(client.chat(messages, options).await?))
}

pub async fn generate_text_stream(
    prompt: &str,
    options: TextGenerateOptions,
) -> Result<SdkStream<String>> {
    default_client()?.text_stream(prompt, options).await
}

pub async fn chat(messages: Vec<Message>, options: ChatOptions) -> Result<ChatResponseExt> {
    Ok(wrap_chat_response(
        default_client()?.chat(messages, options).await?,
    ))
}

pub async fn chat_stream(
    messages: Vec<Message>,
    options: ChatOptions,
) -> Result<SdkStream<ChatStreamChunk>> {
    default_client()?.chat_stream(messages, options).await
}

pub async fn responses(options: ResponsesOptions) -> Result<ResponsesResult> {
    default_client()?.responses(options).await
}

pub async fn responses_stream(options: ResponsesOptions) -> Result<SdkStream<ResponsesEvent>> {
    default_client()?.responses_stream(options).await
}

pub async fn generate_audio(text: &str, options: AudioGenerateOptions) -> Result<AudioResponseExt> {
    Ok(wrap_audio_response(
        default_client()?.audio(text, options).await?,
    ))
}

pub async fn get_models(kind: Option<ModelKind>) -> Result<Vec<ModelInfo>> {
    default_client()?.models(kind).await
}

pub async fn transcribe(
    audio: MediaFile,
    options: TranscribeOptions,
) -> Result<TranscriptionResult> {
    default_client()?.transcribe(audio, options).await
}

pub async fn embeddings(
    input: EmbeddingInput,
    options: EmbeddingsOptions,
) -> Result<EmbeddingsResponse> {
    default_client()?.embeddings(input, options).await
}

pub async fn upload(data: impl Into<Vec<u8>>, options: UploadOptions) -> Result<UploadResponse> {
    default_client()?.upload(data, options).await
}

pub async fn decision(options: DecisionOptions) -> Result<DecisionResponse> {
    default_client()?.decision(options).await
}

pub async fn user_info() -> Result<UserInfo> {
    default_client()?.user_info().await
}

pub async fn get_profile() -> Result<AccountProfile> {
    default_client()?.account_profile().await
}

pub async fn get_balance() -> Result<AccountBalance> {
    default_client()?.account_balance().await
}

pub async fn get_usage(options: UsageOptions) -> Result<UsageResponse> {
    default_client()?.account_usage(options).await
}

pub async fn get_usage_csv(options: UsageOptions) -> Result<String> {
    default_client()?.account_usage_csv(options).await
}

pub async fn get_key_usage(options: UsageOptions) -> Result<UsageResponse> {
    default_client()?.account_key_usage(options).await
}

pub async fn get_key_usage_csv(options: UsageOptions) -> Result<String> {
    default_client()?.account_key_usage_csv(options).await
}

pub async fn get_daily_usage(options: DailyUsageOptions) -> Result<DailyUsageResponse> {
    default_client()?.account_usage_daily(options).await
}

pub async fn get_daily_usage_csv(options: DailyUsageOptions) -> Result<String> {
    default_client()?.account_usage_daily_csv(options).await
}

pub async fn validate_key() -> Result<KeyInfo> {
    default_client()?.validate_key().await
}

pub async fn list_keys() -> Result<Vec<AccountKey>> {
    default_client()?.list_keys().await
}

pub async fn create_key(options: CreateKeyOptions) -> Result<CreatedKey> {
    default_client()?.create_key(options).await
}

pub async fn revoke_key(id: &str) -> Result<()> {
    default_client()?.revoke_key(id).await
}

pub async fn list_sites() -> Result<SitesResponse> {
    default_client()?.list_sites().await
}

pub async fn deploy_site(name: &str, files: Vec<SiteFile>) -> Result<Site> {
    default_client()?.deploy_site(name, files).await
}

pub async fn delete_site(name: &str) -> Result<()> {
    default_client()?.delete_site(name).await
}

/// True for transport failures and server-side failures, matching the
/// TypeScript SDK's outage classification.
pub fn is_outage_error(error: &PollinationsError) -> bool {
    error.status == 0 || error.status >= 500
}

fn helper_error(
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
