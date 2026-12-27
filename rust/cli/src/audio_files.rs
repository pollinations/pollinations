use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

use clap::Args;
use serde_json::{json, Value};

use crate::{
    account::{send_raw, RawResponse},
    config::Config,
    discovery::mime_type,
    endpoint,
    generation::media_metadata,
    output::OutputMode,
    prepare_output_path, require_key, CliError, CliResult,
};

async fn multipart(
    config: &Config,
    key: &str,
    path: &str,
    file_field: &str,
    file: &Path,
    options: Vec<(&str, String)>,
) -> CliResult<RawResponse> {
    let bytes = std::fs::read(file)
        .map_err(|error| CliError::new(format!("Could not read {}: {error}", file.display())))?;
    let name = file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(name)
        .mime_str(mime_type(file))
        .map_err(|error| CliError::new(error.to_string()))?;
    let mut form = reqwest::multipart::Form::new().part(file_field.to_string(), part);
    for (name, value) in options {
        form = form.text(name.to_string(), value);
    }
    let request = reqwest::Client::new()
        .post(endpoint(&config.base_url, path))
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
        .multipart(form);
    send_raw(request).await
}

#[derive(Args)]
pub struct TranscribeArgs {
    /// Audio file path
    file: PathBuf,
    #[arg(long, default_value = "whisper")]
    model: String,
    #[arg(long)]
    language: Option<String>,
    #[arg(long)]
    prompt: Option<String>,
    #[arg(long)]
    temperature: Option<f64>,
}

pub(crate) async fn transcribe(
    args: TranscribeArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if args
        .temperature
        .is_some_and(|temperature| !(0.0..=1.0).contains(&temperature))
    {
        return Err(CliError::new("--temperature must be between 0 and 1"));
    }
    let key = require_key(config, key_override)?;
    if mode == OutputMode::Human {
        eprintln!("Transcribing...");
    }
    let mut options = vec![("model", args.model)];
    if let Some(language) = args.language.as_deref() {
        options.push(("language", language.to_string()));
    }
    if let Some(prompt) = args.prompt.as_deref() {
        options.push(("prompt", prompt.to_string()));
    }
    if let Some(temperature) = args.temperature {
        options.push(("temperature", temperature.to_string()));
    }
    let response = multipart(
        config,
        &key,
        "/v1/audio/transcriptions",
        "file",
        &args.file,
        options,
    )
    .await
    .map_err(|error| CliError::new(error.message))?;
    let value: Value = serde_json::from_slice(&response.body)
        .map_err(|error| CliError::new(format!("Invalid transcription response: {error}")))?;
    if mode == OutputMode::Json {
        crate::emit_json(&value)
    } else {
        println!(
            "{}",
            value.get("text").and_then(Value::as_str).unwrap_or("")
        );
        Ok(())
    }
}

#[derive(Args)]
pub struct AudioVoiceChangeArgs {
    /// Source audio file path
    file: PathBuf,
    #[arg(long, default_value = "alloy")]
    voice: String,
    #[arg(long)]
    model: Option<String>,
    #[arg(long, default_value = "mp3")]
    format: String,
    #[arg(long)]
    output: Option<PathBuf>,
}

pub(crate) async fn audio_voice_change(
    args: AudioVoiceChangeArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let output = args
        .output
        .clone()
        .unwrap_or_else(|| PathBuf::from(format!("voice.{}", args.format)));
    prepare_output_path(Some(&output))?;
    let key = require_key(config, key_override)?;
    if mode == OutputMode::Human {
        eprintln!("Transforming voice...");
    }
    let mut options = vec![("voice", args.voice.clone())];
    if let Some(model) = args.model.as_deref() {
        options.push(("model", model.to_string()));
    }
    if args.format != "mp3" {
        options.push(("response_format", args.format.clone()));
    }
    let response = multipart(
        config,
        &key,
        "/v1/audio/voice-changer",
        "audio",
        &args.file,
        options,
    )
    .await
    .map_err(|error| CliError::new(error.message))?;
    std::fs::write(&output, &response.body)
        .map_err(|error| CliError::new(format!("Could not write {}: {error}", output.display())))?;
    media_metadata(
        mode,
        json!({
            "path": output.to_string_lossy(),
            "size": response.body.len(),
            "voice": args.voice,
            "model": args.model.unwrap_or_else(|| "elevenlabs/eleven-multilingual-sts-v2".to_string()),
        }),
    )
}

#[derive(Args)]
pub struct AudioIsolateArgs {
    /// Source audio or video file path
    file: PathBuf,
    #[arg(long)]
    model: Option<String>,
    #[arg(long, default_value = "isolated.mp3")]
    output: PathBuf,
}

pub(crate) async fn audio_isolate(
    args: AudioIsolateArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    prepare_output_path(Some(&args.output))?;
    let key = require_key(config, key_override)?;
    if mode == OutputMode::Human {
        eprintln!("Isolating speech...");
    }
    let options = args
        .model
        .as_deref()
        .map(|model| vec![("model", model.to_string())])
        .unwrap_or_default();
    let response = multipart(
        config,
        &key,
        "/v1/audio/voice-isolator",
        "audio",
        &args.file,
        options,
    )
    .await
    .map_err(|error| CliError::new(error.message))?;
    std::fs::write(&args.output, &response.body).map_err(|error| {
        CliError::new(format!(
            "Could not write {}: {error}",
            args.output.display()
        ))
    })?;
    media_metadata(
        mode,
        json!({
            "path": args.output.to_string_lossy(),
            "size": response.body.len(),
            "model": args.model.unwrap_or_else(|| "elevenlabs/voice-isolator".to_string()),
        }),
    )
}

#[derive(Args)]
pub struct AudioStemsArgs {
    /// Source audio file path
    file: PathBuf,
    /// 2 or 6 stems
    #[arg(long, default_value = "2")]
    stems: u32,
    #[arg(long)]
    model: Option<String>,
    /// Folder for the stems
    #[arg(long)]
    output: Option<PathBuf>,
}

pub(crate) async fn audio_stems(
    args: AudioStemsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if !matches!(args.stems, 2 | 6) {
        return Err(CliError::new("--stems must be 2 or 6"));
    }
    let directory = args.output.clone().unwrap_or_else(|| {
        let file = &args.file;
        let stem = file.file_stem().unwrap_or_default().to_string_lossy();
        file.parent()
            .unwrap_or_else(|| Path::new(""))
            .join(format!("{stem}-stems"))
    });
    std::fs::create_dir_all(&directory).map_err(|error| {
        CliError::new(format!(
            "Cannot write stems to {}: {error}",
            directory.display()
        ))
    })?;
    let key = require_key(config, key_override)?;
    if mode == OutputMode::Human {
        eprintln!("Separating stems...");
    }
    let variation = if args.stems == 2 {
        "two_stems_v1"
    } else {
        "six_stems_v1"
    };
    let mut options = vec![("stem_variation_id", variation.to_string())];
    if let Some(model) = args.model.as_deref() {
        options.push(("model", model.to_string()));
    }
    let response = multipart(
        config,
        &key,
        "/alpha/audio/stem-separation",
        "file",
        &args.file,
        options,
    )
    .await
    .map_err(|error| CliError::new(error.message))?;
    let files = unzip_files(&response.body, &directory)?;
    media_metadata(
        mode,
        json!({
            "path": directory.to_string_lossy(),
            "files": files,
            "model": args.model.unwrap_or_else(|| "elevenlabs/stem-separation".to_string()),
        }),
    )
}

fn unzip_files(bytes: &[u8], directory: &Path) -> CliResult<Vec<String>> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| CliError::new("Stem separation did not return a ZIP file"))?;
    let mut files = Vec::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| CliError::new(error.to_string()))?;
        if entry.is_dir() {
            continue;
        }
        let name = Path::new(entry.name())
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        if name.is_empty() {
            continue;
        }
        let mut data = Vec::new();
        entry
            .read_to_end(&mut data)
            .map_err(|error| CliError::new(error.to_string()))?;
        let path = directory.join(&name);
        std::fs::write(&path, data).map_err(|error| {
            CliError::new(format!("Could not write {}: {error}", path.display()))
        })?;
        files.push(path.to_string_lossy().to_string());
    }
    Ok(files)
}
