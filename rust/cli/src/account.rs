use clap::{Args, Subcommand};
use reqwest::Method;
use serde_json::{json, Value};

use crate::{
    config::Config,
    endpoint,
    output::{format_dollars, print_object, print_table, OutputMode},
    require_key, string_field, CliError, CliResult,
};

pub(crate) struct RawResponse {
    pub(crate) body: Vec<u8>,
    pub(crate) content_type: Option<String>,
}

pub(crate) async fn send_raw(request: reqwest::RequestBuilder) -> CliResult<RawResponse> {
    let response = request
        .send()
        .await
        .map_err(|error| CliError::new(error.to_string()))?;
    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let body = response
        .bytes()
        .await
        .map_err(|error| CliError::new(error.to_string()))?
        .to_vec();
    if !status.is_success() {
        return Err(CliError::new(format!(
            "Request failed with status {status}: {}",
            String::from_utf8_lossy(&body)
        )));
    }
    Ok(RawResponse { body, content_type })
}

pub(crate) async fn raw_request(
    config: &Config,
    key: Option<&str>,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> CliResult<RawResponse> {
    let mut request = reqwest::Client::new()
        .request(method, endpoint(&config.base_url, path))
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
    send_raw(request).await
}

pub(crate) async fn json_request(
    config: &Config,
    key: &str,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> CliResult<Value> {
    let response = raw_request(config, Some(key), method, path, body).await?;
    serde_json::from_slice(&response.body)
        .map_err(|error| CliError::new(format!("Invalid JSON response: {error}")))
}

pub(crate) async fn empty_request(
    config: &Config,
    key: &str,
    method: Method,
    path: &str,
) -> CliResult<()> {
    raw_request(config, Some(key), method, path, None).await?;
    Ok(())
}

fn num(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
}

fn num_field(value: &Value, field: &str) -> Option<f64> {
    value.get(field).and_then(num)
}

fn display(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string())
}

pub(crate) fn encode_segment(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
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

#[derive(Args)]
pub struct KeysArgs {
    #[command(subcommand)]
    command: KeysCommand,
}

#[derive(Subcommand)]
enum KeysCommand {
    /// List all API keys for your account
    List(KeysListArgs),
    /// Show details about the current API key
    Info,
    /// Create a new API key
    Create(KeysCreateArgs),
    /// Change an API key's limits or metadata
    Update(KeysUpdateArgs),
    /// Revoke an API key by ID
    Revoke { id: String },
}

#[derive(Args)]
struct KeysListArgs {
    #[arg(long)]
    verbose: bool,
}

#[derive(Args)]
struct KeysCreateArgs {
    #[arg(long)]
    name: String,
    #[arg(long = "type", default_value = "secret")]
    key_type: String,
    #[arg(long)]
    expires_in: Option<u64>,
    #[arg(long)]
    models: Vec<String>,
    #[arg(long)]
    budget: Option<f64>,
    #[arg(long)]
    quest_pollen_only: bool,
    #[arg(long)]
    redirect_uri: Vec<String>,
    #[arg(long)]
    earnings: bool,
    #[arg(long)]
    permissions: Vec<String>,
}

#[derive(Args)]
struct KeysUpdateArgs {
    /// Key ID to update
    id: String,
    /// New key name
    #[arg(long)]
    name: Option<String>,
    /// Note shown with the key
    #[arg(long)]
    description: Option<String>,
    /// Expiry in seconds
    #[arg(long, value_name = "seconds", allow_negative_numbers = true)]
    expires_in: Option<String>,
    /// Models the key can use
    #[arg(long, num_args = 1..)]
    models: Vec<String>,
    /// Budget cap in US dollars
    #[arg(long, value_name = "dollars", allow_negative_numbers = true)]
    budget: Option<String>,
    /// Remove the budget cap
    #[arg(long)]
    no_budget: bool,
    /// Make the key never expire
    #[arg(long)]
    no_expiry: bool,
    /// Allow every model
    #[arg(long)]
    all_models: bool,
    /// Allow no models
    #[arg(long)]
    no_models: bool,
    /// Account permissions
    #[arg(long, num_args = 1..)]
    permissions: Vec<String>,
    /// Remove all account permissions
    #[arg(long)]
    no_permissions: bool,
    /// Only spend Quest credit
    #[arg(long)]
    quest_pollen_only: bool,
    /// Allow paid credit again
    #[arg(long)]
    no_quest_pollen_only: bool,
}

pub(crate) async fn keys(
    args: KeysArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    match args.command {
        KeysCommand::List(args) => keys_list(&key, config, args.verbose, mode).await,
        KeysCommand::Info => keys_info(&key, config, mode).await,
        KeysCommand::Create(args) => keys_create(&key, config, args, mode).await,
        KeysCommand::Update(args) => keys_update(&key, config, args, mode).await,
        KeysCommand::Revoke { id } => {
            empty_request(
                config,
                &key,
                Method::DELETE,
                &format!("/account/keys/{}", encode_segment(&id)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to revoke key: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"id": id}))
            } else {
                eprintln!("Key {id} revoked.");
                Ok(())
            }
        }
    }
}

async fn keys_list(key: &str, config: &Config, verbose: bool, mode: OutputMode) -> CliResult<()> {
    let value = json_request(config, key, Method::GET, "/account/keys", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to list keys: {}", error.message)))?;
    let keys = value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| CliError::new("Invalid API key list response"))?;
    if mode == OutputMode::Json {
        return crate::emit_json(&keys);
    }
    if keys.is_empty() {
        eprintln!("No API keys found.");
        return Ok(());
    }
    let headers: &[&str] = if verbose {
        &[
            "id",
            "name",
            "prefix",
            "balance",
            "expires",
            "permissions",
            "created",
            "last_used",
            "enabled",
        ]
    } else {
        &["name", "prefix", "balance", "expires", "permissions"]
    };
    let rows = keys
        .iter()
        .map(|key| {
            let balance = num_field(key, "pollenBalance")
                .map(|balance| format!("{balance:.2}"))
                .unwrap_or_else(|| "-".to_string());
            let expires = string_field(key, "expiresAt")
                .map(|value| value.chars().take(10).collect())
                .unwrap_or_else(|| "never".to_string());
            let permissions = format_permissions(key.get("permissions"));
            let mut row = vec![
                string_field(key, "name").unwrap_or("-").to_string(),
                string_field(key, "prefix").unwrap_or("-").to_string(),
                balance,
                expires,
                permissions,
            ];
            if verbose {
                row = vec![
                    string_field(key, "id").unwrap_or("-").to_string(),
                    row[0].clone(),
                    row[1].clone(),
                    row[2].clone(),
                    row[3].clone(),
                    row[4].clone(),
                    string_field(key, "createdAt")
                        .map(|value| value.chars().take(10).collect())
                        .unwrap_or_else(|| "-".to_string()),
                    string_field(key, "lastRequest")
                        .map(|value| value.chars().take(10).collect())
                        .unwrap_or_else(|| "never".to_string()),
                    if key.get("enabled").and_then(Value::as_bool) == Some(true) {
                        "yes"
                    } else {
                        "no"
                    }
                    .to_string(),
                ];
            }
            row
        })
        .collect::<Vec<_>>();
    print_table(headers, &rows);
    Ok(())
}

fn format_permissions(value: Option<&Value>) -> String {
    let Some(permissions) = value.and_then(Value::as_object) else {
        return "-".to_string();
    };
    let mut parts = Vec::new();
    for (name, value) in permissions {
        let values = value.as_array().cloned().unwrap_or_default();
        if name == "models" && values.is_empty() {
            parts.push("models:none".to_string());
        } else if !values.is_empty() {
            if values.len() > 2 {
                parts.push(format!("{name}:{}", values.len()));
            } else {
                parts.push(format!(
                    "{name}:{}",
                    values.iter().map(display).collect::<Vec<_>>().join("|")
                ));
            }
        }
    }
    if parts.is_empty() {
        "-".to_string()
    } else {
        parts.join(" ")
    }
}

async fn keys_info(key: &str, config: &Config, mode: OutputMode) -> CliResult<()> {
    let info = json_request(config, key, Method::GET, "/account/key", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch key info: {}", error.message)))?;
    let permissions = info.get("permissions");
    let models = permissions
        .and_then(|permissions| permissions.get("models"))
        .and_then(Value::as_array);
    let model_restrictions = match models {
        None => "none (all models)".to_string(),
        Some(models) if models.is_empty() => "no models".to_string(),
        Some(models) => models.iter().map(display).collect::<Vec<_>>().join(", "),
    };
    let account_permissions = permissions
        .and_then(|permissions| permissions.get("account"))
        .and_then(Value::as_array)
        .map(|values| values.iter().map(display).collect::<Vec<_>>().join(", "))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "none".to_string());
    let output = json!({
        "valid": info.get("valid").and_then(Value::as_bool).unwrap_or(false),
        "type": string_field(&info, "type").unwrap_or("-"),
        "name": string_field(&info, "name").unwrap_or("-"),
        "expires": string_field(&info, "expiresAt").unwrap_or("never"),
        "budget": num_field(&info, "pollenBudget").map(|value| json!(value)).unwrap_or_else(|| json!("unlimited")),
        "quest_pollen_only": info.get("questPollenOnly").and_then(Value::as_bool).unwrap_or(false),
        "model_restrictions": model_restrictions,
        "account_permissions": account_permissions,
    });
    if mode == OutputMode::Json {
        crate::emit_json(&output)
    } else {
        print_object(&output);
        Ok(())
    }
}

async fn keys_create(
    key: &str,
    config: &Config,
    args: KeysCreateArgs,
    mode: OutputMode,
) -> CliResult<()> {
    if args.key_type != "secret" && args.key_type != "publishable" {
        return Err(CliError::new("--type must be secret or publishable"));
    }
    if (!args.redirect_uri.is_empty() || args.earnings) && args.key_type != "publishable" {
        return Err(CliError::new(
            "--redirect-uri and --earnings require --type publishable",
        ));
    }
    if args.expires_in == Some(0) {
        return Err(CliError::new(
            "--expires-in must be a whole number of seconds above 0",
        ));
    }
    if args
        .budget
        .is_some_and(|budget| budget < 0.0 || !budget.is_finite())
    {
        return Err(CliError::new("--budget must be a non-negative number"));
    }
    let mut body = json!({"name": args.name, "type": args.key_type});
    if let Some(expires) = args.expires_in {
        body["expiresIn"] = json!(expires);
    }
    if !args.models.is_empty() {
        body["allowedModels"] = json!(args.models);
    }
    if let Some(budget) = args.budget {
        body["pollenBudget"] = json!(budget);
    }
    if !args.permissions.is_empty() {
        body["accountPermissions"] = json!(args.permissions);
    }
    if args.quest_pollen_only {
        body["questPollenOnly"] = json!(true);
    }
    if !args.redirect_uri.is_empty() {
        body["redirectUris"] = json!(args.redirect_uri);
    }
    if args.earnings {
        body["earningsEnabled"] = json!(true);
    }
    let created = json_request(config, key, Method::POST, "/account/keys", Some(body))
        .await
        .map_err(|error| CliError::new(format!("Failed to create key: {}", error.message)))?;
    if mode == OutputMode::Human {
        eprintln!(
            "Key created: {}",
            string_field(&created, "name").unwrap_or("-")
        );
        println!("  {}\n", string_field(&created, "key").unwrap_or(""));
        eprintln!("Save this key — it won't be shown again:");
    }
    let mut output = json!({
        "id": created.get("id"),
        "key": created.get("key"),
        "name": created.get("name"),
        "type": created.get("type"),
        "prefix": created.get("prefix"),
        "expires": created.get("expiresAt").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!("never")),
        "permissions": created.get("permissions"),
        "budget": created.get("pollenBudget").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!("unlimited")),
        "redirectUris": created.get("metadata").and_then(|metadata| metadata.get("redirectUris")),
        "earnings": created.get("metadata").and_then(|metadata| metadata.get("earningsEnabled")),
    });
    if created.get("permissions").is_none() {
        output.as_object_mut().unwrap().remove("permissions");
    }
    for field in ["redirectUris", "earnings"] {
        if created
            .get("metadata")
            .and_then(|metadata| metadata.get(field))
            .is_none()
        {
            output.as_object_mut().unwrap().remove(field);
        }
    }
    if mode == OutputMode::Json {
        crate::emit_json(&output)
    } else {
        let mut human = output.clone();
        if let Some(permissions) = created.get("permissions") {
            human["permissions"] = json!(format_permissions(Some(permissions)));
        }
        print_object(&human);
        Ok(())
    }
}

const QUEST_ONLY_HELP: &str = "This key only spends Quest credit. Paid-only models are unavailable. This key skips paid-only backups when the shared daily Quest budget cannot cover them. Realtime backups always charge your paid balance, so this key skips them too.";

async fn keys_update(
    key: &str,
    config: &Config,
    args: KeysUpdateArgs,
    mode: OutputMode,
) -> CliResult<()> {
    if args.all_models && (!args.models.is_empty() || args.no_models) {
        return Err(CliError::new(
            "--all-models conflicts with --models or --no-models",
        ));
    }
    if args.expires_in.is_some() && args.no_expiry {
        return Err(CliError::new(
            "Pass only one of --expires-in or --no-expiry",
        ));
    }
    let expires_in = args
        .expires_in
        .as_deref()
        .map(parse_update_expires_in)
        .transpose()?;
    let budget = args
        .budget
        .as_deref()
        .map(parse_update_budget)
        .transpose()?;
    let id = args.id.clone();
    let mut body = json!({});
    if let Some(name) = args.name {
        body["name"] = json!(name);
    }
    if let Some(description) = args.description {
        body["description"] = json!(description);
    }
    if args.no_budget {
        body["pollenBudget"] = Value::Null;
    } else if let Some(budget) = budget {
        body["pollenBudget"] = if budget.fract() == 0.0 && budget <= u64::MAX as f64 {
            json!(budget as u64)
        } else {
            json!(budget)
        };
    }
    if args.no_expiry {
        body["expiresAt"] = Value::Null;
    } else if let Some(expires_in) = expires_in {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| CliError::new("Could not determine current time"))?
            .as_secs();
        let expiry = now
            .checked_add(expires_in)
            .ok_or_else(|| CliError::new("--expires-in is too far in the future"))?;
        body["expiresAt"] = json!(iso_timestamp(expiry)
            .ok_or_else(|| CliError::new("--expires-in is too far in the future"))?);
    }
    if args.all_models {
        body["allowedModels"] = Value::Null;
    } else if args.no_models {
        body["allowedModels"] = json!([]);
    } else if !args.models.is_empty() {
        body["allowedModels"] = json!(args.models);
    }
    if args.no_permissions {
        body["accountPermissions"] = Value::Null;
    } else if !args.permissions.is_empty() {
        body["accountPermissions"] = json!(args.permissions);
    }
    if args.quest_pollen_only {
        body["questPollenOnly"] = json!(true);
    } else if args.no_quest_pollen_only {
        body["questPollenOnly"] = json!(false);
    }
    if body.as_object().is_some_and(|body| body.is_empty()) {
        return Err(CliError::new(
            "Pass at least one option to change (see --help)",
        ));
    }
    let updated = json_request(
        config,
        key,
        Method::PATCH,
        &format!("/account/keys/{}", encode_segment(&id)),
        Some(body),
    )
    .await
    .map_err(|error| CliError::new(format!("Failed to update key: {}", error.message)))?;
    if mode == OutputMode::Human {
        eprintln!("Key {id} updated.");
        if args.quest_pollen_only {
            eprintln!("{QUEST_ONLY_HELP}");
        }
    }
    let permissions = match (mode, updated.get("permissions")) {
        (OutputMode::Human, Some(permissions)) if !permissions.is_null() => {
            json!(format_permissions(Some(permissions)))
        }
        _ => updated.get("permissions").cloned().unwrap_or(Value::Null),
    };
    let output = json!({
        "id": updated.get("id"),
        "name": updated.get("name"),
        "expires": updated.get("expiresAt").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!("never")),
        "budget": updated.get("pollenBalance").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!("unlimited")),
        "quest_pollen_only": updated.get("questPollenOnly").cloned().unwrap_or_else(|| json!(false)),
        "permissions": permissions,
    });
    if mode == OutputMode::Json {
        crate::emit_json(&output)
    } else {
        print_object(&output);
        Ok(())
    }
}

fn parse_update_expires_in(value: &str) -> CliResult<u64> {
    let seconds = value
        .trim()
        .parse::<u64>()
        .map_err(|_| CliError::new("--expires-in must be a whole number of seconds above 0"))?;
    if seconds == 0 {
        return Err(CliError::new(
            "--expires-in must be a whole number of seconds above 0",
        ));
    }
    Ok(seconds)
}

fn parse_update_budget(value: &str) -> CliResult<f64> {
    let budget = value
        .trim()
        .parse::<f64>()
        .map_err(|_| CliError::new("--budget must be a non-negative number"))?;
    if value.trim().is_empty() || !budget.is_finite() || budget < 0.0 {
        return Err(CliError::new("--budget must be a non-negative number"));
    }
    Ok(budget)
}

fn iso_timestamp(seconds: u64) -> Option<String> {
    // 9999-12-31T23:59:59Z; the API contract does not accept later years.
    if seconds > 253_402_300_799 {
        return None;
    }
    let days = (seconds / 86_400) as i64;
    let second_of_day = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = second_of_day / 3_600;
    let minute = (second_of_day % 3_600) / 60;
    let second = second_of_day % 60;
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z"
    ))
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year, month as u32, day as u32)
}

fn is_key_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn looks_like_secret(value: &str) -> bool {
    value.starts_with("sk_") || value.starts_with("pk_")
}

fn resolve_key_ids(keys: &[Value], requested: &[String]) -> CliResult<Vec<String>> {
    let mut resolved = Vec::new();
    for want in requested {
        if let Some(key) = keys
            .iter()
            .find(|key| string_field(key, "id") == Some(want.as_str()))
        {
            resolved.push(string_field(key, "id").unwrap_or(want).to_string());
            continue;
        }
        let matches = keys
            .iter()
            .filter(|key| string_field(key, "name") == Some(want.as_str()))
            .collect::<Vec<_>>();
        if matches.len() > 1 {
            return Err(CliError::new(format!(
                "Multiple keys named \"{want}\". Use --key with an id from polli keys list --verbose."
            )));
        }
        if let Some(key) = matches.first() {
            resolved.push(string_field(key, "id").unwrap_or(want).to_string());
            continue;
        }
        let needle = want.to_lowercase();
        let near = keys
            .iter()
            .filter_map(|key| {
                let name = string_field(key, "name")?;
                name.to_lowercase()
                    .contains(&needle)
                    .then(|| name.to_string())
            })
            .collect::<Vec<_>>();
        let (label, names) = if near.is_empty() {
            (
                "Available keys",
                keys.iter()
                    .filter_map(|key| string_field(key, "name"))
                    .map(str::to_string)
                    .collect::<Vec<_>>(),
            )
        } else {
            ("Near matches", near)
        };
        return Err(CliError::new(format!(
            "Unknown key \"{want}\". {label}: {}",
            if names.is_empty() {
                "(none)".to_string()
            } else {
                names.join(", ")
            }
        )));
    }
    Ok(resolved)
}

#[derive(Args)]
#[command(
    after_help = "Key filter:\n  --key <name-or-id>   Filter by API key name or id (repeatable).\n                       After \"usage\" it filters; before \"usage\" it is the auth override."
)]
pub struct UsageArgs {
    /// Filter by API key name or id (repeatable)
    #[arg(long = "usage-key", hide = true)]
    filter_keys: Vec<String>,
    /// Number of records
    #[arg(long)]
    limit: Option<u64>,
    /// Show individual request history
    #[arg(long)]
    history: bool,
    /// Show daily summary
    #[arg(long)]
    daily: bool,
    /// Filter by model id (repeatable)
    #[arg(long = "model")]
    models: Vec<String>,
    /// Rolling window in days
    #[arg(long)]
    days: Option<u64>,
    /// Print the raw CSV export
    #[arg(long)]
    csv: bool,
}

pub(crate) async fn usage(
    args: UsageArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let mut auth_key = key_override.map(str::to_string);
    let mut filter_keys = args.filter_keys.clone();
    if auth_key.is_none() {
        if let Some(index) = filter_keys
            .iter()
            .position(|value| looks_like_secret(value))
        {
            auth_key = Some(filter_keys.remove(index));
        }
    }
    let key = require_key(config, auth_key.as_deref())?;
    if !args.history && !args.daily {
        if !filter_keys.is_empty() || !args.models.is_empty() || args.days.is_some() || args.csv {
            return Err(CliError::new(
                "--key, --model, --days and --csv require --history or --daily",
            ));
        }
        return usage_balance(&key, config, mode).await;
    }
    if args.daily && args.csv && !args.models.is_empty() {
        return Err(CliError::new(
            "--model can't filter the raw --daily --csv export",
        ));
    }
    if args.daily && args.csv && args.limit.is_some() {
        return Err(CliError::new(
            "--limit can't trim the raw --daily --csv export",
        ));
    }
    let days = args.days.or(if args.daily { Some(7) } else { None });
    if days.is_some_and(|days| !(1..=90).contains(&days)) {
        return Err(CliError::new("--days must be an integer between 1 and 90"));
    }
    let limit = if args.daily {
        args.limit
    } else {
        Some(args.limit.unwrap_or(20))
    };
    let max_limit = if args.daily { 100_000 } else { 50_000 };
    if limit.is_some_and(|limit| limit == 0 || limit > max_limit) {
        return Err(CliError::new("--limit is out of range"));
    }
    let mut key_ids = filter_keys
        .iter()
        .filter(|value| is_key_id(value))
        .cloned()
        .collect::<Vec<_>>();
    let names = filter_keys
        .iter()
        .filter(|value| !is_key_id(value))
        .cloned()
        .collect::<Vec<_>>();
    if !names.is_empty() {
        let value = json_request(config, &key, Method::GET, "/account/keys", None)
            .await
            .map_err(|error| CliError::new(error.message))?;
        let keys = value
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        key_ids.extend(resolve_key_ids(&keys, &names)?);
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if let Some(days) = days {
        query.append_pair("days", &days.to_string());
    }
    if args.daily && args.csv {
        query.append_pair("format", "csv");
        if !key_ids.is_empty() {
            query.append_pair("api_key_ids", &key_ids.join(","));
        }
    } else {
        if !args.daily {
            if let Some(limit) = limit {
                query.append_pair("limit", &limit.to_string());
            }
            if !key_ids.is_empty() {
                query.append_pair("api_key_ids", &key_ids.join(","));
            }
            if !args.models.is_empty() {
                query.append_pair("models", &args.models.join(","));
            }
        }
        if args.csv {
            query.append_pair("format", "csv");
        }
    }
    let query = query.finish();
    let path = if args.daily {
        "/account/usage/daily"
    } else {
        "/account/usage"
    };
    let path = if query.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{query}")
    };
    if args.csv {
        let response = raw_request(config, Some(&key), Method::GET, &path, None)
            .await
            .map_err(|error| CliError::new(format!("Failed to fetch usage: {}", error.message)))?;
        print!("{}", String::from_utf8_lossy(&response.body));
        return Ok(());
    }
    let value = json_request(config, &key, Method::GET, &path, None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch usage: {}", error.message)))?;
    let mut rows = value
        .get("usage")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if args.daily {
        rows.retain(|row| {
            (key_ids.is_empty()
                || string_field(row, "api_key_id")
                    .is_some_and(|id| key_ids.iter().any(|key_id| key_id == id)))
                && (args.models.is_empty()
                    || args
                        .models
                        .iter()
                        .any(|model| string_field(row, "model") == Some(model)))
        });
    }
    if let Some(limit) = limit {
        rows.truncate(limit as usize);
    }
    if mode == OutputMode::Json {
        return crate::emit_json(&rows);
    }
    if rows.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    if args.daily {
        let table = rows
            .iter()
            .map(|row| {
                vec![
                    string_field(row, "date").unwrap_or("-").to_string(),
                    string_field(row, "api_key").unwrap_or("-").to_string(),
                    string_field(row, "model").unwrap_or("-").to_string(),
                    num_field(row, "requests").unwrap_or(0.0).to_string(),
                    num_field(row, "cost_usd")
                        .map(|cost| format!("${cost:.4}"))
                        .unwrap_or_else(|| "-".to_string()),
                    string_field(row, "meter_source").unwrap_or("-").to_string(),
                ]
            })
            .collect::<Vec<_>>();
        print_table(
            &["date", "key", "model", "requests", "cost", "source"],
            &table,
        );
    } else {
        let table = rows
            .iter()
            .map(|row| {
                vec![
                    string_field(row, "timestamp").unwrap_or("-").to_string(),
                    string_field(row, "type").unwrap_or("-").to_string(),
                    string_field(row, "model").unwrap_or("-").to_string(),
                    string_field(row, "api_key").unwrap_or("-").to_string(),
                    tokens(row, true).to_string(),
                    tokens(row, false).to_string(),
                    num_field(row, "cost_usd")
                        .map(|cost| format!("${cost:.4}"))
                        .unwrap_or_else(|| "-".to_string()),
                    string_field(row, "meter_source").unwrap_or("-").to_string(),
                ]
            })
            .collect::<Vec<_>>();
        print_table(
            &[
                "time",
                "type",
                "model",
                "key",
                "tokens_in",
                "tokens_out",
                "cost",
                "source",
            ],
            &table,
        );
    }
    Ok(())
}

async fn usage_balance(key: &str, config: &Config, mode: OutputMode) -> CliResult<()> {
    let value = json_request(config, key, Method::GET, "/account/balance", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch balance: {}", error.message)))?;
    let wallet = value
        .get("accountBalance")
        .and_then(|balance| balance.get("total"))
        .and_then(num);
    let balance = num_field(&value, "balance");
    let key_budget = balance.filter(|balance| Some(*balance) != wallet);
    if mode == OutputMode::Json {
        let mut output = json!({
            "pollen": wallet.map(|value| json!(value)).unwrap_or_else(|| json!("unknown")),
        });
        if let Some(budget) = key_budget {
            output["key_budget"] = json!(budget);
        }
        return crate::emit_json(&output);
    }
    let mut output = json!({
        "balance": wallet.map(format_dollars).unwrap_or_else(|| "unknown".to_string()),
    });
    if let Some(budget) = key_budget {
        output["key_budget"] = json!(format_dollars(budget));
    }
    print_object(&output);
    Ok(())
}

fn tokens(row: &Value, input: bool) -> u64 {
    let fields: &[&str] = if input {
        &[
            "input_text_tokens",
            "input_cached_tokens",
            "input_cache_write_tokens",
            "input_audio_tokens",
            "input_image_tokens",
            "input_video_tokens",
        ]
    } else {
        &[
            "output_text_tokens",
            "output_reasoning_tokens",
            "output_audio_tokens",
            "output_image_tokens",
        ]
    };
    fields
        .iter()
        .filter_map(|field| num_field(row, field))
        .sum::<f64>() as u64
}

#[derive(Args)]
pub struct EarningsArgs {
    /// Rolling window in days
    #[arg(long, default_value = "30")]
    days: u64,
}

pub(crate) async fn earnings(
    args: EarningsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if !(1..=365).contains(&args.days) {
        return Err(CliError::new("--days must be an integer between 1 and 365"));
    }
    let key = require_key(config, key_override)?;
    let path = format!("/account/earnings?days={}", args.days);
    let value = json_request(config, &key, Method::GET, &path, None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch earnings: {}", error.message)))?;
    let daily = value.get("daily").cloned().unwrap_or_else(|| json!([]));
    let per_entity = value
        .get("perEntity")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if mode == OutputMode::Json {
        return crate::emit_json(&json!({"daily": daily, "perEntity": per_entity}));
    }
    if per_entity.is_empty() {
        eprintln!("No earnings in the last {} days.", args.days);
        return Ok(());
    }
    let total = per_entity
        .iter()
        .filter_map(|row| num_field(row, "pollen_earned"))
        .sum::<f64>();
    print_object(&json!({"total_earned": format!("${total:.4}"), "window_days": args.days}));
    let rows = per_entity
        .iter()
        .map(|row| {
            vec![
                string_field(row, "entity_name").unwrap_or("-").to_string(),
                string_field(row, "source").unwrap_or("-").to_string(),
                num_field(row, "requests").unwrap_or(0.0).to_string(),
                format!("${:.4}", num_field(row, "pollen_earned").unwrap_or(0.0)),
                format!("${:.2}", num_field(row, "cost_usd").unwrap_or(0.0)),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["entity", "source", "requests", "earned", "volume"], &rows);
    Ok(())
}

#[derive(Args)]
pub struct QuestsArgs {
    #[arg(long)]
    open: bool,
    #[arg(long)]
    claimable: bool,
    #[arg(long)]
    claimed: bool,
    #[arg(long)]
    closed: bool,
    #[arg(long)]
    coming_soon: bool,
}

pub(crate) async fn quests(
    args: QuestsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    let quest_data = json_request(config, &key, Method::GET, "/account/quests", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch quests: {}", error.message)))?;
    let reward_data = json_request(config, &key, Method::GET, "/account/quests/rewards", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch quests: {}", error.message)))?;
    let rewards = reward_data
        .get("rewards")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pending = rewards
        .iter()
        .filter(|reward| reward.get("claimedAt").is_some_and(Value::is_null))
        .collect::<Vec<_>>();
    let mut quests = quest_data
        .get("quests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for quest in &mut quests {
        let id = string_field(quest, "id").unwrap_or("");
        let claimable = pending
            .iter()
            .filter(|reward| string_field(reward, "questId") == Some(id))
            .map(|reward| (*reward).clone())
            .collect::<Vec<_>>();
        quest["claimableRewards"] = Value::Array(claimable);
        let status = quest_status(quest);
        quest["status"] = json!(status);
    }
    let any_filter = args.open || args.claimable || args.claimed || args.closed || args.coming_soon;
    if any_filter {
        quests.retain(|quest| {
            let status = string_field(quest, "status").unwrap_or("open");
            (args.open && status == "open")
                || (args.claimable && status == "claimable")
                || (args.claimed && status == "claimed")
                || (args.closed && status == "closed")
                || (args.coming_soon && status == "coming")
        });
    }
    if mode == OutputMode::Human && !pending.is_empty() {
        let total = pending
            .iter()
            .filter_map(|reward| num_field(reward, "pollenAmount"))
            .sum::<f64>();
        eprintln!(
            "{} reward(s) ready to claim (${}) — claim them at {}/quests",
            pending.len(),
            total,
            config.enter_url
        );
    }
    if mode == OutputMode::Json {
        return crate::emit_json(&quests);
    }
    if quests.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    let rows = quests
        .iter()
        .map(|quest| {
            let reward = quest.get("reward").unwrap_or(quest);
            let amount = num_field(reward, "pollenAmount")
                .or_else(|| num_field(quest, "rewardAmount"))
                .unwrap_or(0.0);
            let bucket = string_field(reward, "balanceBucket")
                .or_else(|| string_field(quest, "balanceBucket"))
                .unwrap_or("tier");
            vec![
                string_field(quest, "status").unwrap_or("open").to_string(),
                string_field(quest, "category").unwrap_or("-").to_string(),
                format!("{} ${}", if bucket == "pack" { "💳" } else { "🌱" }, amount),
                string_field(quest, "title").unwrap_or("-").to_string(),
                string_field(quest, "url").unwrap_or("-").to_string(),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["status", "category", "reward", "title", "url"], &rows);
    Ok(())
}

fn quest_status(quest: &Value) -> &'static str {
    let state = string_field(quest, "state").or_else(|| string_field(quest, "status"));
    if state == Some("coming_soon") {
        return "coming";
    }
    if quest
        .get("claimableRewards")
        .and_then(Value::as_array)
        .is_some_and(|rewards| !rewards.is_empty())
    {
        return "claimable";
    }
    if quest
        .get("reward")
        .and_then(|reward| reward.get("claimedAt"))
        .is_some_and(|claimed| !claimed.is_null())
    {
        return "claimed";
    }
    if state == Some("completed") {
        return "closed";
    }
    "open"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_timestamps_use_utc_iso_format() {
        assert_eq!(
            iso_timestamp(0).as_deref(),
            Some("1970-01-01T00:00:00.000Z")
        );
        assert_eq!(
            iso_timestamp(3_600).as_deref(),
            Some("1970-01-01T01:00:00.000Z")
        );
        assert_eq!(
            iso_timestamp(253_402_300_799).as_deref(),
            Some("9999-12-31T23:59:59.000Z")
        );
        assert!(iso_timestamp(253_402_300_800).is_none());
    }

    #[test]
    fn key_resolution_handles_ids_duplicates_and_near_matches() {
        let keys = json!([
            {"id": "id_kimi", "name": "kimi"},
            {"id": "id_kimi3", "name": "kimi3"},
            {"id": "id_harness", "name": "polli-harness-claude"}
        ]);
        let keys = keys.as_array().unwrap();
        let requested = vec!["id_harness".to_string(), "kimi".to_string()];
        let resolved = resolve_key_ids(keys, &requested)
            .map_err(|error| error.message)
            .unwrap();
        assert_eq!(resolved, vec!["id_harness", "id_kimi"]);
        assert!(is_key_id(&"a".repeat(32)));
        assert!(!is_key_id("kimi"));

        let duplicates = json!([
            {"id": "one", "name": "kimi"},
            {"id": "two", "name": "kimi"}
        ]);
        let error =
            resolve_key_ids(duplicates.as_array().unwrap(), &["kimi".to_string()]).unwrap_err();
        assert!(error.message.contains("Multiple keys named \"kimi\""));
        let error = resolve_key_ids(keys, &["kim".to_string()]).unwrap_err();
        assert!(error
            .message
            .contains("Unknown key \"kim\". Near matches: kimi, kimi3"));
    }
}
