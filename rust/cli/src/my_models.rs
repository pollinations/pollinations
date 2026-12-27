use clap::{Args, Subcommand};
use reqwest::Method;
use serde_json::{json, Map, Value};

use crate::{
    account::{empty_request, encode_segment, json_request},
    config::Config,
    output::{format_dollars, print_object, print_table, OutputMode},
    require_key, string_array, string_field, CliError, CliResult,
};

#[derive(Args)]
pub struct MyModelsArgs {
    #[command(subcommand)]
    command: MyModelsCommand,
}

#[derive(Subcommand)]
enum MyModelsCommand {
    /// List models owned by your account
    List,
    /// Register a community model endpoint
    Create(MyModelCreateArgs),
    /// Update one of your models
    Update(MyModelUpdateArgs),
    /// Delete one of your models
    Delete { id: String },
    /// List upstream models from an endpoint
    Models(MyModelsDiscoverArgs),
    /// Test an endpoint/model before registering it
    Test(MyModelTestArgs),
    /// Show model health over the last 7 days
    Health { id: String },
}

#[derive(Args, Default)]
struct MyModelOptions {
    #[arg(long)]
    name: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    description: Option<String>,
    #[arg(long)]
    base_url: Option<String>,
    #[arg(long)]
    api: Option<String>,
    #[arg(long)]
    url: Option<String>,
    #[arg(long)]
    upstream_model: Option<String>,
    #[arg(long)]
    bearer_token: Option<String>,
    #[arg(long)]
    visibility: Option<String>,
    #[arg(long, conflicts_with = "no_paid_only")]
    paid_only: bool,
    #[arg(long)]
    no_paid_only: bool,
    #[arg(long)]
    fallbacks: Option<String>,
    #[arg(long)]
    input_modalities: Option<String>,
    #[arg(long)]
    required_safety: Option<String>,
    #[arg(long)]
    modality: Option<String>,
    #[arg(long)]
    image_pricing: Option<String>,
    #[arg(long)]
    no_streaming: bool,
    #[arg(long)]
    prompt_text_price: Option<f64>,
    #[arg(long)]
    prompt_cached_price: Option<f64>,
    #[arg(long)]
    prompt_cache_write_price: Option<f64>,
    #[arg(long)]
    prompt_audio_price: Option<f64>,
    #[arg(long)]
    prompt_image_price: Option<f64>,
    #[arg(long)]
    completion_text_price: Option<f64>,
    #[arg(long)]
    completion_reasoning_price: Option<f64>,
    #[arg(long)]
    completion_audio_price: Option<f64>,
    #[arg(long)]
    completion_image_price: Option<f64>,
    #[arg(long)]
    completion_video_price: Option<f64>,
}

#[derive(Args)]
struct MyModelCreateArgs {
    #[command(flatten)]
    options: MyModelOptions,
}

#[derive(Args)]
struct MyModelUpdateArgs {
    id: String,
    #[command(flatten)]
    options: MyModelOptions,
}

#[derive(Args)]
struct MyModelsDiscoverArgs {
    #[arg(long)]
    base_url: String,
    #[arg(long)]
    bearer_token: String,
}

#[derive(Args)]
struct MyModelTestArgs {
    #[arg(long)]
    base_url: Option<String>,
    #[arg(long)]
    api: Option<String>,
    #[arg(long)]
    url: Option<String>,
    #[arg(long)]
    bearer_token: String,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    modality: Option<String>,
}

pub(crate) async fn my_models(
    args: MyModelsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    match args.command {
        MyModelsCommand::List => {
            let value = json_request(config, &key, Method::GET, "/account/my-models", None)
                .await
                .map_err(|error| {
                    CliError::new(format!("Failed to list my models: {}", error.message))
                })?;
            let models = value
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            print_models(&models, mode)
        }
        MyModelsCommand::Create(args) => {
            let body = model_body(args.options, true)?;
            let model = json_request(config, &key, Method::POST, "/account/my-models", Some(body))
                .await
                .map_err(|error| {
                    CliError::new(format!("Failed to create model: {}", error.message))
                })?;
            if mode == OutputMode::Human {
                eprintln!(
                    "Model registered: {}",
                    string_field(&model, "modelId").unwrap_or("-")
                );
            }
            if mode == OutputMode::Json {
                crate::emit_json(&model)
            } else {
                print_models(&[model], mode)
            }
        }
        MyModelsCommand::Update(args) => {
            let body = model_body(args.options, false)?;
            let model = json_request(
                config,
                &key,
                Method::POST,
                &format!("/account/my-models/{}/update", encode_segment(&args.id)),
                Some(body),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to update model: {}", error.message)))?;
            if mode == OutputMode::Human {
                eprintln!(
                    "Model updated: {}",
                    string_field(&model, "modelId").unwrap_or("-")
                );
            }
            if mode == OutputMode::Json {
                crate::emit_json(&model)
            } else {
                print_models(&[model], mode)
            }
        }
        MyModelsCommand::Delete { id } => {
            empty_request(
                config,
                &key,
                Method::DELETE,
                &format!("/account/my-models/{}", encode_segment(&id)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to delete model: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"id": id}))
            } else {
                eprintln!("Model deleted: {id}");
                Ok(())
            }
        }
        MyModelsCommand::Models(args) => {
            let body = json!({"baseUrl": args.base_url, "bearerToken": args.bearer_token});
            let value = json_request(
                config,
                &key,
                Method::POST,
                "/account/my-models/models",
                Some(body),
            )
            .await
            .map_err(|error| {
                CliError::new(format!(
                    "Failed to fetch upstream models: {}",
                    error.message
                ))
            })?;
            let models = value
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if mode == OutputMode::Json {
                return crate::emit_json(&models);
            }
            let rows = models
                .iter()
                .map(|model| vec![display(model)])
                .collect::<Vec<_>>();
            print_table(&["model"], &rows);
            Ok(())
        }
        MyModelsCommand::Test(args) => {
            let modality = args.modality.clone().unwrap_or_else(|| "text".to_string());
            validate_modality(&modality)?;
            let target = test_target(&args)?;
            let mut body = target;
            body["bearerToken"] = json!(args.bearer_token);
            if let Some(model) = args.model.as_deref() {
                body["model"] = json!(model);
            } else if modality != "video" {
                return Err(CliError::new(
                    "--model is required unless --modality is video",
                ));
            }
            body["modality"] = json!(modality);
            let result = json_request(
                config,
                &key,
                Method::POST,
                "/account/my-models/test",
                Some(body),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to test model: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&result)
            } else {
                print_object(&result);
                Ok(())
            }
        }
        MyModelsCommand::Health { id } => model_health(&key, config, &id, mode).await,
    }
}

fn display(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string())
}

fn comma_list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn validate_modality(modality: &str) -> CliResult<()> {
    if !matches!(
        modality,
        "text" | "image" | "video" | "transcription" | "speech" | "embedding"
    ) {
        return Err(CliError::new("--modality must be 'text', 'image', 'video', 'transcription', 'speech', or 'embedding'"));
    }
    Ok(())
}

fn model_body(options: MyModelOptions, required: bool) -> CliResult<Value> {
    let mut body = Map::new();
    let prices = [
        ("promptTextPrice", options.prompt_text_price),
        ("promptCachedPrice", options.prompt_cached_price),
        ("promptCacheWritePrice", options.prompt_cache_write_price),
        ("promptAudioPrice", options.prompt_audio_price),
        ("promptImagePrice", options.prompt_image_price),
        ("completionTextPrice", options.completion_text_price),
        (
            "completionReasoningPrice",
            options.completion_reasoning_price,
        ),
        ("completionAudioPrice", options.completion_audio_price),
        ("completionImagePrice", options.completion_image_price),
        ("completionVideoPrice", options.completion_video_price),
    ];
    for (name, value) in prices {
        if let Some(value) = value {
            if !value.is_finite() || value < 0.0 {
                return Err(CliError::new(format!(
                    "--{name} must be a non-negative number"
                )));
            }
            body.insert(name.to_string(), json!(value));
        }
    }
    let modality = options
        .modality
        .clone()
        .unwrap_or_else(|| "text".to_string());
    if required {
        validate_modality(&modality)?;
    }
    let text_target =
        options.api.is_some() || options.url.is_some() || (required && modality == "text");
    if text_target {
        if options.base_url.is_some() {
            return Err(CliError::new(
                "Text endpoints use --api and --url; omit --base-url",
            ));
        }
        if modality != "text" {
            return Err(CliError::new(
                "--api and --url are only supported for text endpoints",
            ));
        }
        let api = options.api.as_deref().unwrap_or("");
        if !matches!(api, "chat_completions" | "responses") {
            return Err(CliError::new(
                "--api must be 'chat_completions' or 'responses'",
            ));
        }
        let Some(url) = options.url.as_deref() else {
            return Err(CliError::new("--api and --url must be provided together"));
        };
        body.insert("api".to_string(), json!(api));
        body.insert("url".to_string(), json!(url));
    } else if required && modality != "text" && options.base_url.is_none() {
        return Err(CliError::new("--base-url is required for media"));
    } else if let Some(base_url) = options.base_url.as_deref() {
        body.insert("baseUrl".to_string(), json!(base_url));
    }
    for (name, value) in [
        ("name", options.name),
        ("title", options.title),
        ("description", options.description),
        ("upstreamModel", options.upstream_model),
        ("bearerToken", options.bearer_token),
    ] {
        if let Some(value) = value {
            body.insert(name.to_string(), json!(value));
        }
    }
    if options.no_paid_only {
        body.insert("paidOnly".to_string(), json!(false));
    } else if options.paid_only {
        body.insert("paidOnly".to_string(), json!(true));
    }
    if let Some(visibility) = options.visibility.as_deref() {
        if !matches!(visibility, "private" | "unlisted" | "public") {
            return Err(CliError::new(
                "--visibility must be 'private', 'unlisted', or 'public'",
            ));
        }
        body.insert("visibility".to_string(), json!(visibility));
    }
    if required {
        body.insert("modality".to_string(), json!(modality));
        for required in ["name", "title", "bearerToken"] {
            if body
                .get(required)
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
            {
                return Err(CliError::new(format!(
                    "--{} is required",
                    required.replace("Token", "-token").to_lowercase()
                )));
            }
        }
    }
    if let Some(pricing) = options.image_pricing.as_deref() {
        if !matches!(pricing, "request" | "tokens") {
            return Err(CliError::new(
                "--image-pricing must be 'request' or 'tokens'",
            ));
        }
        body.insert("imagePricing".to_string(), json!(pricing));
    }
    if let Some(fallbacks) = options.fallbacks.as_deref() {
        body.insert("fallbacks".to_string(), json!(comma_list(fallbacks)));
    }
    if let Some(inputs) = options.input_modalities.as_deref() {
        body.insert("inputModalities".to_string(), json!(comma_list(inputs)));
    }
    if let Some(safety) = options.required_safety.as_deref() {
        body.insert(
            "requiredSafetyFeatures".to_string(),
            if safety.trim() == "none" {
                json!([])
            } else {
                json!(comma_list(safety))
            },
        );
    }
    if options.no_streaming {
        body.insert("advertised".to_string(), json!({"streaming": false}));
    }
    Ok(Value::Object(body))
}

fn test_target(args: &MyModelTestArgs) -> CliResult<Value> {
    let modality = args.modality.as_deref().unwrap_or("text");
    let text_target = args.api.is_some() || args.url.is_some() || modality == "text";
    let mut body = Map::new();
    if text_target {
        if args.base_url.is_some() {
            return Err(CliError::new(
                "Text endpoints use --api and --url; omit --base-url",
            ));
        }
        if modality != "text" {
            return Err(CliError::new(
                "--api and --url are only supported for text endpoints",
            ));
        }
        let api = args.api.as_deref().unwrap_or("");
        if !matches!(api, "chat_completions" | "responses") {
            return Err(CliError::new(
                "--api must be 'chat_completions' or 'responses'",
            ));
        }
        let Some(url) = args.url.as_deref() else {
            return Err(CliError::new("--api and --url must be provided together"));
        };
        body.insert("api".to_string(), json!(api));
        body.insert("url".to_string(), json!(url));
    } else if let Some(base_url) = args.base_url.as_deref() {
        body.insert("baseUrl".to_string(), json!(base_url));
    } else {
        return Err(CliError::new("--base-url is required for media"));
    }
    Ok(Value::Object(body))
}

fn print_models(models: &[Value], mode: OutputMode) -> CliResult<()> {
    if mode == OutputMode::Json {
        return crate::emit_json(models);
    }
    if models.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    let rows = models
        .iter()
        .map(|model| {
            let model_type = string_field(model, "type").unwrap_or("proxy");
            let proxy = model_type == "proxy";
            let modality = if proxy {
                string_field(model, "modality").unwrap_or("text")
            } else {
                "text"
            };
            let image_price = if proxy && modality == "image" {
                format!(
                    "{}/{}",
                    model
                        .get("completionImagePrice")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    if string_field(model, "imagePricing") == Some("tokens") {
                        "token"
                    } else {
                        "req"
                    }
                )
            } else {
                "-".to_string()
            };
            let video_price = if proxy && modality == "video" {
                format!(
                    "{}/sec",
                    model
                        .get("completionVideoPrice")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string())
                )
            } else {
                "-".to_string()
            };
            let inputs = if proxy {
                let inputs = string_array(model.get("inputModalities")).join(", ");
                if inputs.is_empty() {
                    "-".to_string()
                } else {
                    inputs
                }
            } else {
                "-".to_string()
            };
            let visibility =
                if proxy && model.get("paidOnly").and_then(Value::as_bool) == Some(true) {
                    format!(
                        "{} (paid only)",
                        string_field(model, "visibility").unwrap_or("-")
                    )
                } else {
                    string_field(model, "visibility").unwrap_or("-").to_string()
                };
            let upstream = if proxy && modality == "video" {
                "-".to_string()
            } else {
                string_field(model, "upstreamModel")
                    .unwrap_or("-")
                    .to_string()
            };
            let api = if matches!(model_type, "prompt_agent" | "code_agent") {
                "responses".to_string()
            } else {
                string_field(model, "api").unwrap_or("-").to_string()
            };
            let fallbacks = if proxy {
                let fallbacks = string_array(model.get("fallbacks")).join(", ");
                if fallbacks.is_empty() {
                    "-".to_string()
                } else {
                    fallbacks
                }
            } else {
                "-".to_string()
            };
            vec![
                string_field(model, "id").unwrap_or("-").to_string(),
                string_field(model, "modelId").unwrap_or("-").to_string(),
                string_field(model, "title").unwrap_or("-").to_string(),
                model_type.to_string(),
                modality.to_string(),
                image_price,
                video_price,
                inputs,
                visibility,
                upstream,
                api,
                string_field(model, "url")
                    .or_else(|| string_field(model, "baseUrl"))
                    .unwrap_or("-")
                    .to_string(),
                fallbacks,
                string_field(model, "description")
                    .unwrap_or("-")
                    .to_string(),
            ]
        })
        .collect::<Vec<_>>();
    print_table(
        &[
            "id",
            "model",
            "title",
            "type",
            "modality",
            "image_price",
            "video_price",
            "inputs",
            "visibility",
            "upstream",
            "api",
            "endpoint",
            "fallbacks",
            "description",
        ],
        &rows,
    );
    Ok(())
}

fn number_field(value: &Value, field: &str) -> Option<f64> {
    value.get(field).and_then(|value| {
        value
            .as_f64()
            .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
    })
}

fn is_listed(rate: f64, requests: f64) -> bool {
    rate > 80.0 || (requests > 0.0 && requests < 5.0)
}

async fn model_health(key: &str, config: &Config, id: &str, mode: OutputMode) -> CliResult<()> {
    let path = format!("/account/my-models/{}/health", encode_segment(id));
    let report = json_request(config, key, Method::GET, &path, None)
        .await
        .map_err(|error| {
            CliError::new(format!("Failed to load model health: {}", error.message))
        })?;
    let owned = json_request(config, key, Method::GET, "/account/my-models", None)
        .await
        .map_err(|error| {
            CliError::new(format!("Failed to load model health: {}", error.message))
        })?;
    let model = owned
        .get("data")
        .and_then(Value::as_array)
        .and_then(|models| {
            models
                .iter()
                .find(|model| string_field(model, "id") == Some(id))
        });
    let mut listing = Value::Null;
    if model.and_then(|model| string_field(model, "visibility")) == Some("public") {
        if let Some(model_id) = model.and_then(|model| string_field(model, "modelId")) {
            if let Ok(entry) = json_request(
                config,
                key,
                Method::GET,
                &format!("/v1/models/{model_id}"),
                None,
            )
            .await
            {
                listing = entry.get("health").cloned().unwrap_or(Value::Null);
            }
        }
    }
    if mode == OutputMode::Json {
        let mut output = report.clone();
        output["listing"] = listing;
        return crate::emit_json(&output);
    }
    let days = report
        .get("days")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let succeeded = days
        .iter()
        .filter_map(|day| day.get("succeeded").and_then(Value::as_u64))
        .sum::<u64>();
    let failed = days
        .iter()
        .filter_map(|day| day.get("failed").and_then(Value::as_u64))
        .sum::<u64>();
    let calls = succeeded + failed;
    let visibility = model.and_then(|model| string_field(model, "visibility"));
    if let Some(rate) = number_field(&listing, "success_rate") {
        let requests = number_field(&listing, "requests").unwrap_or(0.0);
        let listed = listing
            .get("listed")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| is_listed(rate, requests));
        let verdict = if listed { "listed" } else { "hidden" };
        let request_label = listing
            .get("requests")
            .map(display)
            .unwrap_or_else(|| requests.to_string());
        println!(
            "{rate:.1}% success over the last {request_label} calls · {verdict} (listing needs over 80%; once hidden, it returns above 85%)"
        );
    } else {
        let status = if visibility != Some("public") {
            format!(" · {}, not listed", visibility.unwrap_or("private"))
        } else if !listing.is_null() {
            " · listed".to_string()
        } else {
            String::new()
        };
        if calls == 0 {
            println!("No calls in the last 7 days{status}");
        } else {
            println!(
                "{:.1}% success over {} calls in 7 days{status}",
                succeeded as f64 / calls as f64 * 100.0,
                calls
            );
        }
    }
    let rows = days
        .iter()
        .map(|day| {
            let succeeded = day.get("succeeded").and_then(Value::as_u64).unwrap_or(0);
            let failed = day.get("failed").and_then(Value::as_u64).unwrap_or(0);
            let total = succeeded + failed;
            vec![
                string_field(day, "day").unwrap_or("-").to_string(),
                succeeded.to_string(),
                failed.to_string(),
                if total == 0 {
                    "-".to_string()
                } else {
                    format!("{:.1}%", succeeded as f64 / total as f64 * 100.0)
                },
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["day", "succeeded", "failed", "success"], &rows);
    let failures = report
        .get("failures")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if failures.is_empty() {
        eprintln!("No failed calls in the last 7 days.");
    } else {
        eprintln!("Final failures were the answer a caller got; the rest were retried.");
        let rows = failures
            .iter()
            .map(|failure| {
                vec![
                    format!(
                        "{} · {} · {}",
                        failure.get("status").map(display).unwrap_or_default(),
                        string_field(failure, "code").unwrap_or("-"),
                        string_field(failure, "host").unwrap_or("-")
                    ),
                    failure
                        .get("failures")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    failure
                        .get("counted")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    failure
                        .get("fromPollinations")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    failure
                        .get("fromOwner")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    string_field(failure, "lastAt").unwrap_or("-").to_string(),
                    string_field(failure, "message").unwrap_or("-").to_string(),
                ]
            })
            .collect::<Vec<_>>();
        print_table(
            &[
                "failure", "failed", "final", "checks", "yours", "last", "message",
            ],
            &rows,
        );
    }
    if failures
        .iter()
        .any(|failure| string_field(failure, "code") == Some("usage_missing"))
    {
        eprintln!("usage_missing: report `usage` at the end of every answer, also when streaming. See https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md#fallbacks-and-health");
    }
    if let Some(runs) = report
        .get("runs")
        .and_then(Value::as_array)
        .filter(|runs| !runs.is_empty())
    {
        let rows = runs
            .iter()
            .map(|run| {
                vec![
                    string_field(run, "startedAt").unwrap_or("-").to_string(),
                    run.get("status")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    format!(
                        "{:.1}",
                        number_field(run, "durationMs").unwrap_or(0.0) / 1000.0
                    ),
                    number_field(run, "cost")
                        .map(format_dollars)
                        .unwrap_or_else(|| "-".to_string()),
                    run.get("modelCalls")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    run.get("toolCalls")
                        .map(display)
                        .unwrap_or_else(|| "-".to_string()),
                    string_field(run, "error")
                        .filter(|error| !error.is_empty())
                        .unwrap_or("-")
                        .to_string(),
                ]
            })
            .collect::<Vec<_>>();
        print_table(
            &[
                "started",
                "status",
                "seconds",
                "cost",
                "generations",
                "tools",
                "error",
            ],
            &rows,
        );
    }
    Ok(())
}
