use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::{
    harness::{HarnessAdapter, HarnessContext, HarnessModels, HarnessOptions},
    mcp::{read_json_object, write_json_object},
};

const POLLINATIONS: &str = "pollinations";
const POLLI_SKILL: &str = "# Pollinations\n\nUse the Pollinations provider configured by polli.\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalKind {
    Bloom,
    Crumb,
    Dsh,
    Hermes,
    OpenClaw,
    Pi,
    Prime,
    Tgpt,
    Vibe,
}

pub(crate) fn additional_adapter(id: &str) -> Option<Box<dyn HarnessAdapter>> {
    let kind = match id {
        "bloom" => LocalKind::Bloom,
        "crumb" => LocalKind::Crumb,
        "dsh" => LocalKind::Dsh,
        "hermes" => LocalKind::Hermes,
        "openclaw" => LocalKind::OpenClaw,
        "pi" => LocalKind::Pi,
        "prime" => LocalKind::Prime,
        "tgpt" => LocalKind::Tgpt,
        "vibe" => LocalKind::Vibe,
        "codex" => return Some(Box::new(CodexHarnessAdapter)),
        _ => return None,
    };
    Some(Box::new(LocalHarnessAdapter { kind }))
}

fn read_text(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

fn write_private(path: &Path, text: String) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(path, text).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn read_json_value(path: &Path, json5: bool) -> Result<Value, String> {
    let text = match read_text(path) {
        Some(text) if !text.trim().is_empty() => text,
        _ => return Ok(json!({})),
    };
    let value: Value = if json5 {
        json5::from_str(&text)
            .map_err(|_| format!("Cannot parse {}; leaving it unchanged.", path.display()))?
    } else {
        serde_json::from_str(&text)
            .map_err(|_| format!("Cannot parse {}; leaving it unchanged.", path.display()))?
    };
    if !value.is_object() {
        return Err(format!("{} must contain a JSON object", path.display()));
    }
    Ok(value)
}

fn write_json_value(path: &Path, value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .cloned()
        .ok_or_else(|| "Expected a JSON object".to_string())?;
    write_json_object(path, &object)
}

fn read_yaml_value(path: &Path) -> Result<Value, String> {
    let text = match read_text(path) {
        Some(text) if !text.trim().is_empty() => text,
        _ => return Ok(json!({})),
    };
    let yaml: serde_yaml::Value = serde_yaml::from_str(&text)
        .map_err(|_| format!("Cannot parse {}; leaving it unchanged.", path.display()))?;
    let value = serde_json::to_value(yaml).map_err(|error| error.to_string())?;
    if !value.is_object() && !value.is_array() && !value.is_null() {
        return Err(format!(
            "{} must contain a YAML mapping or list",
            path.display()
        ));
    }
    Ok(value)
}

fn write_yaml_value(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_yaml::to_string(value).map_err(|error| error.to_string())?;
    write_private(path, text)
}

fn read_toml_value(path: &Path) -> Result<Value, String> {
    let text = match read_text(path) {
        Some(text) if !text.trim().is_empty() => text,
        _ => return Ok(json!({})),
    };
    let value: toml::Value = toml::from_str(&text)
        .map_err(|_| format!("Cannot parse {}; leaving it unchanged.", path.display()))?;
    serde_json::to_value(value).map_err(|error| error.to_string())
}

fn write_toml_value(path: &Path, value: &Value) -> Result<(), String> {
    let value = toml::Value::try_from(value.clone()).map_err(|error| error.to_string())?;
    let text = toml::to_string(&value).map_err(|error| error.to_string())?;
    write_private(path, text)
}

fn get_path<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = root;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

fn set_path(root: &mut Value, path: &[&str], value: Value) {
    if path.is_empty() {
        *root = value;
        return;
    }
    let mut current = root;
    for key in &path[..path.len() - 1] {
        if !current.is_object() {
            *current = json!({});
        }
        current = current
            .as_object_mut()
            .expect("object initialized")
            .entry((*key).to_string())
            .or_insert_with(|| json!({}));
    }
    if !current.is_object() {
        *current = json!({});
    }
    current
        .as_object_mut()
        .expect("object initialized")
        .insert(path[path.len() - 1].to_string(), value);
}

fn remove_path(root: &mut Value, path: &[&str]) -> bool {
    let Some((last, parents)) = path.split_last() else {
        return false;
    };
    let mut current = root;
    for key in parents {
        let Some(next) = current.get_mut(*key) else {
            return false;
        };
        current = next;
    }
    current
        .as_object_mut()
        .and_then(|object| object.remove(*last))
        .is_some()
}

fn env_name(line: &str) -> Option<String> {
    let line = line.trim_start();
    let line = line.strip_prefix("export ").unwrap_or(line);
    let (name, _) = line.split_once('=')?;
    let name = name.trim();
    (!name.is_empty() && !name.starts_with('#')).then(|| name.to_string())
}

fn env_value(text: &str, name: &str) -> Option<String> {
    text.lines().find_map(|line| {
        if env_name(line).as_deref() != Some(name) {
            return None;
        }
        let value = line.split_once('=').map(|(_, value)| value)?.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .or_else(|| {
                value
                    .strip_prefix('\'')
                    .and_then(|value| value.strip_suffix('\''))
            })
            .unwrap_or(value);
        (!value.is_empty()).then(|| value.to_string())
    })
}

fn set_env(path: &Path, name: &str, value: Option<&str>) -> Result<bool, String> {
    let text = read_text(path).unwrap_or_default();
    let mut lines = text.split('\n').map(str::to_string).collect::<Vec<_>>();
    lines.retain(|line| env_name(line).as_deref() != Some(name));
    if let Some(value) = value {
        let line = format!(
            "{name}={}",
            serde_json::to_string(value).unwrap_or_default()
        );
        let insert_at = if lines.last().is_some_and(String::is_empty) {
            lines.len() - 1
        } else {
            lines.len()
        };
        lines.insert(insert_at, line);
    }
    let mut output = lines.join("\n");
    if value.is_some() && !output.ends_with('\n') {
        output.push('\n');
    }
    let changed = output != text;
    if changed {
        write_private(path, output)?;
    }
    Ok(changed)
}

fn skill_write(path: &Path) -> Result<(), String> {
    if !path.exists() {
        write_private(path, POLLI_SKILL.to_string())?;
    }
    Ok(())
}

fn skill_remove(path: &Path) -> bool {
    if read_text(path).as_deref() == Some(POLLI_SKILL) {
        let _ = std::fs::remove_file(path);
        true
    } else {
        false
    }
}

fn model_entries(models: &HarnessModels) -> Vec<Value> {
    models
        .models
        .iter()
        .map(|model| {
            let id = model.get("id").and_then(Value::as_str).unwrap_or("");
            let context = model
                .get("context_length")
                .or_else(|| model.get("contextWindow"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let input = model
                .get("input_modalities")
                .or_else(|| model.get("input"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_else(|| vec![json!("text")]);
            json!({"id": id, "name": id, "contextWindow": context, "input": input})
        })
        .filter(|model| !model["id"].as_str().unwrap_or("").is_empty())
        .collect()
}

fn compat() -> Value {
    json!({
        "supportsStore": false,
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": true,
        "supportsUsageInStreaming": true,
        "supportsStrictMode": false,
        "maxTokensField": "max_tokens"
    })
}

struct LocalHarnessAdapter {
    kind: LocalKind,
}

impl LocalHarnessAdapter {
    fn id(&self) -> &'static str {
        match self.kind {
            LocalKind::Bloom => "bloom",
            LocalKind::Crumb => "crumb",
            LocalKind::Dsh => "dsh",
            LocalKind::Hermes => "hermes",
            LocalKind::OpenClaw => "openclaw",
            LocalKind::Pi => "pi",
            LocalKind::Prime => "prime",
            LocalKind::Tgpt => "tgpt",
            LocalKind::Vibe => "vibe",
        }
    }

    fn label(&self) -> &'static str {
        match self.kind {
            LocalKind::Bloom => "Bloom CLI",
            LocalKind::Crumb => "Crumb",
            LocalKind::Dsh => "DeepSeek Harness",
            LocalKind::Hermes => "Hermes Agent",
            LocalKind::OpenClaw => "OpenClaw",
            LocalKind::Pi => "Pi",
            LocalKind::Prime => "Prime Agent",
            LocalKind::Tgpt => "tgpt",
            LocalKind::Vibe => "Mistral Vibe",
        }
    }

    fn home(&self, context: &HarnessContext) -> PathBuf {
        if self.kind == LocalKind::OpenClaw {
            if let Some(path) = std::env::var_os("OPENCLAW_STATE_DIR").filter(|v| !v.is_empty()) {
                return PathBuf::from(path);
            }
        }
        let (variable, fallback) = match self.kind {
            LocalKind::Bloom => ("BLOOM_HOME", ".bloom"),
            LocalKind::Crumb => ("CRUMB_HOME", ".crumb"),
            LocalKind::Dsh => ("DSH_HOME", ".dsh"),
            LocalKind::Hermes => ("HERMES_HOME", ".hermes"),
            LocalKind::OpenClaw => ("OPENCLAW_HOME", ".openclaw"),
            LocalKind::Pi => ("PI_CODING_AGENT_DIR", ".pi/agent"),
            LocalKind::Prime => ("PRIME_AGENT_CODING_AGENT_DIR", ".prime/agent"),
            LocalKind::Tgpt => ("TGPT_HOME", ".config/tgpt"),
            LocalKind::Vibe => ("VIBE_HOME", ".vibe"),
        };
        std::env::var_os(variable)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| context.home.join(fallback))
    }

    fn config_path(&self, context: &HarnessContext) -> PathBuf {
        match self.kind {
            LocalKind::Bloom => self.home(context).join(".env"),
            LocalKind::Crumb => self.home(context).join("pollinations.key"),
            LocalKind::Dsh => self.home(context).join("settings.yaml"),
            LocalKind::Hermes => self.home(context).join("config.yaml"),
            LocalKind::OpenClaw => std::env::var_os("OPENCLAW_CONFIG_PATH")
                .map(PathBuf::from)
                .unwrap_or_else(|| self.home(context).join("openclaw.json")),
            LocalKind::Pi | LocalKind::Prime => self.home(context).join("settings.json"),
            LocalKind::Tgpt => self.home(context).join("config.conf"),
            LocalKind::Vibe => self.home(context).join("config.toml"),
        }
    }

    fn env_path(&self, context: &HarnessContext) -> PathBuf {
        match self.kind {
            LocalKind::Crumb => self.config_path(context),
            LocalKind::Tgpt => self.config_path(context),
            _ => self.home(context).join(".env"),
        }
    }

    fn skill_path(&self, context: &HarnessContext) -> Option<PathBuf> {
        match self.kind {
            LocalKind::Dsh
            | LocalKind::Hermes
            | LocalKind::OpenClaw
            | LocalKind::Pi
            | LocalKind::Prime
            | LocalKind::Vibe => Some(self.home(context).join("skills/polli/SKILL.md")),
            _ => None,
        }
    }

    fn files(&self, context: &HarnessContext) -> Vec<PathBuf> {
        let home = self.home(context);
        match self.kind {
            LocalKind::Bloom => vec![self.env_path(context)],
            LocalKind::Crumb => vec![self.config_path(context)],
            LocalKind::Tgpt => vec![self.config_path(context)],
            LocalKind::Dsh => vec![
                self.config_path(context),
                self.env_path(context),
                home.join("cordis.patch.yml"),
                self.skill_path(context).unwrap(),
            ],
            LocalKind::Hermes | LocalKind::Vibe => vec![
                self.config_path(context),
                self.env_path(context),
                self.skill_path(context).unwrap(),
            ],
            LocalKind::OpenClaw => {
                vec![self.config_path(context), self.skill_path(context).unwrap()]
            }
            LocalKind::Pi | LocalKind::Prime => vec![
                home.join("models.json"),
                home.join("auth.json"),
                self.config_path(context),
                self.skill_path(context).unwrap(),
            ],
        }
    }

    fn result(&self, context: &HarnessContext, configured: bool, model: Option<String>) -> Value {
        let mut result = json!({
            "harness": self.id(),
            "label": self.label(),
            "configured": configured,
            "files": self.files(context).iter().map(|path| path.to_string_lossy()).collect::<Vec<_>>(),
        });
        if let Some(model) = model {
            result["model"] = json!(model);
        }
        result
    }

    fn existing_key_impl(&self, context: &HarnessContext) -> Option<String> {
        match self.kind {
            LocalKind::Crumb => read_text(&self.config_path(context))
                .map(|text| text.trim().to_string())
                .filter(|key| !key.is_empty()),
            LocalKind::Tgpt => env_value(
                &read_text(&self.config_path(context)).unwrap_or_default(),
                "POLLINATIONS_API_KEY",
            ),
            LocalKind::OpenClaw => read_json_value(&self.config_path(context), true)
                .ok()?
                .get("env")?
                .get("vars")?
                .get("POLLI_OPENCLAW_API_KEY")?
                .as_str()
                .map(str::to_string),
            LocalKind::Pi | LocalKind::Prime => {
                read_json_value(&self.home(context).join("auth.json"), false)
                    .ok()?
                    .get(POLLINATIONS)?
                    .get("key")?
                    .as_str()
                    .map(str::to_string)
            }
            LocalKind::Bloom => env_value(
                &read_text(&self.env_path(context)).unwrap_or_default(),
                "POLLINATIONS_API_KEY",
            ),
            LocalKind::Dsh => env_value(
                &read_text(&self.env_path(context)).unwrap_or_default(),
                "POLLI_DSH_API_KEY",
            ),
            LocalKind::Hermes => env_value(
                &read_text(&self.env_path(context)).unwrap_or_default(),
                "POLLI_HERMES_API_KEY",
            ),
            LocalKind::Vibe => env_value(
                &read_text(&self.env_path(context)).unwrap_or_default(),
                "POLLI_VIBE_API_KEY",
            ),
        }
    }

    fn on_impl(
        &self,
        context: &HarnessContext,
        options: &HarnessOptions,
        key: &str,
        models: &HarnessModels,
    ) -> Result<Value, String> {
        let home = self.home(context);
        match self.kind {
            LocalKind::Bloom => {
                set_env(&self.env_path(context), "POLLINATIONS_API_KEY", Some(key))?;
            }
            LocalKind::Crumb => {
                if options.model.is_some() {
                    return Err("Crumb picks models from its packs; use /model inside Crumb instead of --model".to_string());
                }
                write_private(&self.config_path(context), format!("{key}\n"))?;
            }
            LocalKind::Tgpt => {
                let path = self.config_path(context);
                let text = read_text(&path).unwrap_or_default();
                let managed = [
                    "AI_PROVIDER",
                    "POLLINATIONS_API_KEY",
                    "POLLINATIONS_MODEL",
                    "AI_API_KEY",
                ];
                let mut lines = text
                    .lines()
                    .filter(|line| {
                        env_name(line).is_none_or(|name| !managed.contains(&name.as_str()))
                    })
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                let at = if lines.last().is_some_and(String::is_empty) {
                    lines.len() - 1
                } else {
                    lines.len()
                };
                lines.splice(
                    at..at,
                    [
                        "AI_PROVIDER=\"pollinations\"".to_string(),
                        format!(
                            "POLLINATIONS_API_KEY={}",
                            serde_json::to_string(key).unwrap_or_default()
                        ),
                        format!(
                            "POLLINATIONS_MODEL={}",
                            serde_json::to_string(models.selected.as_str()).unwrap_or_default()
                        ),
                    ],
                );
                write_private(&path, format!("{}\n", lines.join("\n")))?;
            }
            LocalKind::OpenClaw => {
                let path = self.config_path(context);
                let mut doc = read_json_value(&path, true)?;
                set_path(
                    &mut doc,
                    &["env", "vars", "POLLI_OPENCLAW_API_KEY"],
                    json!(key),
                );
                set_path(
                    &mut doc,
                    &["models", "providers", POLLINATIONS],
                    json!({
                        "baseUrl": format!("{}/v1", context.base_url.trim_end_matches('/')),
                        "apiKey": "${POLLI_OPENCLAW_API_KEY}",
                        "api": "openai-completions",
                        "models": model_entries(models),
                    }),
                );
                set_path(
                    &mut doc,
                    &["agents", "defaults", "model", "primary"],
                    json!(format!("pollinations/{}", models.selected)),
                );
                write_json_value(&path, &doc)?;
                skill_write(&self.skill_path(context).unwrap())?;
            }
            LocalKind::Pi | LocalKind::Prime => {
                let models_path = home.join("models.json");
                let auth_path = home.join("auth.json");
                let settings_path = self.config_path(context);
                let mut models_doc = read_json_value(&models_path, false)?;
                let mut provider = json!({
                    "baseUrl": format!("{}/v1", context.base_url.trim_end_matches('/')),
                    "api": "openai-completions",
                    "compat": compat(),
                    "models": model_entries(models),
                });
                if self.kind == LocalKind::Prime {
                    provider["apiKey"] = json!(POLLINATIONS);
                }
                set_path(&mut models_doc, &["providers", POLLINATIONS], provider);
                write_json_value(&models_path, &models_doc)?;
                let mut auth = read_json_value(&auth_path, false)?;
                set_path(
                    &mut auth,
                    &[POLLINATIONS],
                    json!({"type": "api_key", "key": key}),
                );
                write_json_value(&auth_path, &auth)?;
                let mut settings = read_json_value(&settings_path, false)?;
                set_path(&mut settings, &["defaultProvider"], json!(POLLINATIONS));
                set_path(&mut settings, &["defaultModel"], json!(models.selected));
                write_json_value(&settings_path, &settings)?;
                skill_write(&self.skill_path(context).unwrap())?;
            }
            LocalKind::Hermes => {
                let path = self.config_path(context);
                let mut doc = read_yaml_value(&path)?;
                let existing = get_path(&doc, &["providers", POLLINATIONS]);
                let owned = existing.is_some_and(|provider| {
                    provider.get("api").and_then(Value::as_str)
                        == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                        && provider.get("key_env").and_then(Value::as_str)
                            == Some("POLLI_HERMES_API_KEY")
                });
                if existing.is_some_and(|value| !value.is_null()) && !owned {
                    return Err("An existing pollinations provider has different settings; leaving it unchanged.".to_string());
                }
                set_path(
                    &mut doc,
                    &["providers", POLLINATIONS, "name"],
                    json!("Pollinations"),
                );
                set_path(
                    &mut doc,
                    &["providers", POLLINATIONS, "api"],
                    json!(format!("{}/v1", context.base_url.trim_end_matches('/'))),
                );
                set_path(
                    &mut doc,
                    &["providers", POLLINATIONS, "key_env"],
                    json!("POLLI_HERMES_API_KEY"),
                );
                set_path(&mut doc, &["model", "provider"], json!(POLLINATIONS));
                set_path(&mut doc, &["model", "default"], json!(models.selected));
                write_yaml_value(&path, &doc)?;
                set_env(&self.env_path(context), "POLLI_HERMES_API_KEY", Some(key))?;
                skill_write(&self.skill_path(context).unwrap())?;
            }
            LocalKind::Dsh => {
                let path = self.config_path(context);
                let mut doc = read_yaml_value(&path)?;
                set_path(
                    &mut doc,
                    &["llm-pi-ai", "providers", POLLINATIONS],
                    json!({
                        "displayName": "Pollinations.ai",
                        "apiKeyEnv": "POLLI_DSH_API_KEY",
                        "api": "openai-completions",
                        "baseURL": format!("{}/v1", context.base_url.trim_end_matches('/')),
                        "compat": compat(),
                        "models": model_entries(models),
                    }),
                );
                set_path(
                    &mut doc,
                    &["agent-default-model", "provider"],
                    json!(POLLINATIONS),
                );
                set_path(
                    &mut doc,
                    &["agent-default-model", "model"],
                    json!(models.selected),
                );
                write_yaml_value(&path, &doc)?;
                set_env(&self.env_path(context), "POLLI_DSH_API_KEY", Some(key))?;
                self.write_dsh_mcp(context, options.mcp)?;
                skill_write(&self.skill_path(context).unwrap())?;
            }
            LocalKind::Vibe => {
                let path = self.config_path(context);
                let mut doc = read_toml_value(&path)?;
                let providers = doc
                    .get("providers")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if providers.iter().any(|provider| {
                    provider.get("name").and_then(Value::as_str) == Some(POLLINATIONS)
                        && !Self::vibe_provider_owned(provider, context)
                }) {
                    return Err("An existing pollinations provider has different settings; leaving it unchanged.".to_string());
                }
                let mut providers = providers
                    .into_iter()
                    .filter(|provider| {
                        provider.get("name").and_then(Value::as_str) != Some(POLLINATIONS)
                    })
                    .collect::<Vec<_>>();
                providers.push(json!({
                    "name": POLLINATIONS,
                    "api_base": format!("{}/v1", context.base_url.trim_end_matches('/')),
                    "api_key_env_var": "POLLI_VIBE_API_KEY",
                    "api_style": "openai",
                    "backend": "generic",
                }));
                doc["providers"] = json!(providers);
                let existing_models = doc
                    .get("models")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let aliases = model_entries(models)
                    .iter()
                    .map(|model| format!("pollinations/{}", model["id"].as_str().unwrap_or("")))
                    .collect::<Vec<_>>();
                if existing_models.iter().any(|model| {
                    model.get("provider").and_then(Value::as_str) != Some(POLLINATIONS)
                        && model
                            .get("alias")
                            .and_then(Value::as_str)
                            .is_some_and(|alias| aliases.contains(&alias.to_string()))
                }) {
                    return Err(
                        "An existing Vibe model uses a Pollinations alias; leaving it unchanged."
                            .to_string(),
                    );
                }
                let mut model_values = existing_models
                    .into_iter()
                    .filter(|model| {
                        model.get("provider").and_then(Value::as_str) != Some(POLLINATIONS)
                    })
                    .collect::<Vec<_>>();
                for entry in model_entries(models) {
                    let id = entry["id"].as_str().unwrap_or("");
                    model_values.push(json!({
                        "name": id,
                        "provider": POLLINATIONS,
                        "alias": format!("pollinations/{id}"),
                        "max_context_length": entry["contextWindow"],
                        "supports_images": entry["input"].as_array().is_some_and(|input| input.iter().any(|value| value.as_str() == Some("image"))),
                    }));
                }
                doc["models"] = json!(model_values);
                let active = format!("pollinations/{}", models.selected);
                doc["active_model"] = json!(active);
                set_path(&mut doc, &["utility_models", "title"], json!(active));
                set_path(
                    &mut doc,
                    &["utility_models", "smart_approve"],
                    json!(active),
                );
                write_toml_value(&path, &doc)?;
                set_env(&self.env_path(context), "POLLI_VIBE_API_KEY", Some(key))?;
                skill_write(&self.skill_path(context).unwrap())?;
            }
        }
        self.status_impl(context)
    }

    fn vibe_provider_owned(provider: &Value, context: &HarnessContext) -> bool {
        provider.get("name").and_then(Value::as_str) == Some(POLLINATIONS)
            && provider.get("api_base").and_then(Value::as_str)
                == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
            && provider.get("api_key_env_var").and_then(Value::as_str) == Some("POLLI_VIBE_API_KEY")
            && provider.get("api_style").and_then(Value::as_str) == Some("openai")
            && provider.get("backend").and_then(Value::as_str) == Some("generic")
    }

    fn write_dsh_mcp(&self, context: &HarnessContext, enabled: bool) -> Result<(), String> {
        let path = self.home(context).join("cordis.patch.yml");
        let mut doc = if read_text(&path).is_none_or(|text| text.trim().is_empty()) {
            json!([])
        } else {
            read_yaml_value(&path)?
        };
        if doc.is_null() {
            doc = json!([]);
        }
        let items = doc
            .as_array_mut()
            .ok_or_else(|| "cordis.patch.yml must contain a YAML list".to_string())?;
        for item in items.iter_mut() {
            if let Some(insert) = item.get_mut("insert").and_then(Value::as_array_mut) {
                insert.retain(|entry| {
                    entry.get("id").and_then(Value::as_str) != Some("mcp-pollinations")
                });
            }
        }
        if enabled {
            items.push(json!({
                "insert": [{
                    "id": "mcp-pollinations",
                    "name": "@deepseek-ai/dsh-mcp-client",
                    "config": {
                        "serverName": "pollinations",
                        "transport": "streamable-http",
                        "url": format!("{}/mcp/pollinations", context.base_url.trim_end_matches('/')),
                        "headers": {"Authorization": "`Bearer ${process.env.POLLI_DSH_API_KEY}`"},
                    }
                }]
            }));
        }
        write_yaml_value(&path, &doc)
    }

    fn strip(&self, context: &HarnessContext) -> Result<bool, String> {
        let home = self.home(context);
        let mut changed = false;
        match self.kind {
            LocalKind::Bloom => {
                changed |= set_env(&self.env_path(context), "POLLINATIONS_API_KEY", None)?
            }
            LocalKind::Crumb => {
                if self.config_path(context).exists() {
                    std::fs::remove_file(self.config_path(context))
                        .map_err(|error| error.to_string())?;
                    changed = true;
                }
            }
            LocalKind::Tgpt => {
                let path = self.config_path(context);
                let text = read_text(&path).unwrap_or_default();
                let provider = env_value(&text, "AI_PROVIDER");
                let managed = [
                    "AI_PROVIDER",
                    "POLLINATIONS_API_KEY",
                    "POLLINATIONS_MODEL",
                    "AI_API_KEY",
                ];
                let lines = text
                    .lines()
                    .filter(|line| {
                        env_name(line).is_none_or(|name| {
                            !managed.contains(&name.as_str())
                                || (name == "AI_PROVIDER"
                                    && provider.as_deref() != Some("pollinations"))
                        })
                    })
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                let output = format!("{}\n", lines.join("\n"));
                if output != text {
                    write_private(&path, output)?;
                    changed = true;
                }
            }
            LocalKind::OpenClaw => {
                let path = self.config_path(context);
                let mut doc = read_json_value(&path, true)?;
                changed |= remove_path(&mut doc, &["env", "vars", "POLLI_OPENCLAW_API_KEY"]);
                changed |= remove_path(&mut doc, &["models", "providers", POLLINATIONS]);
                if get_path(&doc, &["agents", "defaults", "model", "primary"])
                    .and_then(Value::as_str)
                    .is_some_and(|model| model.starts_with("pollinations/"))
                {
                    changed |= remove_path(&mut doc, &["agents", "defaults", "model", "primary"]);
                }
                if changed {
                    write_json_value(&path, &doc)?;
                }
                changed |= skill_remove(&self.skill_path(context).unwrap());
            }
            LocalKind::Pi | LocalKind::Prime => {
                let models_path = home.join("models.json");
                let auth_path = home.join("auth.json");
                let settings_path = self.config_path(context);
                let mut models_doc = read_json_value(&models_path, false)?;
                changed |= remove_path(&mut models_doc, &["providers", POLLINATIONS]);
                if changed {
                    write_json_value(&models_path, &models_doc)?;
                }
                let mut auth = read_json_value(&auth_path, false)?;
                let auth_changed = remove_path(&mut auth, &[POLLINATIONS]);
                if auth_changed {
                    write_json_value(&auth_path, &auth)?;
                }
                changed |= auth_changed;
                let mut settings = read_json_value(&settings_path, false)?;
                if get_path(&settings, &["defaultProvider"]).and_then(Value::as_str)
                    == Some(POLLINATIONS)
                {
                    changed |= remove_path(&mut settings, &["defaultProvider"]);
                    changed |= remove_path(&mut settings, &["defaultModel"]);
                }
                if changed {
                    write_json_value(&settings_path, &settings)?;
                }
                changed |= skill_remove(&self.skill_path(context).unwrap());
            }
            LocalKind::Hermes => {
                let path = self.config_path(context);
                let mut doc = read_yaml_value(&path)?;
                let owned = get_path(&doc, &["providers", POLLINATIONS, "api"])
                    .and_then(Value::as_str)
                    == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                    && get_path(&doc, &["providers", POLLINATIONS, "key_env"])
                        .and_then(Value::as_str)
                        == Some("POLLI_HERMES_API_KEY");
                if owned {
                    for field in ["name", "api", "key_env"] {
                        changed |= remove_path(&mut doc, &["providers", POLLINATIONS, field]);
                    }
                    if get_path(&doc, &["model", "provider"]).and_then(Value::as_str)
                        == Some(POLLINATIONS)
                    {
                        changed |= remove_path(&mut doc, &["model", "provider"]);
                        changed |= remove_path(&mut doc, &["model", "default"]);
                    }
                    if changed {
                        write_yaml_value(&path, &doc)?;
                    }
                    changed |= set_env(&self.env_path(context), "POLLI_HERMES_API_KEY", None)?;
                    changed |= skill_remove(&self.skill_path(context).unwrap());
                }
            }
            LocalKind::Dsh => {
                let path = self.config_path(context);
                let mut doc = read_yaml_value(&path)?;
                let owned = get_path(&doc, &["llm-pi-ai", "providers", POLLINATIONS, "apiKeyEnv"])
                    .and_then(Value::as_str)
                    == Some("POLLI_DSH_API_KEY");
                if owned {
                    changed |= remove_path(&mut doc, &["llm-pi-ai", "providers", POLLINATIONS]);
                    if get_path(&doc, &["agent-default-model", "provider"]).and_then(Value::as_str)
                        == Some(POLLINATIONS)
                    {
                        changed |= remove_path(&mut doc, &["agent-default-model", "provider"]);
                        changed |= remove_path(&mut doc, &["agent-default-model", "model"]);
                    }
                    if changed {
                        write_yaml_value(&path, &doc)?;
                    }
                }
                changed |= set_env(&self.env_path(context), "POLLI_DSH_API_KEY", None)?;
                self.write_dsh_mcp(context, false)?;
                changed |= skill_remove(&self.skill_path(context).unwrap());
            }
            LocalKind::Vibe => {
                let path = self.config_path(context);
                let mut doc = read_toml_value(&path)?;
                let providers = doc
                    .get("providers")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if providers
                    .iter()
                    .any(|provider| Self::vibe_provider_owned(provider, context))
                {
                    let mut providers = providers
                        .into_iter()
                        .filter(|provider| !Self::vibe_provider_owned(provider, context))
                        .collect::<Vec<_>>();
                    providers.shrink_to_fit();
                    doc["providers"] = json!(providers);
                    let models = doc
                        .get("models")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    doc["models"] = json!(models
                        .into_iter()
                        .filter(|model| model.get("provider").and_then(Value::as_str)
                            != Some(POLLINATIONS))
                        .collect::<Vec<_>>());
                    if get_path(&doc, &["active_model"])
                        .and_then(Value::as_str)
                        .is_some_and(|model| model.starts_with("pollinations/"))
                    {
                        remove_path(&mut doc, &["active_model"]);
                    }
                    for key in ["title", "smart_approve"] {
                        if get_path(&doc, &["utility_models", key])
                            .and_then(Value::as_str)
                            .is_some_and(|model| model.starts_with("pollinations/"))
                        {
                            remove_path(&mut doc, &["utility_models", key]);
                        }
                    }
                    write_toml_value(&path, &doc)?;
                    changed = true;
                }
                changed |= set_env(&self.env_path(context), "POLLI_VIBE_API_KEY", None)?;
                changed |= skill_remove(&self.skill_path(context).unwrap());
            }
        }
        Ok(changed)
    }

    fn status_impl(&self, context: &HarnessContext) -> Result<Value, String> {
        let key = self.existing_key_impl(context);
        let home = self.home(context);
        let skill = self.skill_path(context).is_some_and(|path| path.exists());
        let (configured, model) = match self.kind {
            LocalKind::Bloom | LocalKind::Crumb => (key.is_some(), None),
            LocalKind::Tgpt => {
                let text = read_text(&self.config_path(context)).unwrap_or_default();
                let configured = env_value(&text, "AI_PROVIDER").as_deref() == Some("pollinations")
                    && env_value(&text, "POLLINATIONS_API_KEY").is_some()
                    && env_value(&text, "POLLINATIONS_MODEL").is_some();
                (configured, env_value(&text, "POLLINATIONS_MODEL"))
            }
            LocalKind::OpenClaw => {
                let doc = read_json_value(&self.config_path(context), true)?;
                let provider = get_path(&doc, &["models", "providers", POLLINATIONS]);
                let primary = get_path(&doc, &["agents", "defaults", "model", "primary"])
                    .and_then(Value::as_str);
                let configured = provider.is_some_and(|provider| {
                    provider.get("baseUrl").and_then(Value::as_str)
                        == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                        && provider.get("api").and_then(Value::as_str) == Some("openai-completions")
                        && provider.get("apiKey").and_then(Value::as_str)
                            == Some("${POLLI_OPENCLAW_API_KEY}")
                }) && primary
                    .is_some_and(|model| model.starts_with("pollinations/"))
                    && key.is_some()
                    && skill;
                (
                    configured,
                    primary.map(|model| model.trim_start_matches("pollinations/").to_string()),
                )
            }
            LocalKind::Pi | LocalKind::Prime => {
                let models_doc = read_json_value(&home.join("models.json"), false)?;
                let settings = read_json_value(&self.config_path(context), false)?;
                let provider = get_path(&models_doc, &["providers", POLLINATIONS]);
                let configured = provider.is_some_and(|provider| {
                    provider.get("baseUrl").and_then(Value::as_str)
                        == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                        && provider.get("api").and_then(Value::as_str) == Some("openai-completions")
                }) && key.is_some()
                    && get_path(&settings, &["defaultProvider"]).and_then(Value::as_str)
                        == Some(POLLINATIONS)
                    && skill;
                let model = (get_path(&settings, &["defaultProvider"]).and_then(Value::as_str)
                    == Some(POLLINATIONS))
                .then(|| {
                    get_path(&settings, &["defaultModel"])
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                })
                .filter(|model| !model.is_empty());
                (configured, model)
            }
            LocalKind::Hermes => {
                let doc = read_yaml_value(&self.config_path(context))?;
                let owned = get_path(&doc, &["providers", POLLINATIONS, "api"])
                    .and_then(Value::as_str)
                    == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str())
                    && get_path(&doc, &["providers", POLLINATIONS, "key_env"])
                        .and_then(Value::as_str)
                        == Some("POLLI_HERMES_API_KEY");
                let configured = owned
                    && get_path(&doc, &["model", "provider"]).and_then(Value::as_str)
                        == Some(POLLINATIONS)
                    && key.is_some()
                    && skill;
                (
                    configured,
                    get_path(&doc, &["model", "default"])
                        .and_then(Value::as_str)
                        .map(str::to_string),
                )
            }
            LocalKind::Dsh => {
                let doc = read_yaml_value(&self.config_path(context))?;
                let owned = get_path(&doc, &["llm-pi-ai", "providers", POLLINATIONS, "apiKeyEnv"])
                    .and_then(Value::as_str)
                    == Some("POLLI_DSH_API_KEY")
                    && get_path(&doc, &["llm-pi-ai", "providers", POLLINATIONS, "api"])
                        .and_then(Value::as_str)
                        == Some("openai-completions")
                    && get_path(&doc, &["llm-pi-ai", "providers", POLLINATIONS, "baseURL"])
                        .and_then(Value::as_str)
                        == Some(format!("{}/v1", context.base_url.trim_end_matches('/')).as_str());
                let configured = owned
                    && get_path(&doc, &["agent-default-model", "provider"]).and_then(Value::as_str)
                        == Some(POLLINATIONS)
                    && key.is_some()
                    && skill;
                (
                    configured,
                    get_path(&doc, &["agent-default-model", "model"])
                        .and_then(Value::as_str)
                        .map(str::to_string),
                )
            }
            LocalKind::Vibe => {
                let doc = read_toml_value(&self.config_path(context))?;
                let providers = doc
                    .get("providers")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let models = doc
                    .get("models")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let active = get_path(&doc, &["active_model"]).and_then(Value::as_str);
                let configured = providers
                    .iter()
                    .any(|provider| Self::vibe_provider_owned(provider, context))
                    && models.iter().any(|model| {
                        model.get("provider").and_then(Value::as_str) == Some(POLLINATIONS)
                            && model.get("alias").and_then(Value::as_str) == active
                    })
                    && key.is_some();
                let model = models
                    .iter()
                    .find(|model| {
                        model.get("provider").and_then(Value::as_str) == Some(POLLINATIONS)
                            && model.get("alias").and_then(Value::as_str) == active
                    })
                    .and_then(|model| model.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                (configured, model)
            }
        };
        Ok(self.result(context, configured, model))
    }
}

impl HarnessAdapter for LocalHarnessAdapter {
    fn id(&self) -> &str {
        self.id()
    }
    fn label(&self) -> &str {
        self.label()
    }
    fn restart_hint(&self) -> &str {
        "Restart the harness to pick up the Pollinations configuration."
    }
    fn existing_key(&self, context: &HarnessContext) -> Option<String> {
        self.existing_key_impl(context)
    }
    fn on(
        &self,
        context: &HarnessContext,
        options: &HarnessOptions,
        key: &str,
        models: &HarnessModels,
    ) -> Result<Value, String> {
        self.on_impl(context, options, key, models)
    }
    fn off(&self, context: &HarnessContext) -> Result<Value, String> {
        let changed = self.strip(context)?;
        let mut result = self.status_impl(context)?;
        result["configured"] = json!(false);
        result["outcome"] = json!(if changed { "stripped" } else { "unchanged" });
        Ok(result)
    }
    fn status(&self, context: &HarnessContext) -> Result<Value, String> {
        self.status_impl(context)
    }
}

struct CodexHarnessAdapter;

impl HarnessAdapter for CodexHarnessAdapter {
    fn id(&self) -> &str {
        "codex"
    }
    fn label(&self) -> &str {
        "Codex"
    }
    fn restart_hint(&self) -> &str {
        "Restart Codex after configuring Codex Router."
    }
    fn existing_key(&self, _context: &HarnessContext) -> Option<String> {
        None
    }
    fn on(
        &self,
        _context: &HarnessContext,
        _options: &HarnessOptions,
        _key: &str,
        _models: &HarnessModels,
    ) -> Result<Value, String> {
        Err("Codex Router credential setup requires a dedicated-key lifecycle and is outside the safe local scope".to_string())
    }
    fn off(&self, _context: &HarnessContext) -> Result<Value, String> {
        Ok(
            json!({"harness": "codex", "label": "Codex", "configured": false, "outcome": "unchanged", "files": []}),
        )
    }
    fn status(&self, context: &HarnessContext) -> Result<Value, String> {
        let root = std::env::var_os("CODEX_ROUTER_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| context.home.join(".local/share/codex-router"));
        let package = read_json_object(&root.join("package.json")).unwrap_or_default();
        let installed = package.get("name").and_then(Value::as_str) == Some("codex-model-router");
        let version = package.get("version").and_then(Value::as_str).unwrap_or("");
        Ok(json!({
            "harness": "codex", "label": "Codex", "configured": false,
            "routerInstalled": installed, "routerVersion": version,
            "routerCompatible": installed && codex_router_version_compatible(version), "files": [],
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options() -> HarnessOptions {
        HarnessOptions {
            model: None,
            mcp: true,
            browser: true,
            expires_in: None,
            budget: None,
            models: Vec::new(),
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
    fn all_requested_harnesses_are_registered() {
        for id in [
            "bloom", "codex", "crumb", "dsh", "hermes", "openclaw", "pi", "prime", "tgpt", "vibe",
        ] {
            assert!(additional_adapter(id).is_some(), "missing {id}");
        }
    }

    #[test]
    fn local_harnesses_configure_and_strip_in_temporary_homes() {
        for id in [
            "bloom", "crumb", "dsh", "hermes", "openclaw", "pi", "prime", "tgpt", "vibe",
        ] {
            let home = tempfile::tempdir().unwrap();
            let context = HarnessContext {
                home: home.path().to_path_buf(),
                base_url: "https://gen.pollinations.ai".to_string(),
            };
            let adapter = additional_adapter(id).unwrap();
            let configured = adapter
                .on(&context, &options(), "sk_test", &models())
                .unwrap_or_else(|error| panic!("{id} configure failed: {error}"));
            assert_eq!(configured["configured"], true, "{id} did not configure");
            let stripped = adapter
                .off(&context)
                .unwrap_or_else(|error| panic!("{id} strip failed: {error}"));
            assert_eq!(stripped["configured"], false, "{id} remained configured");
        }
    }

    #[test]
    fn codex_version_check_is_lexicographic() {
        assert!(codex_router_version_compatible("v0.6.0"));
        assert!(codex_router_version_compatible("0.10.0"));
        assert!(codex_router_version_compatible("1.0.0"));
        assert!(!codex_router_version_compatible("0.5.9"));
        assert!(!codex_router_version_compatible("not-a-version"));
    }
}

pub fn codex_router_version_compatible(value: &str) -> bool {
    let value = value.trim().trim_start_matches('v');
    let parts = value
        .split('.')
        .take(3)
        .map(|part| part.parse::<u64>())
        .collect::<Result<Vec<_>, _>>();
    let Ok(parts) = parts else {
        return false;
    };
    if parts.len() < 3 {
        return false;
    }
    let minimum = [0, 6, 0];
    for index in 0..3 {
        if parts[index] > minimum[index] {
            return true;
        }
        if parts[index] < minimum[index] {
            return false;
        }
    }
    true
}
