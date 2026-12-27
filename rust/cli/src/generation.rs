use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use clap::Args;
use reqwest::Method;
use serde_json::{json, Value};

use crate::{
    account::{encode_segment, json_request, send_raw, RawResponse},
    config::Config,
    endpoint,
    next::{media_estimate, MediaEstimateArgs, MediaKind},
    output::OutputMode,
    player::{AudioPlayer, SystemAudioPlayer},
    prepare_output_path, read_stdin_if_piped, require_key, validate_http_urls, CliError, CliResult,
};

fn display(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Array(values) => values.iter().map(display).collect::<Vec<_>>().join(","),
        _ => value.to_string(),
    }
}

pub(crate) fn media_metadata(mode: OutputMode, metadata: Value) -> CliResult<()> {
    if mode == OutputMode::Json {
        return crate::emit_json(&metadata);
    }
    if let Some(object) = metadata.as_object() {
        for (key, value) in object {
            if !value.is_null() {
                eprintln!("{key}: {}", display(value));
            }
        }
    }
    Ok(())
}

async fn binary_get(config: &Config, key: &str, path: &str) -> CliResult<RawResponse> {
    let request = reqwest::Client::new()
        .get(endpoint(&config.base_url, path))
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
        .header(
            "X-Polli-Client",
            concat!("pollinations-cli/", env!("CARGO_PKG_VERSION")),
        );
    send_raw(request).await
}

fn write_file(path: &Path, bytes: &[u8]) -> CliResult<()> {
    std::fs::write(path, bytes)
        .map_err(|error| CliError::new(format!("Could not write {}: {error}", path.display())))
}

#[derive(Args, Default)]
pub struct AudioArgs {
    /// Text to speak (or pipe via stdin)
    text: Option<String>,
    #[arg(long)]
    voice: Option<String>,
    #[arg(long)]
    format: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    duration: Option<f64>,
    #[arg(long)]
    instrumental: bool,
    #[arg(long)]
    negative_prompt: Option<String>,
    #[arg(long)]
    steps: Option<u32>,
    #[arg(long)]
    seed: Option<i64>,
    #[arg(long)]
    output: Option<PathBuf>,
    /// Play the audio after saving (platform player)
    #[arg(long)]
    play: bool,
    #[arg(long)]
    timestamps: bool,
}

pub(crate) async fn audio(
    args: AudioArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    audio_with_player(args, config, key_override, mode, &SystemAudioPlayer).await
}

pub(crate) async fn audio_with_player(
    args: AudioArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
    player: &dyn AudioPlayer,
) -> CliResult<()> {
    if args.timestamps
        && (args.duration.is_some()
            || args.instrumental
            || args.negative_prompt.is_some()
            || args.steps.is_some())
    {
        return Err(CliError::new(
            "--timestamps cannot be combined with --duration, --instrumental, --negative-prompt or --steps",
        ));
    }
    if let Some(steps) = args.steps {
        let (min, max) = if args.model.as_deref() == Some("stability-ai/stable-audio-3") {
            (4, 8)
        } else {
            (1, 100)
        };
        if !(min..=max).contains(&steps) {
            return Err(CliError::new(format!(
                "--steps must be between {min} and {max}"
            )));
        }
    }
    let format = args.format.clone().unwrap_or_else(|| "mp3".to_string());
    if !matches!(
        format.as_str(),
        "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm"
    ) {
        return Err(CliError::new("Unsupported audio format"));
    }
    let input = match args.text.as_deref() {
        Some(text) => text.to_string(),
        None => read_stdin_if_piped()?,
    };
    if input.is_empty() {
        return Err(CliError::new(
            "No text provided. Pass as argument or pipe via stdin.",
        ));
    }
    let key = require_key(config, key_override)?;
    let mut output = args
        .output
        .clone()
        .unwrap_or_else(|| PathBuf::from(format!("speech.{format}")));
    prepare_output_path(Some(&output))?;
    let alignment_path = args
        .timestamps
        .then(|| PathBuf::from(format!("{}.json", output.display())));
    if let Some(path) = alignment_path.as_deref() {
        prepare_output_path(Some(path))?;
    }
    if mode == OutputMode::Human {
        eprintln!("Generating audio...");
    }

    let (bytes, content_type, alignment) = if args.timestamps {
        let mut body = json!({"input": input});
        if let Some(voice) = args.voice.as_deref() {
            body["voice"] = json!(voice);
        }
        if let Some(model) = args.model.as_deref() {
            body["model"] = json!(model);
        }
        if args.format.is_some() {
            body["response_format"] = json!(format);
        }
        if let Some(seed) = args.seed {
            body["seed"] = json!(seed);
        }
        let response = json_request(
            config,
            &key,
            Method::POST,
            "/v1/audio/speech/with-timestamps",
            Some(body),
        )
        .await
        .map_err(|error| CliError::new(error.message))?;
        let audio = response
            .get("audio_base64")
            .and_then(Value::as_str)
            .unwrap_or("");
        let bytes = BASE64
            .decode(audio)
            .map_err(|_| CliError::new("The response contained no audio."))?;
        if bytes.is_empty() {
            return Err(CliError::new("The response contained no audio."));
        }
        let alignment = json!({"alignment": response.get("alignment"), "normalized_alignment": response.get("normalized_alignment")});
        (bytes, None, Some(alignment))
    } else {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        if let Some(voice) = args.voice.as_deref() {
            query.append_pair("voice", voice);
        }
        if args.format.is_some() {
            query.append_pair("response_format", &format);
        }
        if let Some(model) = args.model.as_deref() {
            query.append_pair("model", model);
        }
        if let Some(duration) = args.duration {
            query.append_pair("duration", &duration.to_string());
        }
        if args.instrumental {
            query.append_pair("instrumental", "true");
        }
        if let Some(prompt) = args.negative_prompt.as_deref() {
            query.append_pair("negative_prompt", prompt);
        }
        if let Some(steps) = args.steps {
            query.append_pair("steps", &steps.to_string());
        }
        if let Some(seed) = args.seed {
            query.append_pair("seed", &seed.to_string());
        }
        let path = format!("/audio/{}?{}", encode_segment(&input), query.finish());
        let response = binary_get(config, &key, &path)
            .await
            .map_err(|error| CliError::new(error.message))?;
        let content_type = response.content_type.unwrap_or_default();
        if args.output.is_none()
            && content_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("audio/wav")
        {
            output = PathBuf::from("speech.wav");
        }
        (response.body, Some(content_type), None)
    };
    if let Some(alignment) = alignment {
        let path = alignment_path.as_deref().unwrap();
        let bytes = serde_json::to_vec_pretty(&alignment)
            .map_err(|error| CliError::new(error.to_string()))?;
        write_file(path, &bytes)?;
    }
    write_file(&output, &bytes)?;
    let mut metadata = json!({"path": output.to_string_lossy(), "size": bytes.len()});
    if let Some(voice) = args.voice.as_deref() {
        metadata["voice"] = json!(voice);
    }
    if let Some(path) = alignment_path.as_deref() {
        metadata["timestamps"] = json!(path.to_string_lossy());
    }
    let _ = content_type;
    media_metadata(mode, metadata)?;
    if args.play {
        if mode == OutputMode::Human {
            eprintln!("Playing...");
        }
        player.play(&output).map_err(|_| {
            CliError::new("Audio playback failed. Check the saved file and player installation.")
        })?;
    }
    Ok(())
}

#[derive(Args)]
pub struct VideoArgs {
    prompt: String,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    width: Option<u32>,
    #[arg(long)]
    height: Option<u32>,
    #[arg(long)]
    resolution: Option<String>,
    #[arg(long)]
    duration: Option<u64>,
    #[arg(long)]
    aspect_ratio: Option<String>,
    #[arg(long, conflicts_with = "no_audio")]
    audio: bool,
    #[arg(long)]
    no_audio: bool,
    #[arg(long)]
    seed: Option<i64>,
    #[arg(long)]
    safe: bool,
    #[arg(long = "image")]
    images: Vec<String>,
    #[arg(long)]
    reference_images: Vec<String>,
    #[arg(long)]
    reference_videos: Vec<String>,
    #[arg(long)]
    reference_audios: Vec<String>,
    #[arg(long, default_value = "video.mp4")]
    output: PathBuf,
    /// Show the estimated cost without generating
    #[arg(long)]
    estimate: bool,
}

pub(crate) async fn video(
    args: VideoArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if args
        .duration
        .is_some_and(|duration| !(1..=120).contains(&duration))
    {
        return Err(CliError::new(
            "--duration must be an integer between 1 and 120",
        ));
    }
    if args.estimate
        && (!args.reference_images.is_empty()
            || !args.reference_videos.is_empty()
            || !args.reference_audios.is_empty())
    {
        return Err(CliError::new(
            "--estimate does not support video guidance references",
        ));
    }
    validate_http_urls(&args.images)?;
    validate_http_urls(&args.reference_images)?;
    validate_http_urls(&args.reference_videos)?;
    validate_http_urls(&args.reference_audios)?;
    if args.estimate {
        return media_estimate(
            MediaEstimateArgs {
                kind: MediaKind::Video,
                model: args
                    .model
                    .clone()
                    .unwrap_or_else(|| "google/veo-3.1-fast".to_string()),
                width: args.width,
                height: args.height,
                resolution: args.resolution.clone(),
                duration: args.duration,
                audio: args.audio,
                images: args.images.clone(),
                safe: args.safe,
            },
            config,
            key_override,
            mode,
        )
        .await;
    }
    prepare_output_path(Some(&args.output))?;
    let key = require_key(config, key_override)?;
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if let Some(model) = args.model.as_deref() {
        query.append_pair("model", model);
    }
    if let Some(width) = args.width {
        query.append_pair("width", &width.to_string());
    }
    if let Some(height) = args.height {
        query.append_pair("height", &height.to_string());
    }
    if let Some(resolution) = args.resolution.as_deref() {
        query.append_pair("resolution", resolution);
    }
    if let Some(duration) = args.duration {
        query.append_pair("duration", &duration.to_string());
    }
    if let Some(ratio) = args.aspect_ratio.as_deref() {
        query.append_pair("aspectRatio", ratio);
    }
    if args.audio {
        query.append_pair("audio", "true");
    }
    if args.no_audio {
        query.append_pair("audio", "false");
    }
    if let Some(seed) = args.seed {
        query.append_pair("seed", &seed.to_string());
    }
    if args.safe {
        query.append_pair("safe", "true");
    }
    for (name, values) in [
        ("image", &args.images),
        ("reference_images", &args.reference_images),
        ("reference_videos", &args.reference_videos),
        ("reference_audios", &args.reference_audios),
    ] {
        if !values.is_empty() {
            query.append_pair(name, &values.join("|"));
        }
    }
    let path = format!("/video/{}?{}", encode_segment(&args.prompt), query.finish());
    if mode == OutputMode::Human {
        eprintln!("Generating video (this can take up to 60s)...");
    }
    let response = binary_get(config, &key, &path)
        .await
        .map_err(|error| CliError::new(error.message))?;
    write_file(&args.output, &response.body)?;
    let mut metadata = json!({"path": args.output.to_string_lossy(), "size": response.body.len()});
    if let Some(model) = args.model.as_deref() {
        metadata["model"] = json!(model);
    }
    media_metadata(mode, metadata)
}

#[derive(Args)]
pub struct Model3dArgs {
    prompt: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    resolution: Option<String>,
    #[arg(long)]
    seed: Option<i64>,
    #[arg(long)]
    safe: bool,
    #[arg(long = "image")]
    images: Vec<String>,
    #[arg(long)]
    output: Option<PathBuf>,
}

pub(crate) async fn model3d(
    args: Model3dArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    validate_http_urls(&args.images)?;
    if args.prompt.is_none() && args.images.is_empty() {
        return Err(CliError::new("Provide a prompt, --image, or both."));
    }
    let model = args.model.clone().unwrap_or_else(|| {
        if args.images.is_empty() {
            "hyper3d/rodin-2.5".to_string()
        } else {
            "microsoft/trellis-2".to_string()
        }
    });
    if let Some(output) = args.output.as_deref() {
        prepare_output_path(Some(output))?;
    }
    let key = require_key(config, key_override)?;
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("model", &model);
    if let Some(resolution) = args.resolution.as_deref() {
        query.append_pair("resolution", resolution);
    }
    if let Some(seed) = args.seed {
        query.append_pair("seed", &seed.to_string());
    }
    if args.safe {
        query.append_pair("safe", "true");
    }
    if !args.images.is_empty() {
        query.append_pair("image", &args.images.join("|"));
    }
    let prompt = args.prompt.as_deref().unwrap_or("model");
    let path = format!("/3d/{}?{}", encode_segment(prompt), query.finish());
    if mode == OutputMode::Human {
        eprintln!("Generating 3D model (this can take a while)...");
    }
    let response = binary_get(config, &key, &path)
        .await
        .map_err(|error| CliError::new(error.message))?;
    let content_type = response.content_type.unwrap_or_default();
    let extension = if content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("model/ply")
    {
        "ply"
    } else {
        "glb"
    };
    let output = args
        .output
        .unwrap_or_else(|| PathBuf::from(format!("model.{extension}")));
    write_file(&output, &response.body)?;
    media_metadata(
        mode,
        json!({"path": output.to_string_lossy(), "size": response.body.len(), "model": model}),
    )
}

#[derive(Args)]
pub struct EmbeddingsArgs {
    inputs: Vec<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    dimensions: Option<u64>,
    #[arg(long)]
    task_type: Option<String>,
    #[arg(long)]
    input_type: Option<String>,
}

pub(crate) async fn embeddings(
    args: EmbeddingsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let inputs = if args.inputs.is_empty() {
        read_stdin_if_piped()?
            .lines()
            .map(str::to_string)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
    } else {
        args.inputs.clone()
    };
    if inputs.is_empty() {
        return Err(CliError::new(
            "No input provided. Pass as arguments or pipe via stdin.",
        ));
    }
    if inputs.len() > 32 {
        return Err(CliError::new("Embeddings accepts at most 32 inputs"));
    }
    if args
        .dimensions
        .is_some_and(|dimensions| !(128..=4096).contains(&dimensions))
    {
        return Err(CliError::new("--dimensions must be between 128 and 4096"));
    }
    let key = require_key(config, key_override)?;
    let mut body = json!({"input": inputs});
    if let Some(model) = args.model.as_deref() {
        body["model"] = json!(model);
    }
    if let Some(dimensions) = args.dimensions {
        body["dimensions"] = json!(dimensions);
    }
    if let Some(task_type) = args.task_type.as_deref() {
        body["task_type"] = json!(task_type);
    }
    if let Some(input_type) = args.input_type.as_deref() {
        body["input_type"] = json!(input_type);
    }
    let response = json_request(config, &key, Method::POST, "/v1/embeddings", Some(body))
        .await
        .map_err(|error| CliError::new(error.message))?;
    if mode == OutputMode::Json {
        return crate::emit_json(&response);
    }
    let mut data = response
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    data.sort_by_key(|item| item.get("index").and_then(Value::as_u64).unwrap_or(0));
    for item in data {
        if let Some(embedding) = item.get("embedding") {
            println!("{embedding}");
        }
    }
    Ok(())
}

#[derive(Args)]
pub struct DecideArgs {
    file: Option<PathBuf>,
    #[arg(long)]
    model: Option<String>,
}

pub(crate) async fn decide(
    args: DecideArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let text = if let Some(file) = args.file.as_deref() {
        std::fs::read_to_string(file)
            .map_err(|error| CliError::new(format!("Could not read request: {error}")))?
    } else {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut text)
            .map_err(|error| CliError::new(format!("Could not read stdin: {error}")))?;
        text
    };
    if text.trim().is_empty() {
        return Err(CliError::new(
            "No request provided. Pass a JSON file or pipe JSON via stdin.",
        ));
    }
    let mut request: Value = serde_json::from_str(&text)
        .map_err(|error| CliError::new(format!("Invalid JSON in the request: {error}")))?;
    if !request.is_object() {
        return Err(CliError::new(
            "The request must be a JSON object with `state` and `questions`.",
        ));
    }
    if let Some(model) = args.model.as_deref() {
        request["model"] = json!(model);
    }
    let key = require_key(config, key_override)?;
    let response = json_request(
        config,
        &key,
        Method::POST,
        "/alpha/decisions",
        Some(request),
    )
    .await
    .map_err(|error| CliError::new(error.message))?;
    if response.get("answers").is_none() {
        return Err(CliError::new("Invalid decision response"));
    }
    if mode == OutputMode::Json {
        return crate::emit_json(&response);
    }
    if let Some(answers) = response.get("answers").and_then(Value::as_object) {
        for (name, answer) in answers {
            println!("{name}: {}", format_answer(answer));
        }
    }
    Ok(())
}

fn percent(value: f64) -> String {
    format!("{}%", (value * 100.0).round() as i64)
}

fn format_answer(answer: &Value) -> String {
    let kind = answer.get("type").and_then(Value::as_str).unwrap_or("");
    if kind == "noul" {
        return format!(
            "{} true",
            percent(answer.get("noul").and_then(Value::as_f64).unwrap_or(0.0))
        );
    }
    let confidence = percent(
        answer
            .get("confidence")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
    );
    if kind == "choice" {
        return format!(
            "{} ({} confident)",
            answer.get("choice").and_then(Value::as_str).unwrap_or("-"),
            confidence
        );
    }
    let score = answer.get("score").and_then(Value::as_f64).unwrap_or(0.0);
    let score = format!("{score:.2}")
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_string();
    let levels = answer
        .get("legend")
        .and_then(Value::as_object)
        .map(|legend| legend.len().saturating_sub(1))
        .unwrap_or(0);
    format!("{score} of {levels} ({confidence} confident)")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::player::RecordingPlayer;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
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
            login_client_id: None,
        }
    }

    fn audio_args(output: &Path) -> AudioArgs {
        AudioArgs {
            text: Some("hello".to_string()),
            output: Some(output.to_path_buf()),
            play: true,
            ..Default::default()
        }
    }

    fn serve_audio() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut data = Vec::new();
            let mut buffer = [0_u8; 1024];
            while !data.windows(4).any(|window| window == b"\r\n\r\n") {
                let count = socket.read(&mut buffer).unwrap();
                assert!(count > 0, "connection closed before request headers");
                data.extend_from_slice(&buffer[..count]);
            }
            let body = [1_u8, 2, 3];
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(headers.as_bytes()).unwrap();
            socket.write_all(&body).unwrap();
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn audio_play_uses_injected_player_after_saving() {
        let home = tempfile::tempdir().unwrap();
        let output = home.path().join("speech.mp3");
        let config = config_at(home.path(), &serve_audio());
        let player = RecordingPlayer::new();
        audio_with_player(
            audio_args(&output),
            &config,
            Some("sk_test"),
            OutputMode::Json,
            &player,
        )
        .await
        .map_err(|error| error.message)
        .unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), vec![1, 2, 3]);
        assert_eq!(player.paths(), vec![output]);
    }

    #[tokio::test]
    async fn audio_play_failure_preserves_saved_file() {
        let home = tempfile::tempdir().unwrap();
        let output = home.path().join("speech.mp3");
        let config = config_at(home.path(), &serve_audio());
        let player = RecordingPlayer::failing();
        let error = audio_with_player(
            audio_args(&output),
            &config,
            Some("sk_test"),
            OutputMode::Json,
            &player,
        )
        .await
        .unwrap_err();
        assert!(error
            .message
            .contains("Audio playback failed. Check the saved file"));
        assert!(output.exists());
        assert_eq!(player.paths(), vec![output]);
    }
}
