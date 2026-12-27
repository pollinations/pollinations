mod account;
mod acp;
mod acp_process;
mod audio_files;
mod browser;
mod chat;
mod config;
mod discovery;
mod generation;
mod harness;
mod harness_local;
mod mcp;
mod my_models;
mod next;
mod output;
mod player;
mod sandbox;
mod update;

use std::{
    ffi::OsString,
    io::{IsTerminal, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use clap::{Args, Parser, Subcommand, ValueEnum};
use futures_util::StreamExt;
use pollinations_sdk::{
    ChatOptions, Field, FinishReason, ImageGenerateOptions, ImageOutputFormat, Message,
    PollinationsClient, PollinationsConfig, ReasoningEffort, ResponseFormat,
    ResponseFormatJsonObject, ResponseFormatJsonObjectType, StreamFinishReason, StringOrStrings,
};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};

use browser::{BrowserOpener, SystemBrowser};
use config::{AuthTarget, Config};
use output::{format_dollars, mask_key, print_json, print_object, print_table, OutputMode};

#[derive(Parser)]
#[command(
    name = "polli",
    version,
    about = "The Pollinations CLI — for humans, AI agents, and everything in between",
    arg_required_else_help = true
)]
struct Cli {
    /// Output as JSON
    #[arg(long, global = true)]
    json: bool,
    /// Override stored API key for this command
    #[arg(long, global = true)]
    key: Option<String>,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// List available models
    Models(ModelsArgs),
    /// Generate text, images, audio, video, and more
    Gen(GenArgs),
    /// Login, logout, and check auth status
    Auth(AuthArgs),
    /// Show current auth status and balance (alias of auth status)
    Whoami,
    /// Manage API keys
    Keys(account::KeysArgs),
    /// Show balance, usage history, or daily usage
    Usage(account::UsageArgs),
    /// List quests and claim state
    Quests(account::QuestsArgs),
    /// Show developer earnings
    Earnings(account::EarningsArgs),
    /// List and configure MCP servers
    Mcp(mcp::McpArgs),
    /// Serve Pollinations agents over the Agent Client Protocol
    Acp(acp::AcpArgs),
    /// Manage private and published community models
    #[command(name = "my-models")]
    MyModels(my_models::MyModelsArgs),
    /// Configure coding harnesses to use Pollinations
    #[command(name = "harness", alias = "harnesses")]
    Harness(harness::HarnessArgs),
    /// Manage prompt and code agents
    Agents(discovery::AgentsArgs),
    /// Upload a local file
    Upload(discovery::UploadArgs),
    /// Show Pollinations API documentation
    Docs(discovery::DocsArgs),
    /// Host static sites
    Sites(discovery::SitesArgs),
    /// Manage E2B sandboxes billed to your Pollinations account
    #[command(name = "sandbox", alias = "sandboxes")]
    Sandbox(sandbox::SandboxArgs),
    /// Update the globally installed CLI when applicable
    Update(update::UpdateArgs),
}

#[derive(Args)]
struct ModelsArgs {
    /// Search names, aliases, titles, descriptions and publishers
    query: Option<String>,
    /// Filter by type
    #[arg(long = "type", value_enum, default_value = "all")]
    model_type: ModelType,
    /// Only official or community models
    #[arg(long, value_enum)]
    source: Option<ModelSource>,
    /// Include community models failing health checks
    #[arg(long, value_enum)]
    reliability: Option<Reliability>,
    /// List each model's voices
    #[arg(long)]
    voices: bool,
    /// Show publisher, context length, and pricing
    #[arg(long)]
    verbose: bool,
    /// Show model health stats
    #[arg(long)]
    stats: bool,
    /// Stats window in minutes (1-10080)
    #[arg(long, default_value = "60")]
    window: u64,
}

#[derive(Clone, Copy, ValueEnum)]
enum ModelType {
    Text,
    Decision,
    Image,
    Audio,
    Video,
    #[value(name = "3d")]
    ThreeD,
    Embedding,
    Realtime,
    Safety,
    All,
}

impl ModelType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Decision => "decision",
            Self::Image => "image",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::ThreeD => "3d",
            Self::Embedding => "embedding",
            Self::Realtime => "realtime",
            Self::Safety => "safety",
            Self::All => "all",
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum ModelSource {
    Official,
    Community,
}

impl ModelSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Official => "official",
            Self::Community => "community",
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum Reliability {
    Reliable,
    All,
}

impl Reliability {
    fn as_str(self) -> &'static str {
        match self {
            Self::Reliable => "reliable",
            Self::All => "all",
        }
    }
}

#[derive(Args)]
struct GenArgs {
    #[command(subcommand)]
    command: GenCommand,
}

#[derive(Subcommand)]
enum GenCommand {
    /// Generate text from a prompt
    Text(TextArgs),
    /// Generate an image from a prompt
    Image(ImageArgs),
    /// Interactive multi-turn chat session
    Chat(chat::ChatArgs),
    /// Generate speech or music from text
    Audio(generation::AudioArgs),
    /// Generate a video from a prompt
    Video(generation::VideoArgs),
    /// Generate a 3D model from a prompt and/or image
    #[command(name = "3d")]
    Model3d(generation::Model3dArgs),
    /// Generate vector embeddings
    Embeddings(generation::EmbeddingsArgs),
    /// Answer typed questions about a state
    Decide(generation::DecideArgs),
    /// Transcribe audio to text
    Transcribe(audio_files::TranscribeArgs),
    /// Re-speak a local audio file in another voice
    #[command(name = "audio-voice-change", alias = "voice-change")]
    AudioVoiceChange(audio_files::AudioVoiceChangeArgs),
    /// Remove music and background noise
    #[command(name = "audio-isolate", alias = "isolate")]
    AudioIsolate(audio_files::AudioIsolateArgs),
    /// Split a local audio file into stems
    #[command(name = "audio-stems", alias = "stems")]
    AudioStems(audio_files::AudioStemsArgs),
}

#[derive(Args)]
struct TextArgs {
    /// Text prompt (or pipe via stdin)
    prompt: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    system: Option<String>,
    #[arg(long)]
    temperature: Option<f64>,
    #[arg(long)]
    max_tokens: Option<u64>,
    #[arg(long)]
    top_p: Option<f64>,
    #[arg(long)]
    frequency_penalty: Option<f64>,
    #[arg(long)]
    presence_penalty: Option<f64>,
    #[arg(long)]
    seed: Option<i64>,
    #[arg(long)]
    json_response: bool,
    #[arg(long, value_enum)]
    reasoning: Option<ReasoningArg>,
    /// Attach a public image URL (repeatable)
    #[arg(long = "image")]
    images: Vec<String>,
    #[arg(long)]
    output: Option<PathBuf>,
    #[arg(long, conflicts_with = "no_stream")]
    stream: bool,
    #[arg(long)]
    no_stream: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum ReasoningArg {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl From<ReasoningArg> for ReasoningEffort {
    fn from(value: ReasoningArg) -> Self {
        match value {
            ReasoningArg::None => Self::None,
            ReasoningArg::Minimal => Self::Minimal,
            ReasoningArg::Low => Self::Low,
            ReasoningArg::Medium => Self::Medium,
            ReasoningArg::High => Self::High,
            ReasoningArg::Xhigh => Self::Xhigh,
            ReasoningArg::Max => Self::Max,
        }
    }
}

#[derive(Args)]
struct ImageArgs {
    /// Image description
    prompt: String,
    #[arg(long, default_value = "zimage")]
    model: String,
    #[arg(long)]
    width: Option<u32>,
    #[arg(long)]
    height: Option<u32>,
    #[arg(long)]
    resolution: Option<String>,
    #[arg(long)]
    seed: Option<i64>,
    #[arg(long)]
    safe: bool,
    #[arg(long)]
    transparent: bool,
    #[arg(long, value_enum)]
    format: Option<ImageFormat>,
    #[arg(long)]
    frame_count: Option<u32>,
    #[arg(long)]
    frame_duration: Option<u32>,
    /// Reference image URL (repeatable)
    #[arg(long = "image")]
    images: Vec<String>,
    #[arg(long)]
    output: Option<PathBuf>,
    /// Show the estimated cost without generating
    #[arg(long)]
    estimate: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum ImageFormat {
    Png,
    Webp,
    Gif,
}

impl From<ImageFormat> for ImageOutputFormat {
    fn from(value: ImageFormat) -> Self {
        match value {
            ImageFormat::Png => Self::Png,
            ImageFormat::Webp => Self::Webp,
            ImageFormat::Gif => Self::Gif,
        }
    }
}

#[derive(Args)]
struct AuthArgs {
    #[command(subcommand)]
    command: AuthCommand,
}

#[derive(Subcommand)]
enum AuthCommand {
    /// Authenticate with Pollinations
    Login(LoginArgs),
    /// Clear stored credentials
    Logout,
    /// Show current auth status and balance
    Status,
}

#[derive(Args)]
struct LoginArgs {
    /// Secret API key (sk_) for direct auth
    #[arg(long, hide = true)]
    token: Option<String>,
    /// Read an existing API key from stdin
    #[arg(long)]
    with_token: bool,
    /// Print the verification URL instead of opening a browser
    #[arg(long)]
    no_browser: bool,
}

#[derive(Debug)]
struct CliError {
    message: String,
    code: u8,
}

impl CliError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: 1,
        }
    }

    fn silent(code: u8) -> Self {
        Self {
            message: String::new(),
            code,
        }
    }
}

type CliResult<T> = Result<T, CliError>;

fn parse_cli() -> Cli {
    Cli::parse_from(normalize_usage_key_args(std::env::args_os().collect()))
}

fn normalize_usage_key_args(mut args: Vec<OsString>) -> Vec<OsString> {
    let mut index = 1;
    let command_index = loop {
        let Some(arg) = args.get(index).and_then(|arg| arg.to_str()) else {
            return args;
        };
        match arg {
            "--key" => index += 2,
            "--json" | "--help" | "-h" | "--version" | "-V" => index += 1,
            value if value.starts_with("--key=") => index += 1,
            "usage" => break index,
            _ => return args,
        }
    };
    for arg in &mut args[command_index + 1..] {
        let Some(value) = arg.to_str() else {
            continue;
        };
        if value == "--key" {
            *arg = OsString::from("--usage-key");
        } else if let Some(value) = value.strip_prefix("--key=") {
            *arg = OsString::from(format!("--usage-key={value}"));
        }
    }
    args
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let cli = parse_cli();
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(message) => {
            eprintln!("error: {message}");
            return std::process::ExitCode::from(1);
        }
    };
    let mode = if cli.json {
        OutputMode::Json
    } else {
        OutputMode::Human
    };
    match dispatch(cli, &config, mode).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            if !error.message.is_empty() {
                eprintln!("error: {}", error.message);
            }
            std::process::ExitCode::from(error.code)
        }
    }
}

async fn dispatch(cli: Cli, config: &Config, mode: OutputMode) -> CliResult<()> {
    let browser = SystemBrowser;
    dispatch_with_browser(cli, config, mode, &browser).await
}

async fn dispatch_with_browser(
    cli: Cli,
    config: &Config,
    mode: OutputMode,
    browser: &dyn BrowserOpener,
) -> CliResult<()> {
    let key = cli.key.clone();
    match cli.command {
        Commands::Models(args) => models(args, config, key.as_deref(), mode).await,
        Commands::Gen(args) => match args.command {
            GenCommand::Text(args) => gen_text(args, config, key.as_deref(), mode).await,
            GenCommand::Image(args) => gen_image(args, config, key.as_deref(), mode).await,
            GenCommand::Chat(args) => chat::gen_chat(args, config, key.as_deref(), mode).await,
            GenCommand::Audio(args) => generation::audio(args, config, key.as_deref(), mode).await,
            GenCommand::Video(args) => generation::video(args, config, key.as_deref(), mode).await,
            GenCommand::Model3d(args) => {
                generation::model3d(args, config, key.as_deref(), mode).await
            }
            GenCommand::Embeddings(args) => {
                generation::embeddings(args, config, key.as_deref(), mode).await
            }
            GenCommand::Decide(args) => {
                generation::decide(args, config, key.as_deref(), mode).await
            }
            GenCommand::Transcribe(args) => {
                audio_files::transcribe(args, config, key.as_deref(), mode).await
            }
            GenCommand::AudioVoiceChange(args) => {
                audio_files::audio_voice_change(args, config, key.as_deref(), mode).await
            }
            GenCommand::AudioIsolate(args) => {
                audio_files::audio_isolate(args, config, key.as_deref(), mode).await
            }
            GenCommand::AudioStems(args) => {
                audio_files::audio_stems(args, config, key.as_deref(), mode).await
            }
        },
        Commands::Auth(args) => match args.command {
            AuthCommand::Login(args) => auth_login(args, config, mode, browser).await,
            AuthCommand::Logout => auth_logout(config, mode),
            AuthCommand::Status => auth_status(config, key.as_deref(), mode).await,
        },
        Commands::Whoami => auth_status(config, key.as_deref(), mode).await,
        Commands::Keys(args) => account::keys(args, config, key.as_deref(), mode).await,
        Commands::Usage(args) => account::usage(args, config, key.as_deref(), mode).await,
        Commands::Quests(args) => account::quests(args, config, key.as_deref(), mode).await,
        Commands::Earnings(args) => account::earnings(args, config, key.as_deref(), mode).await,
        Commands::MyModels(args) => my_models::my_models(args, config, key.as_deref(), mode).await,
        Commands::Mcp(args) => mcp::mcp(args, config, key.as_deref(), mode).await,
        Commands::Acp(args) => acp::acp(args, config, key.as_deref(), mode).await,
        Commands::Harness(args) => harness::harness(args, config, key.as_deref(), mode).await,
        Commands::Agents(args) => discovery::agents(args, config, key.as_deref(), mode).await,
        Commands::Upload(args) => discovery::upload(args, config, key.as_deref(), mode).await,
        Commands::Docs(args) => discovery::docs(args, config, mode, browser).await,
        Commands::Sites(args) => discovery::sites(args, config, key.as_deref(), mode).await,
        Commands::Sandbox(args) => sandbox::sandbox(args, config, key.as_deref(), mode).await,
        Commands::Update(args) => update::update(args, mode).await,
    }
}

#[derive(Debug)]
struct ApiError {
    message: String,
    status: Option<u16>,
    body: Option<Value>,
}

fn endpoint(base_url: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base_url.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

async fn request_json(
    client: &reqwest::Client,
    method: Method,
    url: String,
    key: Option<&str>,
    body: Option<Value>,
) -> Result<Value, ApiError> {
    let mut request = client
        .request(method, url)
        .header("Content-Type", "application/json")
        .header(
            "X-Polli-Client",
            concat!("pollinations-cli/", env!("CARGO_PKG_VERSION")),
        );
    if let Some(key) = key.filter(|key| !key.is_empty()) {
        request = request.header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"));
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|error| ApiError {
        message: error.to_string(),
        status: None,
        body: None,
    })?;
    let status = response.status();
    let bytes = response.bytes().await.map_err(|error| ApiError {
        message: error.to_string(),
        status: Some(status.as_u16()),
        body: None,
    })?;
    let payload = serde_json::from_slice::<Value>(&bytes).ok();
    if !status.is_success() {
        let message = payload
            .as_ref()
            .and_then(api_error_message)
            .unwrap_or_else(|| format!("Request failed with status {status}"));
        return Err(ApiError {
            message,
            status: Some(status.as_u16()),
            body: payload,
        });
    }
    payload.ok_or(ApiError {
        message: "Invalid JSON response".to_string(),
        status: Some(status.as_u16()),
        body: None,
    })
}

fn api_error_message(value: &Value) -> Option<String> {
    value
        .get("error")
        .and_then(|error| {
            error.as_str().map(str::to_string).or_else(|| {
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
        })
        .or_else(|| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
}

async fn get_json(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
    key: Option<&str>,
) -> Result<Value, ApiError> {
    request_json(client, Method::GET, endpoint(base_url, path), key, None).await
}

async fn post_json(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
    key: Option<&str>,
    body: Value,
) -> Result<Value, ApiError> {
    request_json(
        client,
        Method::POST,
        endpoint(base_url, path),
        key,
        Some(body),
    )
    .await
}

fn require_key(config: &Config, flag: Option<&str>) -> CliResult<String> {
    config
        .resolve_api_key(flag)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| CliError::new("Not logged in. Run: polli auth login"))
}

fn sdk_client(config: &Config, key: &str) -> CliResult<PollinationsClient> {
    let client = PollinationsClient::new(PollinationsConfig {
        api_key: Some(key.to_string()),
        base_url: Some(config.base_url.clone()),
        ..Default::default()
    })
    .map_err(|error| CliError::new(error.to_string()))?;
    Ok(client
        .with_media_base_url(config.media_url.clone())
        .with_auth_base_url(config.enter_url.clone()))
}

fn emit_json<T: serde::Serialize + ?Sized>(value: &T) -> CliResult<()> {
    print_json(value).map_err(CliError::new)
}

async fn models(
    args: ModelsArgs,
    config: &Config,
    key: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if args.stats {
        return next::models_stats(args, config, key, mode).await;
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if let Some(search) = args.query.as_deref() {
        query.append_pair("query", search);
    }
    if let Some(source) = args.source {
        query.append_pair("source", source.as_str());
    }
    if let Some(reliability) = args.reliability {
        query.append_pair("reliability", reliability.as_str());
    }
    let query = query.finish();
    let path = if query.is_empty() {
        "/models".to_string()
    } else {
        format!("/models?{query}")
    };
    let client = reqwest::Client::new();
    let resolved_key = config.resolve_api_key(key).filter(|key| !key.is_empty());
    let value = get_json(&client, &config.base_url, &path, resolved_key.as_deref())
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch models: {}", error.message)))?;
    let mut models = value
        .as_array()
        .cloned()
        .ok_or_else(|| CliError::new("Failed to fetch models: expected an array"))?;
    let model_type = args.model_type.as_str();
    models.retain(|model| {
        model_type == "all" || model.get("category").and_then(Value::as_str) == Some(model_type)
    });
    if args.voices {
        models.retain(|model| {
            model
                .get("voices")
                .and_then(Value::as_array)
                .is_some_and(|voices| !voices.is_empty())
        });
    }

    if mode == OutputMode::Json {
        return emit_json(&models);
    }
    if models.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    if args.voices {
        for model in models {
            let name = string_field(&model, "name").unwrap_or("-");
            let voices = string_array(model.get("voices")).join(", ");
            println!("{name}: {voices}");
        }
        return Ok(());
    }

    let headers: &[&str] = if args.verbose {
        &[
            "name",
            "type",
            "publisher",
            "capabilities",
            "context",
            "pricing",
            "description",
        ]
    } else {
        &["name", "type", "capabilities", "description"]
    };
    let rows = models
        .iter()
        .map(|model| model_row(model, args.verbose))
        .collect::<Vec<_>>();
    print_table(headers, &rows);
    Ok(())
}

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn model_row(model: &Value, verbose: bool) -> Vec<String> {
    let name = string_field(model, "name").unwrap_or("-").to_string();
    let model_type = string_field(model, "category").unwrap_or("-").to_string();
    let capabilities = model_capabilities(model);
    let description = string_field(model, "description")
        .unwrap_or("-")
        .to_string();
    if !verbose {
        return vec![name, model_type, capabilities, description];
    }
    let publisher = string_field(model, "publisher").unwrap_or("-").to_string();
    let context = model
        .get("context_length")
        .and_then(Value::as_u64)
        .map(|length| format!("{}k", (length as f64 / 1000.0).round() as u64))
        .unwrap_or_else(|| "-".to_string());
    let pricing = model
        .get("pricing")
        .and_then(Value::as_object)
        .map(|pricing| {
            pricing
                .iter()
                .map(|(key, value)| {
                    let value = value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string());
                    format!("{key}={value}")
                })
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|pricing| !pricing.is_empty())
        .unwrap_or_else(|| "-".to_string());
    vec![
        name,
        model_type,
        publisher,
        capabilities,
        context,
        pricing,
        description,
    ]
}

fn model_capabilities(model: &Value) -> String {
    let mut capabilities = string_array(model.get("capabilities"));
    if string_array(model.get("input_modalities"))
        .iter()
        .any(|modality| modality == "image")
    {
        capabilities.push("vision".to_string());
    }
    capabilities.extend(string_array(model.get("video_capabilities")));
    if model
        .get("voices")
        .and_then(Value::as_array)
        .is_some_and(|voices| !voices.is_empty())
    {
        capabilities.push("voices".to_string());
    }
    if model.get("paid_only").and_then(Value::as_bool) == Some(true) {
        capabilities.push("paid".to_string());
    }
    if model.get("community").and_then(Value::as_bool) == Some(true) {
        capabilities.push("community".to_string());
    }
    if capabilities.is_empty() {
        "-".to_string()
    } else {
        capabilities.join(",")
    }
}

fn field_value<T: Clone>(field: &Field<T>) -> Option<T> {
    match field {
        Field::Value(value) => Some(value.clone()),
        Field::Null | Field::Undefined => None,
    }
}

fn make_message(role: &str, content: Value) -> CliResult<Message> {
    serde_json::from_value(json!({"role": role, "content": content}))
        .map_err(|error| CliError::new(format!("Invalid message: {error}")))
}

fn validate_http_urls(urls: &[String]) -> CliResult<()> {
    for value in urls {
        let valid = url::Url::parse(value)
            .ok()
            .is_some_and(|url| matches!(url.scheme(), "http" | "https"));
        if !valid {
            return Err(CliError::new(format!(
                "--image requires a public http(s) URL, not a local path: {value}"
            )));
        }
    }
    Ok(())
}

fn read_stdin_if_piped() -> CliResult<String> {
    if std::io::stdin().is_terminal() {
        return Ok(String::new());
    }
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| CliError::new(format!("Could not read stdin: {error}")))?;
    Ok(input.trim().to_string())
}

fn prepare_output_path(path: Option<&Path>) -> CliResult<()> {
    let Some(path) = path else {
        return Ok(());
    };
    let text = path.to_string_lossy();
    if text.trim().is_empty() {
        return Err(CliError::new("Cannot write to an empty output path"));
    }
    let separator = std::path::MAIN_SEPARATOR;
    if text.ends_with(separator) || (separator == '\\' && text.ends_with('/')) {
        return Err(CliError::new(format!(
            "Cannot write to {}: it is a directory, not a file",
            path.display()
        )));
    }
    if path.is_dir() {
        return Err(CliError::new(format!(
            "Cannot write to {}: it is a directory, not a file",
            path.display()
        )));
    }
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent).map_err(|error| {
            CliError::new(format!(
                "Cannot prepare output path {}: {error}",
                path.display()
            ))
        })?;
    }
    Ok(())
}

async fn gen_text(
    args: TextArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    validate_http_urls(&args.images)?;
    prepare_output_path(args.output.as_deref())?;
    let stdin_text = read_stdin_if_piped()?;
    let prompt = match args.prompt.as_deref() {
        Some(prompt) => prompt.to_string(),
        None if !stdin_text.is_empty() => stdin_text.clone(),
        None => {
            return Err(CliError::new(
                "No prompt provided. Pass as argument or pipe via stdin.",
            ))
        }
    };
    if prompt.is_empty() {
        return Err(CliError::new(
            "No prompt provided. Pass as argument or pipe via stdin.",
        ));
    }
    let system = if args.prompt.is_some() && !stdin_text.is_empty() {
        Some(match args.system.clone() {
            Some(system) => format!("{system}\n\nContext:\n{stdin_text}"),
            None => stdin_text,
        })
    } else {
        args.system.clone()
    };

    let mut messages = Vec::new();
    if let Some(system) = system {
        messages.push(make_message("system", json!(system))?);
    }
    if args.images.is_empty() {
        messages.push(make_message("user", json!(prompt))?);
    } else {
        let mut parts = vec![json!({"type": "text", "text": prompt})];
        parts.extend(
            args.images
                .iter()
                .map(|url| json!({"type": "image_url", "image_url": {"url": url}})),
        );
        messages.push(make_message("user", Value::Array(parts))?);
    }

    let mut options = ChatOptions {
        model: args.model.clone(),
        temperature: args.temperature,
        top_p: args.top_p,
        max_tokens: args.max_tokens,
        frequency_penalty: args.frequency_penalty,
        presence_penalty: args.presence_penalty,
        seed: args.seed,
        reasoning_effort: args.reasoning.map(Into::into),
        ..Default::default()
    };
    if args.json_response {
        options.response_format = Some(ResponseFormat::JsonObject(ResponseFormatJsonObject {
            r#type: ResponseFormatJsonObjectType::JsonObject,
        }));
    }

    let key = require_key(config, key_override)?;
    let client = sdk_client(config, &key)?;
    let use_stream = args.output.is_none()
        && (args.stream
            || (!args.no_stream && mode == OutputMode::Human && std::io::stdout().is_terminal()));
    if use_stream {
        return stream_text(client, messages, options, mode).await;
    }

    let response = client
        .chat(messages, options)
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let choice = response
        .choices
        .first()
        .ok_or_else(|| CliError::new("Chat completion returned no choices"))?;
    let content = field_value(&choice.message.content)
        .filter(|content| !content.is_empty())
        .or_else(|| field_value(&choice.message.refusal).filter(|content| !content.is_empty()))
        .unwrap_or_default();
    if matches!(choice.finish_reason, Field::Value(FinishReason::Length)) {
        warn_if_truncated();
    }
    write_text_result(
        mode,
        args.output.as_deref(),
        &content,
        &response.model,
        response.usage.as_ref().map(|usage| usage.total_tokens),
    )
}

async fn stream_text(
    client: PollinationsClient,
    messages: Vec<Message>,
    options: ChatOptions,
    mode: OutputMode,
) -> CliResult<()> {
    let stream = client
        .chat_stream(messages, options)
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let mut stream = stream;
    let mut content = String::new();
    let mut model = None;
    let mut tokens = None;
    let mut length_terminated = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| CliError::new(error.to_string()))?;
        model = Some(chunk.model.clone());
        if let Some(usage) = field_value(&chunk.usage) {
            tokens = Some(usage.total_tokens);
        }
        if let Some(choice) = chunk.choices.first() {
            if matches!(
                choice.finish_reason,
                Field::Value(StreamFinishReason::Length)
            ) {
                length_terminated = true;
            }
            for field in [&choice.delta.content, &choice.delta.refusal] {
                if let Some(text) = field_value(field).filter(|text| !text.is_empty()) {
                    content.push_str(&text);
                    if mode == OutputMode::Human {
                        print!("{text}");
                        let _ = std::io::stdout().flush();
                    }
                }
            }
        }
    }
    if length_terminated {
        warn_if_truncated();
    }
    if mode == OutputMode::Human {
        println!();
        Ok(())
    } else {
        emit_json(&json!({"content": content, "model": model, "tokens": tokens}))
    }
}

fn warn_if_truncated() {
    eprintln!("warn: The model reached its output token limit; the response may be truncated.");
}

fn write_text_result(
    mode: OutputMode,
    output: Option<&Path>,
    content: &str,
    model: &str,
    tokens: Option<u64>,
) -> CliResult<()> {
    if let Some(path) = output {
        std::fs::write(path, content).map_err(|error| {
            CliError::new(format!("Could not write {}: {error}", path.display()))
        })?;
        if mode == OutputMode::Json {
            return emit_json(&json!({
                "path": path.to_string_lossy(),
                "size": content.len(),
                "model": model,
                "tokens": tokens,
            }));
        }
        eprintln!("Saved to {}", path.display());
        return Ok(());
    }
    if mode == OutputMode::Json {
        return emit_json(&json!({"content": content, "model": model, "tokens": tokens}));
    }
    println!("{content}");
    Ok(())
}

async fn gen_image(
    args: ImageArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    validate_http_urls(&args.images)?;
    if args.estimate {
        return next::image_estimate(args, config, key_override, mode).await;
    }
    prepare_output_path(args.output.as_deref())?;
    let key = require_key(config, key_override)?;
    let client = sdk_client(config, &key)?;
    let options = ImageGenerateOptions {
        model: Some(args.model.clone()),
        width: args.width,
        height: args.height,
        resolution: args.resolution.clone(),
        seed: args.seed,
        safe: args.safe.then_some(true),
        output_format: args.format.map(Into::into),
        frame_count: args.frame_count,
        frame_duration_ms: args.frame_duration,
        reference_image: (!args.images.is_empty())
            .then(|| StringOrStrings::Strings(args.images.clone())),
        transparent: args.transparent.then_some(true),
        ..Default::default()
    };
    let response = client
        .image(&args.prompt, options)
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let content_type = response
        .content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let extension = match content_type.as_str() {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        _ => "png",
    };
    let output = args
        .output
        .unwrap_or_else(|| PathBuf::from(format!("image.{extension}")));
    std::fs::write(&output, &response.buffer)
        .map_err(|error| CliError::new(format!("Could not write {}: {error}", output.display())))?;
    let metadata = json!({
        "path": output.to_string_lossy(),
        "size": response.buffer.len(),
        "model": args.model.clone(),
    });
    if mode == OutputMode::Json {
        emit_json(&metadata)
    } else {
        eprintln!("path: {}", output.display());
        eprintln!("size: {}", response.buffer.len());
        eprintln!("model: {}", args.model);
        Ok(())
    }
}

fn assert_api_key(key: &str) -> CliResult<String> {
    let key = key.trim();
    if !key.starts_with("sk_") {
        return Err(CliError::new(
            "Invalid key format. Must start with sk_; pk_ App Keys only identify an app",
        ));
    }
    Ok(key.to_string())
}

fn read_token_from_stdin() -> CliResult<String> {
    if std::io::stdin().is_terminal() {
        return Err(CliError::new(
            "--with-token expects a key on stdin, e.g. printf '%s' \"$KEY\" | polli auth login --with-token",
        ));
    }
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| CliError::new(format!("Could not read stdin: {error}")))?;
    assert_api_key(&input)
}

async fn auth_login(
    args: LoginArgs,
    config: &Config,
    mode: OutputMode,
    browser: &dyn BrowserOpener,
) -> CliResult<()> {
    if args.token.is_some() && args.with_token {
        return Err(CliError::new(
            "Use either --token or --with-token, not both",
        ));
    }
    if let Some(token) = args.token {
        let key = assert_api_key(&token)?;
        return authenticate_with_key(&key, config, mode).await;
    }
    if args.with_token {
        let key = read_token_from_stdin()?;
        return authenticate_with_key(&key, config, mode).await;
    }
    device_login(config, mode, args.no_browser, browser).await
}

async fn authenticate_with_key(key: &str, config: &Config, mode: OutputMode) -> CliResult<()> {
    let client = reqwest::Client::new();
    match get_json(&client, &config.base_url, "/account/key", Some(key)).await {
        Ok(value) if value.get("valid").and_then(Value::as_bool) == Some(true) => {}
        Ok(_) => return Err(CliError::new("Invalid API key. Nothing was saved.")),
        Err(error) if error.status == Some(StatusCode::UNAUTHORIZED.as_u16()) => {
            return Err(CliError::new("Invalid API key. Nothing was saved."))
        }
        Err(error) => {
            return Err(CliError::new(format!(
                "Could not verify API key. Nothing was saved: {}",
                error.message
            )))
        }
    }
    complete_login(
        &client,
        key,
        config,
        mode,
        "Authenticated. Key stored.",
        false,
    )
    .await
}

async fn complete_login(
    client: &reqwest::Client,
    key: &str,
    config: &Config,
    mode: OutputMode,
    success_message: &str,
    device_flow: bool,
) -> CliResult<()> {
    config.save_credentials(key).map_err(CliError::new)?;
    if mode == OutputMode::Human {
        eprintln!("{success_message}");
    }
    match get_json(client, &config.base_url, "/account/profile", Some(key)).await {
        Ok(profile) if !profile.is_null() => {
            if mode == OutputMode::Human {
                eprintln!("Logged in as {}", profile_name(&profile));
            }
        }
        Ok(_) => {
            if mode == OutputMode::Human && device_flow {
                eprintln!("Key stored. Could not fetch profile, but auth is complete.");
            } else if mode == OutputMode::Human {
                eprintln!("Key verified, but profile details are unavailable.");
            }
        }
        Err(_) if mode == OutputMode::Human && device_flow => {
            eprintln!("Key stored. Could not fetch profile, but auth is complete.");
        }
        Err(_) if mode == OutputMode::Human => {
            eprintln!("Key verified, but profile details are unavailable.");
        }
        Err(_) => {}
    }
    if mode == OutputMode::Json {
        emit_json(&json!({"authenticated": true}))
    } else {
        Ok(())
    }
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_uri_complete: String,
    expires_in: u64,
    interval: u64,
}

async fn device_login(
    config: &Config,
    mode: OutputMode,
    no_browser: bool,
    browser: &dyn BrowserOpener,
) -> CliResult<()> {
    let client = reqwest::Client::new();
    if mode == OutputMode::Human {
        eprintln!("Requesting device code...");
    }
    let mut body = json!({"scope": "generate profile usage machines"});
    if let Some(client_id) = config.login_client_id.as_deref() {
        body["client_id"] = json!(client_id);
    }
    let value = post_json(&client, &config.enter_url, "/api/device/code", None, body)
        .await
        .map_err(|error| {
            CliError::new(format!("Failed to start device flow: {}", error.message))
        })?;
    let device: DeviceCode = serde_json::from_value(value)
        .map_err(|error| CliError::new(format!("Invalid device flow response: {error}")))?;
    eprintln!(
        "\nYour code: {}\n\nOpen this URL in your browser:\n  {}",
        device.user_code, device.verification_uri_complete
    );
    if !no_browser && browser.open(&device.verification_uri_complete).is_err() {
        if mode == OutputMode::Human {
            eprintln!("Could not open browser automatically.");
        }
    }
    if mode == OutputMode::Human {
        eprintln!("Waiting for approval...");
    }

    let deadline = Instant::now() + Duration::from_secs(device.expires_in);
    let mut interval = device.interval.max(5);
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(CliError::new(
                "Code expired. Run `polli auth login` to try again.",
            ));
        }
        let sleep_for = std::cmp::min(Duration::from_secs(interval), deadline.duration_since(now));
        tokio::time::sleep(sleep_for).await;
        if Instant::now() >= deadline {
            return Err(CliError::new(
                "Code expired. Run `polli auth login` to try again.",
            ));
        }
        let result = post_json(
            &client,
            &config.enter_url,
            "/api/device/token",
            None,
            json!({
                "device_code": device.device_code,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            }),
        )
        .await;
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                if let Some(body) = error.body {
                    body
                } else if error.status.is_none() {
                    interval = interval.saturating_mul(2);
                    continue;
                } else {
                    return Err(CliError::new(format!("Login failed: {}", error.message)));
                }
            }
        };
        if let Some(key) = value.get("access_token").and_then(Value::as_str) {
            let key = assert_api_key(key)?;
            return complete_login(&client, &key, config, mode, "Authenticated!", true).await;
        }
        let error = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        match error {
            "authorization_pending" => {}
            "slow_down" => interval = interval.saturating_add(5),
            "access_denied" => {
                return Err(CliError::new(
                    "Access denied. You declined the authorization.",
                ))
            }
            _ => {
                let description = value
                    .get("error_description")
                    .and_then(Value::as_str)
                    .unwrap_or(error);
                return Err(CliError::new(format!("Login failed: {description}")));
            }
        }
    }
}

fn auth_logout(config: &Config, mode: OutputMode) -> CliResult<()> {
    config.clear_credentials().map_err(CliError::new)?;
    let authenticated = config
        .env_api_key
        .as_deref()
        .is_some_and(|key| !key.is_empty());
    if mode == OutputMode::Human {
        eprintln!("Logged out. Credentials cleared.");
        if authenticated {
            eprintln!("POLLINATIONS_API_KEY is still set and stays in use.");
        }
        Ok(())
    } else {
        emit_json(&json!({"authenticated": authenticated, "cleared": true}))
    }
}

fn profile_name(profile: &Value) -> String {
    string_field(profile, "githubUsername")
        .or_else(|| string_field(profile, "name"))
        .unwrap_or("unknown")
        .to_string()
}

fn base_status(target: &AuthTarget) -> Value {
    json!({
        "environment": target.environment,
        "host": target.host,
        "login_host": target.login_host,
    })
}

#[allow(clippy::too_many_arguments)]
fn add_status_fields(
    value: &mut Value,
    mode: OutputMode,
    authenticated: Value,
    key: Option<String>,
    name: Option<String>,
    wallet: Option<f64>,
    key_budget: Option<f64>,
    status: Option<&str>,
    message: Option<&str>,
) {
    value["authenticated"] = authenticated.clone();
    if let Some(key) = key {
        value["key"] = json!(key);
    }
    if let Some(name) = name {
        value["name"] = json!(name);
    }
    if authenticated == Value::Bool(true) {
        if mode == OutputMode::Json {
            value["pollen"] = wallet
                .map(|amount| json!(amount))
                .unwrap_or_else(|| json!("unknown"));
        } else {
            value["balance"] = json!(wallet
                .map(format_dollars)
                .unwrap_or_else(|| "unknown".to_string()));
        }
        if let Some(budget) = key_budget {
            value["key_budget"] = if mode == OutputMode::Json {
                json!(budget)
            } else {
                json!(format_dollars(budget))
            };
        }
    }
    if let Some(status) = status {
        value["status"] = json!(status);
    }
    if let Some(message) = message {
        value["message"] = json!(message);
    }
}

fn emit_status(value: &Value, mode: OutputMode) -> CliResult<()> {
    match mode {
        OutputMode::Json => emit_json(value),
        OutputMode::Human => {
            print_object(value);
            Ok(())
        }
    }
}

async fn auth_status(
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let target = config.auth_target();
    let Some(key) = config
        .resolve_api_key(key_override)
        .filter(|key| !key.is_empty())
    else {
        let mut value = base_status(&target);
        add_status_fields(
            &mut value,
            mode,
            json!(false),
            None,
            None,
            None,
            None,
            None,
            Some("Not logged in. Run: polli auth login"),
        );
        emit_status(&value, mode)?;
        return Err(CliError::silent(1));
    };
    let masked = mask_key(&key);
    let client = reqwest::Client::new();
    let profile_result = get_json(&client, &config.base_url, "/account/profile", Some(&key)).await;
    let balance_result = get_json(&client, &config.base_url, "/account/balance", Some(&key)).await;
    let rejected = [&profile_result, &balance_result]
        .into_iter()
        .any(|result| matches!(result, Err(error) if error.status == Some(StatusCode::UNAUTHORIZED.as_u16())));
    if rejected {
        let mut value = base_status(&target);
        add_status_fields(
            &mut value,
            mode,
            json!(false),
            Some(masked),
            None,
            None,
            None,
            Some("API key rejected. Run: polli auth login"),
            None,
        );
        emit_status(&value, mode)?;
        return Err(CliError::silent(1));
    }
    let profile = profile_result.ok().filter(|value| !value.is_null());
    let balance = balance_result.ok().filter(|value| !value.is_null());
    if profile.is_none() && balance.is_none() {
        let mut value = base_status(&target);
        add_status_fields(
            &mut value,
            mode,
            Value::Null,
            Some(masked),
            None,
            None,
            None,
            Some("Could not verify API key. Retry later."),
            None,
        );
        emit_status(&value, mode)?;
        return Err(CliError::silent(1));
    }

    let wallet = balance.as_ref().and_then(|balance| {
        balance
            .get("accountBalance")
            .and_then(|account| account.get("total"))
            .and_then(Value::as_f64)
    });
    let balance_amount = balance
        .as_ref()
        .and_then(|balance| balance.get("balance"))
        .and_then(Value::as_f64);
    let key_budget = balance_amount.filter(|amount| Some(*amount) != wallet);
    let name = profile.as_ref().map(profile_name);
    let mut value = base_status(&target);
    add_status_fields(
        &mut value,
        mode,
        json!(true),
        Some(masked),
        name,
        wallet,
        key_budget,
        None,
        None,
    );
    emit_status(&value, mode)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::RecordingBrowser;
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        path::Path,
        thread,
        time::Duration,
    };

    fn config_at(directory: &Path, url: &str) -> Config {
        Config {
            environment: "custom".to_string(),
            base_url: url.to_string(),
            enter_url: url.to_string(),
            media_url: url.to_string(),
            config_dir: directory.join(".pollinations"),
            credentials_file: directory.join(".pollinations/credentials.json"),
            env_api_key: None,
            login_client_id: Some("pk_test".to_string()),
        }
    }

    fn device_response(verification_uri_complete: &str) -> Value {
        json!({
            "device_code": "device-test",
            "user_code": "ABCD",
            "verification_uri_complete": verification_uri_complete,
            "expires_in": 0,
            "interval": 0
        })
    }

    fn serve_device_code(response: Value) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = serde_json::to_vec(&response).unwrap();
        let handle = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            read_request(&mut socket);
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(headers.as_bytes()).unwrap();
            socket.write_all(&body).unwrap();
        });
        (format!("http://{address}"), handle)
    }

    fn read_request(socket: &mut TcpStream) {
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut data = Vec::new();
        let mut buffer = [0_u8; 4096];
        let header_end = loop {
            if let Some(index) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                break index;
            }
            let count = socket.read(&mut buffer).unwrap();
            assert!(count > 0, "connection closed before request headers");
            data.extend_from_slice(&buffer[..count]);
        };
        let head = String::from_utf8_lossy(&data[..header_end]);
        let content_length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or(0);
        let body_start = header_end + 4;
        while data.len() < body_start + content_length {
            let count = socket.read(&mut buffer).unwrap();
            assert!(count > 0, "connection closed before request body");
            data.extend_from_slice(&buffer[..count]);
        }
    }

    #[tokio::test]
    async fn device_login_opens_verification_url_with_mock_browser() {
        let verification = "http://login.fixture/verify?user_code=ABCD&client_id=pk_test";
        let (url, server) = serve_device_code(device_response(verification));
        let home = tempfile::tempdir().unwrap();
        let config = config_at(home.path(), &url);
        let browser = RecordingBrowser::new();
        let error = device_login(&config, OutputMode::Json, false, &browser)
            .await
            .unwrap_err();
        assert!(error.message.contains("Code expired"));
        assert_eq!(browser.urls(), vec![verification.to_string()]);
        server.join().unwrap();
        assert!(!config.credentials_file.exists());
    }

    #[tokio::test]
    async fn device_login_no_browser_skips_opener() {
        let verification = "http://login.fixture/verify?user_code=ABCD";
        let (url, server) = serve_device_code(device_response(verification));
        let home = tempfile::tempdir().unwrap();
        let config = config_at(home.path(), &url);
        let browser = RecordingBrowser::new();
        device_login(&config, OutputMode::Json, true, &browser)
            .await
            .unwrap_err();
        assert!(browser.urls().is_empty());
        server.join().unwrap();
    }

    #[tokio::test]
    async fn device_login_browser_failure_is_non_fatal() {
        let verification = "http://login.fixture/verify?user_code=ABCD";
        let (url, server) = serve_device_code(device_response(verification));
        let home = tempfile::tempdir().unwrap();
        let config = config_at(home.path(), &url);
        let browser = RecordingBrowser::failing();
        let error = device_login(&config, OutputMode::Json, false, &browser)
            .await
            .unwrap_err();
        assert!(error.message.contains("Code expired"));
        assert_eq!(browser.urls(), vec![verification.to_string()]);
        server.join().unwrap();
    }
}
