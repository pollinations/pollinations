use std::path::PathBuf;

use clap::Args;
use reqwest::Method;
use serde_json::{json, Map, Value};

use crate::{
    account::raw_request,
    config::Config,
    get_json,
    mcp::{read_json_object, write_json_object},
    output::{print_object, OutputMode},
    require_key, string_field, CliError, CliResult,
};

#[derive(Args)]
pub struct HarnessArgs {
    harness: String,
    #[arg(default_value = "on")]
    action: String,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    no_mcp: bool,
    #[arg(long)]
    no_browser: bool,
    #[arg(long)]
    expires_in: Option<String>,
    #[arg(long)]
    budget: Option<String>,
    #[arg(long, num_args = 1..)]
    models: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct HarnessContext {
    pub home: PathBuf,
    pub base_url: String,
}

impl HarnessContext {
    fn from_config(config: &Config) -> Self {
        Self {
            home: config
                .config_dir
                .parent()
                .unwrap_or(config.config_dir.as_path())
                .to_path_buf(),
            base_url: config.base_url.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct HarnessModels {
    pub selected: String,
    pub models: Vec<Value>,
}

pub trait HarnessAdapter {
    fn id(&self) -> &str;
    fn label(&self) -> &str;
    fn restart_hint(&self) -> &str;
    fn existing_key(&self, context: &HarnessContext) -> Option<String>;
    fn on(
        &self,
        context: &HarnessContext,
        options: &HarnessOptions,
        key: &str,
        models: &HarnessModels,
    ) -> Result<Value, String>;
    fn off(&self, context: &HarnessContext) -> Result<Value, String>;
    fn status(&self, context: &HarnessContext) -> Result<Value, String>;
}

#[derive(Debug, Clone)]
pub struct HarnessOptions {
    pub model: Option<String>,
    pub mcp: bool,
    pub browser: bool,
    pub expires_in: Option<String>,
    pub budget: Option<String>,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HarnessKind {
    ClaudeCode,
    OpenCode,
}

struct JsonHarnessAdapter {
    kind: HarnessKind,
}

impl JsonHarnessAdapter {
    fn new(kind: HarnessKind) -> Self {
        Self { kind }
    }

    fn id(&self) -> &'static str {
        match self.kind {
            HarnessKind::ClaudeCode => "claude-code",
            HarnessKind::OpenCode => "opencode",
        }
    }

    fn label(&self) -> &'static str {
        match self.kind {
            HarnessKind::ClaudeCode => "Claude Code",
            HarnessKind::OpenCode => "OpenCode",
        }
    }

    fn settings_path(&self, context: &HarnessContext) -> PathBuf {
        match self.kind {
            HarnessKind::ClaudeCode => context.home.join(".pollinations/claude-code.json"),
            HarnessKind::OpenCode => opencode_config_path(context),
        }
    }

    fn read_config(&self, context: &HarnessContext) -> Result<Map<String, Value>, String> {
        read_json_object(&self.settings_path(context))
    }

    fn write_config(
        &self,
        context: &HarnessContext,
        config: &Map<String, Value>,
    ) -> Result<(), String> {
        write_json_object(&self.settings_path(context), config)
    }

    fn result(&self, context: &HarnessContext, configured: bool) -> Result<Value, String> {
        let mut result = json!({
            "harness": self.id(),
            "label": self.label(),
            "configured": configured,
            "files": [self.settings_path(context).to_string_lossy()],
        });
        if let Ok(config) = self.read_config(context) {
            match self.kind {
                HarnessKind::ClaudeCode => {
                    if let Some(model) = config
                        .get("env")
                        .and_then(|env| env.get("ANTHROPIC_MODEL"))
                        .and_then(Value::as_str)
                    {
                        result["model"] = json!(model);
                    }
                }
                HarnessKind::OpenCode => {
                    if let Some(model) = config.get("model").and_then(Value::as_str) {
                        if let Some(model) = model.strip_prefix("pollinations/") {
                            result["model"] = json!(model);
                        }
                    }
                }
            }
        }
        Ok(result)
    }

    fn status_impl(&self, context: &HarnessContext) -> Result<Value, String> {
        let config = self.read_config(context)?;
        let configured = match self.kind {
            HarnessKind::ClaudeCode => {
                let env = config.get("env").and_then(Value::as_object);
                env.is_some_and(|env| {
                    env.get("ANTHROPIC_BASE_URL").and_then(Value::as_str)
                        == Some(context.base_url.as_str())
                        && env
                            .get("ANTHROPIC_AUTH_TOKEN")
                            .and_then(Value::as_str)
                            .is_some_and(|key| !key.is_empty())
                        && env
                            .get("ANTHROPIC_MODEL")
                            .and_then(Value::as_str)
                            .is_some_and(|model| !model.is_empty())
                })
            }
            HarnessKind::OpenCode => {
                let provider = config
                    .get("provider")
                    .and_then(|provider| provider.get("pollinations"));
                let owned = provider.is_some_and(|provider| {
                    provider
                        .get("options")
                        .and_then(|options| options.get("baseURL"))
                        .and_then(Value::as_str)
                        == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                });
                let model = config
                    .get("model")
                    .and_then(Value::as_str)
                    .is_some_and(|model| model.starts_with("pollinations/"));
                let key = provider
                    .and_then(|provider| provider.get("options"))
                    .and_then(|options| options.get("apiKey"))
                    .and_then(Value::as_str)
                    .is_some_and(|key| !key.is_empty());
                owned && model && key
            }
        };
        self.result(context, configured)
    }

    fn existing_key_impl(&self, context: &HarnessContext) -> Option<String> {
        let config = self.read_config(context).ok()?;
        match self.kind {
            HarnessKind::ClaudeCode => config
                .get("env")?
                .get("ANTHROPIC_AUTH_TOKEN")?
                .as_str()
                .map(str::to_string),
            HarnessKind::OpenCode => config
                .get("provider")?
                .get("pollinations")?
                .get("options")?
                .get("apiKey")?
                .as_str()
                .map(str::to_string),
        }
    }

    fn on_impl(
        &self,
        context: &HarnessContext,
        key: &str,
        models: &HarnessModels,
    ) -> Result<Value, String> {
        let mut config = self.read_config(context)?;
        match self.kind {
            HarnessKind::ClaudeCode => {
                let model_vars = [
                    "ANTHROPIC_MODEL",
                    "ANTHROPIC_DEFAULT_FABLE_MODEL",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                ];
                let mut env = Map::new();
                env.insert("ANTHROPIC_BASE_URL".to_string(), json!(context.base_url));
                env.insert("ANTHROPIC_AUTH_TOKEN".to_string(), json!(key));
                for name in model_vars {
                    env.insert(name.to_string(), json!(models.selected));
                }
                config.insert("env".to_string(), Value::Object(env));
                self.write_config(context, &config)?;
            }
            HarnessKind::OpenCode => {
                let base_url = format!("{}/v1", context.base_url.trim_end_matches('/'));
                let mut provider_models = Map::new();
                for model in &models.models {
                    let id = string_field(model, "id").unwrap_or("");
                    if id.is_empty() {
                        continue;
                    }
                    let context_length = model
                        .get("context_length")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let input = model
                        .get("input_modalities")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_else(|| vec![json!("text")])
                        .into_iter()
                        .filter_map(|modality| modality.as_str().map(str::to_string))
                        .filter(|modality| matches!(modality.as_str(), "text" | "image"))
                        .collect::<Vec<_>>();
                    provider_models.insert(
                        id.to_string(),
                        json!({
                            "name": id,
                            "tool_call": true,
                            "limit": {"context": context_length, "output": context_length.min(32768)},
                            "modalities": {"input": input, "output": ["text"]},
                        }),
                    );
                }
                let provider = json!({
                    "npm": "@ai-sdk/openai-compatible",
                    "name": "Pollinations",
                    "options": {"baseURL": base_url, "apiKey": key},
                    "models": provider_models,
                });
                let mut providers = config
                    .get("provider")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                providers.insert("pollinations".to_string(), provider);
                config.insert("provider".to_string(), Value::Object(providers));
                config.insert(
                    "model".to_string(),
                    json!(format!("pollinations/{}", models.selected)),
                );
                if !config.contains_key("$schema") {
                    config.insert(
                        "$schema".to_string(),
                        json!("https://opencode.ai/config.json"),
                    );
                }
                self.write_config(context, &config)?;
            }
        }
        self.status_impl(context)
    }

    fn off_impl(&self, context: &HarnessContext) -> Result<Value, String> {
        let path = self.settings_path(context);
        let existed = path.exists();
        match self.kind {
            HarnessKind::ClaudeCode => {
                if existed {
                    std::fs::remove_file(&path).map_err(|error| error.to_string())?;
                }
            }
            HarnessKind::OpenCode => {
                let mut config = self.read_config(context)?;
                let mut changed = false;
                if let Some(providers) = config.get_mut("provider").and_then(Value::as_object_mut) {
                    if providers.get("pollinations").is_some_and(|provider| {
                        provider
                            .get("options")
                            .and_then(|options| options.get("baseURL"))
                            .and_then(Value::as_str)
                            == Some(
                                format!("{}/v1", context.base_url.trim_end_matches('/')).as_str(),
                            )
                    }) {
                        providers.remove("pollinations");
                        changed = true;
                    }
                    if providers.is_empty() {
                        config.remove("provider");
                    }
                }
                if config
                    .get("model")
                    .and_then(Value::as_str)
                    .is_some_and(|model| model.starts_with("pollinations/"))
                {
                    config.remove("model");
                    changed = true;
                }
                if changed {
                    self.write_config(context, &config)?;
                }
            }
        }
        let mut result = self.status_impl(context)?;
        result["configured"] = json!(false);
        result["outcome"] = json!(if existed { "stripped" } else { "unchanged" });
        Ok(result)
    }
}

fn opencode_config_path(context: &HarnessContext) -> PathBuf {
    if let Some(path) = std::env::var_os("OPENCODE_CONFIG") {
        return PathBuf::from(path);
    }
    let directory = std::env::var_os("OPENCODE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| context.home.join(".config/opencode"));
    for name in ["opencode.jsonc", "opencode.json", "config.json"] {
        let path = directory.join(name);
        if path.exists() {
            return path;
        }
    }
    directory.join("opencode.json")
}

impl HarnessAdapter for JsonHarnessAdapter {
    fn id(&self) -> &str {
        self.id()
    }
    fn label(&self) -> &str {
        self.label()
    }
    fn restart_hint(&self) -> &str {
        match self.kind {
            HarnessKind::ClaudeCode => {
                "Launch with: claude --settings ~/.pollinations/claude-code.json"
            }
            HarnessKind::OpenCode => {
                "Restart OpenCode, then pick a Pollinations model with /models."
            }
        }
    }
    fn existing_key(&self, context: &HarnessContext) -> Option<String> {
        self.existing_key_impl(context)
    }
    fn on(
        &self,
        context: &HarnessContext,
        _options: &HarnessOptions,
        key: &str,
        models: &HarnessModels,
    ) -> Result<Value, String> {
        self.on_impl(context, key, models)
    }
    fn off(&self, context: &HarnessContext) -> Result<Value, String> {
        self.off_impl(context)
    }
    fn status(&self, context: &HarnessContext) -> Result<Value, String> {
        self.status_impl(context)
    }
}

fn find_adapter(id: &str) -> Option<Box<dyn HarnessAdapter>> {
    match id {
        "claude-code" => Some(Box::new(JsonHarnessAdapter::new(HarnessKind::ClaudeCode))),
        "opencode" => Some(Box::new(JsonHarnessAdapter::new(HarnessKind::OpenCode))),
        _ => crate::harness_local::additional_adapter(id),
    }
}

fn known_harnesses() -> &'static str {
    "claude-code, opencode, bloom, codex, crumb, dsh, hermes, openclaw, pi, prime, tgpt, vibe"
}

async fn fetch_harness_models(config: &Config, selected: &str) -> CliResult<HarnessModels> {
    let value = get_json(
        &reqwest::Client::new(),
        &config.base_url,
        "/v1/models",
        None,
    )
    .await
    .map_err(|error| CliError::new(format!("Failed to fetch harness models: {}", error.message)))?;
    let data = value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let usable = data
        .into_iter()
        .filter(|model| {
            model.get("tools").and_then(Value::as_bool) == Some(true)
                && model
                    .get("output_modalities")
                    .and_then(Value::as_array)
                    .is_some_and(|values| values.iter().any(|value| value.as_str() == Some("text")))
                && model
                    .get("supported_endpoints")
                    .and_then(Value::as_array)
                    .is_some_and(|values| {
                        values
                            .iter()
                            .any(|value| value.as_str() == Some("/v1/chat/completions"))
                    })
                && model
                    .get("context_length")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    > 0
                && model.get("agent").map_or(true, |agent| {
                    agent.is_null() || agent.as_bool() == Some(false)
                })
                && model.get("community").and_then(Value::as_bool) != Some(true)
        })
        .collect::<Vec<_>>();
    let selected_model = usable
        .iter()
        .find(|model| string_field(model, "id") == Some(selected))
        .or_else(|| {
            usable.iter().find(|model| {
                model
                    .get("aliases")
                    .and_then(Value::as_array)
                    .is_some_and(|aliases| {
                        aliases.iter().any(|alias| alias.as_str() == Some(selected))
                    })
            })
        })
        .ok_or_else(|| {
            CliError::new(format!(
                "Model \"{selected}\" is not a tool-calling text model. Run: polli models"
            ))
        })?;
    Ok(HarnessModels {
        selected: string_field(selected_model, "id")
            .unwrap_or(selected)
            .to_string(),
        models: usable,
    })
}

fn emit_result(result: &Value, mode: OutputMode) -> CliResult<()> {
    if mode == OutputMode::Json {
        crate::emit_json(result)
    } else {
        print_object(result);
        Ok(())
    }
}

async fn run_on(
    args: &HarnessArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
    adapter: &dyn HarnessAdapter,
) -> CliResult<()> {
    let context = HarnessContext::from_config(config);
    let options = HarnessOptions {
        model: args.model.clone(),
        mcp: !args.no_mcp,
        browser: !args.no_browser,
        expires_in: args.expires_in.clone(),
        budget: args.budget.clone(),
        models: args.models.clone(),
    };
    let key = if let Some(key) = key_override.filter(|key| !key.is_empty()) {
        key.to_string()
    } else if let Some(key) = adapter.existing_key(&context) {
        key
    } else {
        require_key(config, None)?
    };
    let _ = (
        &options.mcp,
        &options.browser,
        &options.expires_in,
        &options.budget,
        &options.models,
    );
    let selected = options
        .model
        .clone()
        .unwrap_or_else(|| "openai/gpt-6-sol".to_string());
    let models = fetch_harness_models(config, &selected).await?;
    let result = adapter
        .on(&context, &options, &key, &models)
        .map_err(|error| {
            CliError::new(format!("Failed to connect {}: {error}", adapter.label()))
        })?;
    let _ = raw_request(
        config,
        None,
        Method::POST,
        "/account/polli/harness-on",
        Some(json!({"harness": adapter.id()})),
    )
    .await;
    if mode == OutputMode::Human {
        eprintln!("{}", adapter.restart_hint());
    }
    emit_result(&result, mode)
}

fn run_off(
    args: &HarnessArgs,
    config: &Config,
    mode: OutputMode,
    adapter: &dyn HarnessAdapter,
) -> CliResult<()> {
    let context = HarnessContext::from_config(config);
    let result = adapter.off(&context).map_err(|error| {
        CliError::new(format!("Failed to disconnect {}: {error}", adapter.label()))
    })?;
    if mode == OutputMode::Human
        && result.get("outcome").and_then(Value::as_str) != Some("unchanged")
    {
        eprintln!("{}", adapter.restart_hint());
    }
    let _ = args;
    emit_result(&result, mode)
}

fn run_status(config: &Config, mode: OutputMode, adapter: &dyn HarnessAdapter) -> CliResult<()> {
    let context = HarnessContext::from_config(config);
    let result = adapter.status(&context).map_err(|error| {
        CliError::new(format!("Failed to inspect {}: {error}", adapter.label()))
    })?;
    emit_result(&result, mode)
}

pub(crate) async fn harness(
    args: HarnessArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let adapter = find_adapter(&args.harness).ok_or_else(|| {
        CliError::new(format!(
            "Unknown or unavailable harness \"{}\". Supported clients: {}",
            args.harness,
            known_harnesses()
        ))
    })?;
    match args.action.as_str() {
        "on" => run_on(&args, config, key_override, mode, &*adapter).await,
        "off" => run_off(&args, config, mode, &*adapter),
        "status" => run_status(config, mode, &*adapter),
        action => Err(CliError::new(format!("Unknown harness action: {action}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn context(home: &Path) -> HarnessContext {
        HarnessContext {
            home: home.to_path_buf(),
            base_url: "https://gen.pollinations.ai".to_string(),
        }
    }

    fn models() -> HarnessModels {
        HarnessModels {
            selected: "model-one".to_string(),
            models: vec![
                json!({"id": "model-one", "context_length": 1000, "input_modalities": ["text"]}),
            ],
        }
    }

    #[test]
    fn claude_code_adapter_writes_and_removes_only_its_settings() {
        let home = tempfile::tempdir().unwrap();
        let context = context(home.path());
        let adapter = JsonHarnessAdapter::new(HarnessKind::ClaudeCode);
        let options = HarnessOptions {
            model: None,
            mcp: true,
            browser: true,
            expires_in: None,
            budget: None,
            models: Vec::new(),
        };
        let result = adapter
            .on(&context, &options, "sk_test", &models())
            .unwrap();
        assert_eq!(result["configured"], true);
        assert!(context.home.join(".pollinations/claude-code.json").exists());
        let off = adapter.off(&context).unwrap();
        assert_eq!(off["outcome"], "stripped");
        assert!(!context.home.join(".pollinations/claude-code.json").exists());
    }

    #[test]
    fn opencode_adapter_preserves_other_providers() {
        let home = tempfile::tempdir().unwrap();
        let context = context(home.path());
        let path = opencode_config_path(&context);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            json!({"provider": {"other": {"options": {}}}}).to_string(),
        )
        .unwrap();
        let adapter = JsonHarnessAdapter::new(HarnessKind::OpenCode);
        let options = HarnessOptions {
            model: None,
            mcp: true,
            browser: true,
            expires_in: None,
            budget: None,
            models: Vec::new(),
        };
        let result = adapter
            .on(&context, &options, "sk_test", &models())
            .unwrap();
        assert_eq!(result["configured"], true);
        let config = read_json_object(&path).unwrap();
        assert!(config["provider"].get("other").is_some());
        assert!(config["provider"].get("pollinations").is_some());
    }
}
