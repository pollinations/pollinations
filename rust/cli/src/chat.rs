use std::{
    io::{BufRead, Write},
    path::Path,
};

use clap::Args;
use futures_util::StreamExt;
use pollinations_sdk::{ChatOptions, ChatResponse, Message, PollinationsClient};
use serde_json::json;

use crate::{
    config::Config, field_value, make_message, output::OutputMode, prepare_output_path,
    require_key, sdk_client, CliError, CliResult,
};

#[derive(Args)]
pub struct ChatArgs {
    /// Text model (default: API default)
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    system: Option<String>,
    #[arg(long)]
    temperature: Option<f64>,
    #[arg(long)]
    max_tokens: Option<u64>,
    /// Save conversation transcript on exit
    #[arg(long)]
    save: Option<std::path::PathBuf>,
}

pub(crate) async fn gen_chat(
    args: ChatArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    prepare_output_path(args.save.as_deref())?;
    let key = require_key(config, key_override)?;
    let client = sdk_client(config, &key)?;
    let options = ChatOptions {
        model: args.model.clone(),
        temperature: args.temperature,
        max_tokens: args.max_tokens,
        ..Default::default()
    };
    let mut messages = Vec::new();
    if let Some(system) = args.system.as_deref() {
        messages.push(make_message("system", json!(system))?);
    }
    let mut transcript: Vec<(String, String)> = Vec::new();
    let mut total_tokens = 0_u64;
    let mut failed = false;

    if mode == OutputMode::Human {
        eprintln!(
            "\nChat session started (model: {})\nType /exit to quit, /clear to reset, /save <path> to save\n",
            args.model.as_deref().unwrap_or("API default")
        );
    }

    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    loop {
        if mode == OutputMode::Human {
            eprint!("you > ");
            let _ = std::io::stderr().flush();
        }
        let mut line = String::new();
        let count = input
            .read_line(&mut line)
            .map_err(|error| CliError::new(format!("Could not read stdin: {error}")))?;
        if count == 0 {
            break;
        }
        let text = line.trim();
        if text.is_empty() {
            continue;
        }
        if matches!(text, "/exit" | "/quit") {
            break;
        }
        if text == "/clear" {
            messages.clear();
            transcript.clear();
            total_tokens = 0;
            if let Some(system) = args.system.as_deref() {
                messages.push(make_message("system", json!(system))?);
            }
            if mode == OutputMode::Human {
                eprintln!("Conversation cleared.\n");
            }
            continue;
        }
        if text == "/save" || text.starts_with("/save ") {
            let path = text
                .strip_prefix("/save")
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .unwrap_or("chat.txt");
            save_transcript(Path::new(path), &transcript, mode)?;
            continue;
        }

        messages.push(make_message("user", json!(text))?);
        transcript.push(("user".to_string(), text.to_string()));
        let result = if mode == OutputMode::Json {
            json_turn(
                &client,
                &mut messages,
                &mut transcript,
                &options,
                &mut total_tokens,
            )
            .await
        } else {
            human_turn(
                &client,
                &mut messages,
                &mut transcript,
                &options,
                &mut total_tokens,
            )
            .await
        };
        if let Err(error) = result {
            messages.pop();
            transcript.pop();
            eprintln!("error: {}", error.message);
            failed = true;
        }
    }
    if let Some(path) = args.save.as_deref() {
        save_transcript(path, &transcript, mode)?;
    }
    if failed {
        Err(CliError::silent(1))
    } else {
        Ok(())
    }
}

fn response_content(response: &ChatResponse) -> String {
    response
        .choices
        .first()
        .and_then(|choice| {
            field_value(&choice.message.content)
                .filter(|content| !content.is_empty())
                .or_else(|| {
                    field_value(&choice.message.refusal).filter(|content| !content.is_empty())
                })
        })
        .unwrap_or_default()
}

async fn json_turn(
    client: &PollinationsClient,
    messages: &mut Vec<Message>,
    transcript: &mut Vec<(String, String)>,
    options: &ChatOptions,
    total_tokens: &mut u64,
) -> CliResult<()> {
    let response = client
        .chat(messages.clone(), options.clone())
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let content = response_content(&response);
    let model = response.model.clone();
    let tokens = response.usage.as_ref().map(|usage| usage.total_tokens);
    messages.push(make_message("assistant", json!(content))?);
    transcript.push(("assistant".to_string(), content.clone()));
    let mut turn = json!({"role": "assistant", "content": content, "model": model});
    if let Some(tokens) = tokens {
        *total_tokens += tokens;
        turn["tokens"] = json!(tokens);
    }
    println!("{turn}");
    Ok(())
}

async fn human_turn(
    client: &PollinationsClient,
    messages: &mut Vec<Message>,
    transcript: &mut Vec<(String, String)>,
    options: &ChatOptions,
    total_tokens: &mut u64,
) -> CliResult<()> {
    let stream = client
        .chat_stream(messages.clone(), options.clone())
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let mut stream = stream;
    let mut content = String::new();
    eprint!("ai > ");
    let _ = std::io::stderr().flush();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| CliError::new(error.to_string()))?;
        if let Some(usage) = field_value(&chunk.usage) {
            *total_tokens += usage.total_tokens;
        }
        if let Some(choice) = chunk.choices.first() {
            for field in [&choice.delta.content, &choice.delta.refusal] {
                if let Some(text) = field_value(field).filter(|text| !text.is_empty()) {
                    content.push_str(&text);
                    eprint!("{text}");
                    let _ = std::io::stderr().flush();
                }
            }
        }
    }
    eprintln!("\n");
    messages.push(make_message("assistant", json!(content))?);
    transcript.push(("assistant".to_string(), content));
    Ok(())
}

fn save_transcript(
    path: &Path,
    transcript: &[(String, String)],
    mode: OutputMode,
) -> CliResult<()> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent)
            .map_err(|error| CliError::new(format!("Could not save transcript: {error}")))?;
    }
    let text = transcript
        .iter()
        .map(|(role, content)| {
            format!("{}: {}", if role == "user" { "You" } else { "AI" }, content)
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    std::fs::write(path, text)
        .map_err(|error| CliError::new(format!("Could not save transcript: {error}")))?;
    if mode == OutputMode::Human {
        eprintln!("Saved to {}", path.display());
    }
    Ok(())
}
