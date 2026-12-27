use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use clap::{Args, Subcommand};
use serde_json::{json, Map, Value};

use crate::{
    config::Config,
    get_json,
    output::{print_table, OutputMode},
    require_key, string_field, CliError, CliResult,
};

#[derive(Args)]
pub struct McpArgs {
    #[command(subcommand)]
    command: McpCommand,
}

#[derive(Subcommand)]
enum McpCommand {
    /// List the live MCP server catalog
    List,
    /// Install Pollinations MCP servers into a client
    Install(McpInstallArgs),
    /// Remove Pollinations-owned MCP entries from a client
    Remove(McpRemoveArgs),
    /// Show which Pollinations MCP servers a client has
    Status { client: Option<String> },
}

#[derive(Args)]
struct McpInstallArgs {
    client: String,
    servers: Vec<String>,
    #[arg(long)]
    all: bool,
    #[arg(long)]
    no_browser: bool,
}

#[derive(Args)]
struct McpRemoveArgs {
    client: String,
    servers: Vec<String>,
}

pub(crate) async fn mcp(
    args: McpArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    match args.command {
        McpCommand::List => list(config, key_override, mode).await,
        McpCommand::Install(args) => install(args, config, key_override, mode).await,
        McpCommand::Remove(args) => remove(args, config, mode),
        McpCommand::Status { client } => status(client, config, mode),
    }
}

async fn fetch_catalog(config: &Config, key_override: Option<&str>) -> CliResult<Vec<Value>> {
    let key = config
        .resolve_api_key(key_override)
        .filter(|key| !key.is_empty());
    let value = get_json(
        &reqwest::Client::new(),
        &config.base_url,
        "/mcp",
        key.as_deref(),
    )
    .await
    .map_err(|error| {
        CliError::new(format!(
            "Failed to fetch the MCP server catalog: {}",
            error.message
        ))
    })?;
    let data = value.get("data").and_then(Value::as_array).ok_or_else(|| {
        CliError::new("Failed to fetch the MCP server catalog: expected data array")
    })?;
    Ok(data
        .iter()
        .filter(|server| {
            string_field(server, "id").is_some_and(|id| !id.is_empty())
                && string_field(server, "url").is_some_and(|url| !url.is_empty())
        })
        .cloned()
        .collect())
}

async fn list(config: &Config, key_override: Option<&str>, mode: OutputMode) -> CliResult<()> {
    let data = fetch_catalog(config, key_override).await?;
    let servers = data
        .iter()
        .map(|server| {
            json!({
                "id": string_field(server, "id").unwrap_or(""),
                "name": string_field(server, "name").unwrap_or(""),
                "url": string_field(server, "url").unwrap_or(""),
                "description": string_field(server, "description").unwrap_or(""),
            })
        })
        .collect::<Vec<_>>();
    if mode == OutputMode::Json {
        return crate::emit_json(&servers);
    }
    if servers.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    let rows = servers
        .iter()
        .map(|server| {
            ["id", "name", "url", "description"]
                .iter()
                .map(|field| string_field(server, field).unwrap_or("").to_string())
                .collect()
        })
        .collect::<Vec<_>>();
    print_table(&["id", "name", "url", "description"], &rows);
    Ok(())
}

#[derive(Debug, Clone)]
pub struct McpContext {
    pub home: PathBuf,
    pub base_url: String,
}

impl McpContext {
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

/// A client adapter owns only its config-file wiring. Foreign MCP entries are
/// never overwritten or removed.
pub trait McpClientAdapter {
    fn install(&self, context: &McpContext, servers: &[Value], key: &str) -> Result<Value, String>;
    fn remove(&self, context: &McpContext, server_ids: &[String]) -> Result<Value, String>;
    fn status(&self, context: &McpContext) -> Result<Vec<String>, String>;
    fn existing_key(&self, context: &McpContext) -> Option<String>;
}

#[derive(Debug, Clone, Copy)]
enum EntryStyle {
    Url,
    Remote,
    Http,
    StreamableHttp,
    ServerUrl,
}

#[derive(Debug, Clone)]
struct JsonMcpClient {
    id: &'static str,
    label: &'static str,
    path: fn(&Path) -> PathBuf,
    table: &'static str,
    style: EntryStyle,
}

fn home_path(home: &Path, relative: &str) -> PathBuf {
    home.join(relative)
}

fn cursor_path(home: &Path) -> PathBuf {
    home_path(home, ".cursor/mcp.json")
}
fn opencode_path(home: &Path) -> PathBuf {
    home_path(home, ".config/opencode/opencode.json")
}
fn copilot_path(home: &Path) -> PathBuf {
    home_path(home, ".copilot/mcp-config.json")
}
fn windsurf_path(home: &Path) -> PathBuf {
    home_path(home, ".codeium/windsurf/mcp_config.json")
}
fn antigravity_path(home: &Path) -> PathBuf {
    home_path(home, ".gemini/config/mcp_config.json")
}
fn cline_path(home: &Path) -> PathBuf {
    home_path(home, ".cline/mcp.json")
}
fn kiro_path(home: &Path) -> PathBuf {
    home_path(home, ".kiro/settings/mcp.json")
}
fn warp_path(home: &Path) -> PathBuf {
    home_path(home, ".warp/.mcp.json")
}
fn pi_path(home: &Path) -> PathBuf {
    home_path(home, ".pi/agent/mcp.json")
}
fn vscode_path(home: &Path) -> PathBuf {
    if cfg!(windows) {
        let base = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        base.join("Code/User/mcp.json")
    } else if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Code/User/mcp.json")
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("Code/User/mcp.json")
    }
}
fn zed_path(home: &Path) -> PathBuf {
    if cfg!(windows) {
        let base = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        base.join("Zed/settings.json")
    } else if cfg!(target_os = "macos") {
        home.join(".config/zed/settings.json")
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("zed/settings.json")
    }
}

fn json_clients() -> Vec<JsonMcpClient> {
    vec![
        JsonMcpClient {
            id: "cursor",
            label: "Cursor",
            path: cursor_path,
            table: "mcpServers",
            style: EntryStyle::Url,
        },
        JsonMcpClient {
            id: "opencode",
            label: "OpenCode",
            path: opencode_path,
            table: "mcp",
            style: EntryStyle::Remote,
        },
        JsonMcpClient {
            id: "copilot",
            label: "GitHub Copilot CLI",
            path: copilot_path,
            table: "mcpServers",
            style: EntryStyle::Http,
        },
        JsonMcpClient {
            id: "windsurf",
            label: "Windsurf",
            path: windsurf_path,
            table: "mcpServers",
            style: EntryStyle::ServerUrl,
        },
        JsonMcpClient {
            id: "antigravity",
            label: "Antigravity",
            path: antigravity_path,
            table: "mcpServers",
            style: EntryStyle::ServerUrl,
        },
        JsonMcpClient {
            id: "cline",
            label: "Cline",
            path: cline_path,
            table: "mcpServers",
            style: EntryStyle::StreamableHttp,
        },
        JsonMcpClient {
            id: "kiro",
            label: "Kiro",
            path: kiro_path,
            table: "mcpServers",
            style: EntryStyle::Url,
        },
        JsonMcpClient {
            id: "warp",
            label: "Warp",
            path: warp_path,
            table: "mcpServers",
            style: EntryStyle::Url,
        },
        JsonMcpClient {
            id: "vscode",
            label: "VS Code",
            path: vscode_path,
            table: "servers",
            style: EntryStyle::Http,
        },
        JsonMcpClient {
            id: "zed",
            label: "Zed",
            path: zed_path,
            table: "context_servers",
            style: EntryStyle::Url,
        },
        JsonMcpClient {
            id: "pi",
            label: "Pi",
            path: pi_path,
            table: "mcpServers",
            style: EntryStyle::Url,
        },
    ]
}

pub trait ProcessRunner: Send + Sync {
    fn run(&self, command: &str, args: &[String]) -> Result<(), String>;
}

#[derive(Debug, Default)]
struct SystemProcessRunner;

impl ProcessRunner for SystemProcessRunner {
    fn run(&self, command: &str, args: &[String]) -> Result<(), String> {
        let output = Command::new(command)
            .args(args)
            .output()
            .map_err(|error| format!("Could not start {command}: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let message = if message.is_empty() {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        } else {
            message
        };
        Err(format!(
            "{command} {} failed ({}): {message}",
            args.first().map(String::as_str).unwrap_or(""),
            output.status
        ))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CliKind {
    Claude,
    Codex,
    Gemini,
    Amp,
}

#[derive(Clone)]
struct CliMcpClient {
    id: &'static str,
    label: &'static str,
    command: &'static str,
    kind: CliKind,
    runner: Arc<dyn ProcessRunner>,
}

fn cli_client(
    id: &'static str,
    label: &'static str,
    command: &'static str,
    kind: CliKind,
) -> CliMcpClient {
    CliMcpClient {
        id,
        label,
        command,
        kind,
        runner: Arc::new(SystemProcessRunner),
    }
}

fn cli_clients() -> Vec<CliMcpClient> {
    vec![
        cli_client("claude-code", "Claude Code", "claude", CliKind::Claude),
        cli_client("codex", "Codex CLI", "codex", CliKind::Codex),
        cli_client("gemini", "Gemini CLI", "gemini", CliKind::Gemini),
        cli_client("amp", "Amp", "amp", CliKind::Amp),
    ]
}

fn claude_config_path(context: &McpContext) -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| context.home.clone())
        .join(".claude.json")
}

fn codex_home(context: &McpContext) -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| context.home.join(".codex"))
}

fn codex_config_path(context: &McpContext) -> PathBuf {
    codex_home(context).join("config.toml")
}

fn gemini_settings_path(context: &McpContext) -> PathBuf {
    context.home.join(".gemini/settings.json")
}

fn amp_settings_path(context: &McpContext) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| context.home.join(".config"))
        .join("amp/settings.json")
}

fn read_text(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn json_table_ids(
    path: &Path,
    table: &str,
    owned_only: bool,
    base_url: &str,
) -> Result<Vec<String>, String> {
    let config = read_json_object(path)?;
    let value = config.get(table);
    if owned_only {
        Ok(owned_entry_names(value, base_url))
    } else {
        Ok(value
            .and_then(Value::as_object)
            .map(|table| table.keys().cloned().collect())
            .unwrap_or_default())
    }
}

fn codex_sections(toml: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for line in toml.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("[mcp_servers.") {
            if let Some(id) = rest.strip_suffix(']') {
                ids.push(id.replace('"', ""));
            }
        }
    }
    ids
}

fn codex_installed_ids(toml: &str, base_url: &str) -> Vec<String> {
    let prefix = format!("{}/mcp/", base_url.trim_end_matches('/'));
    let mut current = None;
    let mut ids = Vec::new();
    for line in toml.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("[mcp_servers.") {
            if let Some(id) = rest.strip_suffix(']') {
                current = Some(id.replace('"', ""));
            }
            continue;
        }
        if trimmed.starts_with('[') {
            current = None;
            continue;
        }
        if let Some(id) = current.as_ref() {
            let url = trimmed
                .strip_prefix("url")
                .and_then(|rest| rest.trim_start().strip_prefix('='))
                .map(str::trim)
                .map(|value| value.trim_matches(|character| character == '"' || character == '\''));
            if url.is_some_and(|url| url.starts_with(&prefix)) {
                ids.push(id.clone());
            }
        }
    }
    ids
}

fn codex_key(context: &McpContext) -> Option<String> {
    let text = read_text(&codex_home(context).join(".env"));
    text.lines()
        .find_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name.trim() == "POLLI_MCP_CODEX_API_KEY")
                .then(|| value.trim().trim_matches('"').to_string())
        })
        .filter(|key| !key.is_empty())
}

fn write_private_text(path: &Path, text: String) -> Result<(), String> {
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

fn upsert_codex_key(context: &McpContext, key: &str) -> Result<PathBuf, String> {
    let path = codex_home(context).join(".env");
    let mut lines = read_text(&path)
        .lines()
        .filter(|line| {
            let assignment = line
                .trim_start()
                .strip_prefix("export ")
                .unwrap_or(line.trim_start());
            !assignment.starts_with("POLLI_MCP_CODEX_API_KEY") || !assignment.contains('=')
        })
        .map(str::to_string)
        .collect::<Vec<_>>();
    lines.push(format!("POLLI_MCP_CODEX_API_KEY={key}"));
    write_private_text(&path, format!("{}\n", lines.join("\n")))?;
    Ok(path)
}

impl CliMcpClient {
    fn config_path(&self, context: &McpContext) -> PathBuf {
        match self.kind {
            CliKind::Claude => claude_config_path(context),
            CliKind::Codex => codex_config_path(context),
            CliKind::Gemini => gemini_settings_path(context),
            CliKind::Amp => amp_settings_path(context),
        }
    }

    fn table(&self) -> &'static str {
        match self.kind {
            CliKind::Amp => "amp.mcpServers",
            _ => "mcpServers",
        }
    }

    fn installed_ids(&self, context: &McpContext) -> Result<Vec<String>, String> {
        if self.kind == CliKind::Codex {
            return Ok(codex_installed_ids(
                &read_text(&self.config_path(context)),
                &context.base_url,
            ));
        }
        json_table_ids(
            &self.config_path(context),
            self.table(),
            true,
            &context.base_url,
        )
    }

    fn configured_ids(&self, context: &McpContext) -> Result<Vec<String>, String> {
        if self.kind == CliKind::Codex {
            return Ok(codex_sections(&read_text(&self.config_path(context))));
        }
        json_table_ids(
            &self.config_path(context),
            self.table(),
            false,
            &context.base_url,
        )
    }

    fn existing_key_impl(&self, context: &McpContext) -> Option<String> {
        if self.kind == CliKind::Codex {
            return codex_key(context);
        }
        let config = read_json_object(&self.config_path(context)).ok()?;
        recover_key_from_table(config.get(self.table()), &context.base_url)
    }

    fn add_args(&self, server: &Value, key: &str) -> Vec<String> {
        let id = string_field(server, "id").unwrap_or("");
        let url = string_field(server, "url").unwrap_or("");
        match self.kind {
            CliKind::Claude | CliKind::Gemini => vec![
                "mcp".to_string(),
                "add".to_string(),
                "--scope".to_string(),
                "user".to_string(),
                "--transport".to_string(),
                "http".to_string(),
                id.to_string(),
                url.to_string(),
                "--header".to_string(),
                format!("Authorization: Bearer {key}"),
            ],
            CliKind::Codex => vec![
                "mcp".to_string(),
                "add".to_string(),
                id.to_string(),
                "--url".to_string(),
                url.to_string(),
                "--bearer-token-env-var".to_string(),
                "POLLI_MCP_CODEX_API_KEY".to_string(),
            ],
            CliKind::Amp => vec![
                "mcp".to_string(),
                "add".to_string(),
                id.to_string(),
                url.to_string(),
                "--header".to_string(),
                format!("Authorization=Bearer {key}"),
            ],
        }
    }

    fn remove_args(&self, id: &str) -> Vec<String> {
        match self.kind {
            CliKind::Claude | CliKind::Gemini => vec![
                "mcp".to_string(),
                "remove".to_string(),
                "--scope".to_string(),
                "user".to_string(),
                id.to_string(),
            ],
            CliKind::Codex | CliKind::Amp => {
                vec!["mcp".to_string(), "remove".to_string(), id.to_string()]
            }
        }
    }

    fn result(
        &self,
        installed: Vec<String>,
        removed: Option<Vec<String>>,
        files: Vec<PathBuf>,
        notes: Vec<String>,
    ) -> Value {
        let mut result = json!({
            "client": self.id,
            "label": self.label,
            "installed": installed,
            "files": files.iter().map(|path| path.to_string_lossy()).collect::<Vec<_>>(),
            "notes": notes,
        });
        if let Some(removed) = removed {
            result["removed"] = json!(removed);
        }
        result
    }
}

impl McpClientAdapter for CliMcpClient {
    fn install(&self, context: &McpContext, servers: &[Value], key: &str) -> Result<Value, String> {
        let owned = self.installed_ids(context)?;
        let configured = self.configured_ids(context)?;
        let mut notes = Vec::new();
        let mut files = Vec::new();
        for server in servers {
            let id = string_field(server, "id").unwrap_or("");
            if configured.iter().any(|configured| configured == id)
                && !owned.iter().any(|owned| owned == id)
            {
                notes.push(format!(
                    "Kept existing non-Pollinations server \"{id}\" - not overwritten."
                ));
                continue;
            }
            if owned.iter().any(|owned| owned == id) {
                self.runner.run(self.command, &self.remove_args(id))?;
            }
            self.runner.run(self.command, &self.add_args(server, key))?;
            if self.kind == CliKind::Codex {
                files.push(upsert_codex_key(context, key)?);
                notes.push(format!(
                    "Codex reads POLLI_MCP_CODEX_API_KEY from {}; export it in your shell if you run Codex elsewhere.",
                    codex_home(context).join(".env").display()
                ));
            }
        }
        let installed = self.installed_ids(context).unwrap_or(owned);
        Ok(self.result(installed, None, files, notes))
    }

    fn remove(&self, context: &McpContext, server_ids: &[String]) -> Result<Value, String> {
        let owned = self.installed_ids(context)?;
        let names = if server_ids.is_empty() {
            owned.clone()
        } else {
            server_ids
                .iter()
                .filter(|id| owned.contains(id))
                .cloned()
                .collect()
        };
        for id in &names {
            self.runner.run(self.command, &self.remove_args(id))?;
        }
        let installed = self.installed_ids(context).unwrap_or_else(|_| owned);
        Ok(self.result(installed, Some(names), Vec::new(), Vec::new()))
    }

    fn status(&self, context: &McpContext) -> Result<Vec<String>, String> {
        self.installed_ids(context)
    }

    fn existing_key(&self, context: &McpContext) -> Option<String> {
        self.existing_key_impl(context)
    }
}

#[derive(Clone)]
enum McpClient {
    Json(JsonMcpClient),
    Cli(CliMcpClient),
    Hermes(HermesMcpClient),
}

impl McpClient {
    fn id(&self) -> &str {
        match self {
            Self::Json(client) => client.id,
            Self::Cli(client) => client.id,
            Self::Hermes(_) => "hermes",
        }
    }

    fn label(&self) -> &str {
        match self {
            Self::Json(client) => client.label,
            Self::Cli(client) => client.label,
            Self::Hermes(_) => "Hermes Agent",
        }
    }

    fn install(&self, context: &McpContext, servers: &[Value], key: &str) -> Result<Value, String> {
        match self {
            Self::Json(client) => client.install(context, servers, key),
            Self::Cli(client) => client.install(context, servers, key),
            Self::Hermes(client) => client.install(context, servers, key),
        }
    }

    fn remove(&self, context: &McpContext, server_ids: &[String]) -> Result<Value, String> {
        match self {
            Self::Json(client) => client.remove(context, server_ids),
            Self::Cli(client) => client.remove(context, server_ids),
            Self::Hermes(client) => client.remove(context, server_ids),
        }
    }

    fn status(&self, context: &McpContext) -> Result<Vec<String>, String> {
        match self {
            Self::Json(client) => client.status(context),
            Self::Cli(client) => client.status(context),
            Self::Hermes(client) => client.status(context),
        }
    }

    fn existing_key(&self, context: &McpContext) -> Option<String> {
        match self {
            Self::Json(client) => client.existing_key(context),
            Self::Cli(client) => client.existing_key(context),
            Self::Hermes(client) => client.existing_key(context),
        }
    }
}

fn find_client(id: &str) -> Option<McpClient> {
    json_clients()
        .into_iter()
        .find(|client| client.id == id)
        .map(McpClient::Json)
        .or_else(|| {
            cli_clients()
                .into_iter()
                .find(|client| client.id == id)
                .map(McpClient::Cli)
        })
        .or_else(|| (id == "hermes").then(|| McpClient::Hermes(HermesMcpClient)))
}

fn all_clients() -> Vec<McpClient> {
    json_clients()
        .into_iter()
        .map(McpClient::Json)
        .chain(cli_clients().into_iter().map(McpClient::Cli))
        .chain(std::iter::once(McpClient::Hermes(HermesMcpClient)))
        .collect()
}

fn known_clients() -> String {
    all_clients()
        .iter()
        .map(|client| client.id())
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn read_json_object(path: &Path) -> Result<Map<String, Value>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error.to_string()),
    };
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| format!("{} does not contain a JSON object: {error}", path.display()))?;
    value
        .as_object()
        .cloned()
        .ok_or_else(|| format!("{} does not contain a JSON object", path.display()))
}

pub(crate) fn write_json_object(path: &Path, value: &Map<String, Value>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    std::fs::write(path, bytes).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn entry_args(entry: &Value) -> Vec<&str> {
    if let Some(args) = entry.get("args").and_then(Value::as_array) {
        return args.iter().filter_map(Value::as_str).collect();
    }
    entry
        .get("command")
        .and_then(|command| command.get("args"))
        .and_then(Value::as_array)
        .map(|args| args.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn is_owned_entry(value: &Value, base_url: &str) -> bool {
    let Some(entry) = value.as_object() else {
        return false;
    };
    let prefix = format!("{}/mcp/", base_url.trim_end_matches('/'));
    ["url", "serverUrl", "httpUrl"]
        .iter()
        .filter_map(|field| entry.get(*field))
        .filter_map(Value::as_str)
        .any(|url| url.starts_with(&prefix))
        || entry_args(value)
            .into_iter()
            .any(|arg| arg.starts_with(&prefix))
}

fn owned_entry_names(table: Option<&Value>, base_url: &str) -> Vec<String> {
    table
        .and_then(Value::as_object)
        .map(|table| {
            table
                .iter()
                .filter(|(_, entry)| is_owned_entry(entry, base_url))
                .map(|(name, _)| name.clone())
                .collect()
        })
        .unwrap_or_default()
}

fn key_from_bearer(value: &str) -> Option<String> {
    let value = value.trim();
    let key = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("Authorization: Bearer "))
        .or_else(|| value.strip_prefix("Authorization=Bearer "))?;
    let key = key.trim();
    if key.is_empty() || key.contains("${") || key.chars().any(char::is_whitespace) {
        None
    } else {
        Some(key.to_string())
    }
}

fn recover_key_from_table(table: Option<&Value>, base_url: &str) -> Option<String> {
    let entries = table?.as_object()?;
    for entry in entries
        .values()
        .filter(|entry| is_owned_entry(entry, base_url))
    {
        if let Some(headers) = entry.get("headers").and_then(Value::as_object) {
            for value in headers.values().filter_map(Value::as_str) {
                if let Some(key) = key_from_bearer(value) {
                    return Some(key);
                }
            }
        }
        for arg in entry_args(entry) {
            if let Some(key) = key_from_bearer(arg) {
                return Some(key);
            }
        }
    }
    None
}

fn make_entry(style: EntryStyle, server: &Value, key: &str) -> Value {
    let url = string_field(server, "url").unwrap_or("");
    let headers = json!({"Authorization": format!("Bearer {key}")});
    match style {
        EntryStyle::Url => json!({"url": url, "headers": headers}),
        EntryStyle::Remote => {
            json!({"type": "remote", "url": url, "headers": headers, "enabled": true})
        }
        EntryStyle::Http => json!({"type": "http", "url": url, "headers": headers}),
        EntryStyle::StreamableHttp => {
            json!({"type": "streamableHttp", "url": url, "headers": headers})
        }
        EntryStyle::ServerUrl => json!({"serverUrl": url, "headers": headers}),
    }
}

impl JsonMcpClient {
    fn path(&self, context: &McpContext) -> PathBuf {
        (self.path)(&context.home)
    }

    fn table<'a>(&self, config: &'a Map<String, Value>) -> Option<&'a Value> {
        config.get(self.table)
    }

    fn result(
        &self,
        context: &McpContext,
        installed: Vec<String>,
        removed: Option<Vec<String>>,
        notes: Vec<String>,
    ) -> Value {
        let path = self.path(context);
        let mut result = json!({
            "client": self.id,
            "label": self.label,
            "installed": installed,
            "files": [path.to_string_lossy()],
            "notes": notes,
        });
        if let Some(removed) = removed {
            result["removed"] = json!(removed);
        }
        result
    }
}

impl McpClientAdapter for JsonMcpClient {
    fn install(&self, context: &McpContext, servers: &[Value], key: &str) -> Result<Value, String> {
        let path = self.path(context);
        let mut config = read_json_object(&path)?;
        let mut table = config
            .get(self.table)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut notes = Vec::new();
        for server in servers {
            let id = string_field(server, "id").unwrap_or("");
            if let Some(existing) = table.get(id) {
                if !is_owned_entry(existing, &context.base_url) {
                    notes.push(format!(
                        "Kept existing non-Pollinations server \"{id}\" - not overwritten."
                    ));
                    continue;
                }
            }
            table.insert(id.to_string(), make_entry(self.style, server, key));
        }
        if table.is_empty() {
            config.remove(self.table);
        } else {
            config.insert(self.table.to_string(), Value::Object(table.clone()));
        }
        write_json_object(&path, &config)?;
        let installed = owned_entry_names(Some(&Value::Object(table)), &context.base_url);
        if self.id == "warp" {
            notes.push("Warp: enable the servers under Settings > Agents > MCP servers if they do not auto-start.".to_string());
        }
        if self.id == "pi" {
            notes.push("Run /reload in Pi, or start a new session.".to_string());
        }
        Ok(self.result(context, installed, None, notes))
    }

    fn remove(&self, context: &McpContext, server_ids: &[String]) -> Result<Value, String> {
        let path = self.path(context);
        let mut config = read_json_object(&path)?;
        let mut table = config
            .get(self.table)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let owned = owned_entry_names(Some(&Value::Object(table.clone())), &context.base_url);
        let names = if server_ids.is_empty() {
            owned
        } else {
            server_ids
                .iter()
                .filter(|name| owned.contains(name))
                .cloned()
                .collect()
        };
        for name in &names {
            table.remove(name);
        }
        if table.is_empty() {
            config.remove(self.table);
        } else {
            config.insert(self.table.to_string(), Value::Object(table.clone()));
        }
        write_json_object(&path, &config)?;
        let installed = owned_entry_names(Some(&Value::Object(table)), &context.base_url);
        Ok(self.result(context, installed, Some(names), Vec::new()))
    }

    fn status(&self, context: &McpContext) -> Result<Vec<String>, String> {
        let config = read_json_object(&self.path(context))?;
        Ok(owned_entry_names(self.table(&config), &context.base_url))
    }

    fn existing_key(&self, context: &McpContext) -> Option<String> {
        let config = read_json_object(&self.path(context)).ok()?;
        recover_key_from_table(self.table(&config), &context.base_url)
    }
}

fn hermes_home(context: &McpContext) -> PathBuf {
    if let Some(configured) = std::env::var_os("HERMES_HOME").filter(|value| !value.is_empty()) {
        return PathBuf::from(configured);
    }
    if cfg!(windows) {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| context.home.join("AppData/Local"));
        base.join("hermes")
    } else {
        context.home.join(".hermes")
    }
}

pub(crate) fn hermes_config_path(context: &McpContext) -> PathBuf {
    hermes_home(context).join("config.yaml")
}

fn read_yaml_object(path: &Path) -> Result<Map<String, Value>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error.to_string()),
    };
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let yaml: serde_yaml::Value = serde_yaml::from_str(&text)
        .map_err(|_| format!("Cannot parse {}; leaving it unchanged.", path.display()))?;
    let value = serde_json::to_value(yaml)
        .map_err(|_| format!("{} does not contain a YAML mapping", path.display()))?;
    value
        .as_object()
        .cloned()
        .ok_or_else(|| format!("{} does not contain a YAML mapping", path.display()))
}

fn yaml_indent(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

fn yaml_key(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('-') {
        return None;
    }
    let colon = trimmed.find(':')?;
    let key = trimmed[..colon].trim();
    if key.is_empty() {
        return None;
    }
    Some(
        key.trim_matches(|character| character == '"' || character == '\'')
            .to_string(),
    )
}

fn yaml_table_bounds(lines: &[String]) -> Option<(usize, usize, usize)> {
    let start = lines.iter().position(|line| {
        yaml_indent(line) == 0 && yaml_key(line).as_deref() == Some("mcp_servers")
    })?;
    let end = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find_map(|(index, line)| {
            let trimmed = line.trim();
            (!trimmed.is_empty() && !trimmed.starts_with('#') && yaml_indent(line) == 0)
                .then_some(index)
        })
        .unwrap_or(lines.len());
    let child_indent = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .take_while(|(index, _)| *index < end)
        .find_map(|(_, line)| {
            let trimmed = line.trim();
            (!trimmed.is_empty() && !trimmed.starts_with('#') && yaml_indent(line) > 0)
                .then(|| yaml_indent(line))
        })
        .unwrap_or(2);
    Some((start, end, child_indent))
}

fn yaml_entry_bounds(
    lines: &[String],
    table_start: usize,
    table_end: usize,
    child_indent: usize,
    id: &str,
) -> Option<(usize, usize)> {
    let start = (table_start + 1..table_end).find(|index| {
        yaml_indent(&lines[*index]) == child_indent
            && yaml_key(&lines[*index]).as_deref() == Some(id)
    })?;
    let end = (start + 1..table_end)
        .find(|index| {
            let trimmed = lines[*index].trim();
            !trimmed.is_empty()
                && !trimmed.starts_with('#')
                && yaml_indent(&lines[*index]) <= child_indent
        })
        .unwrap_or(table_end);
    Some((start, end))
}

fn yaml_scalar(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

fn yaml_entry_block(id: &str, server: &Value, key: &str, indent: usize) -> Vec<String> {
    let padding = " ".repeat(indent);
    let url = string_field(server, "url").unwrap_or("");
    vec![
        format!("{padding}{}:", yaml_scalar(id)),
        format!("{padding}  url: {}", yaml_scalar(url)),
        format!("{padding}  headers:"),
        format!(
            "{padding}    Authorization: {}",
            yaml_scalar(&format!("Bearer {key}"))
        ),
    ]
}

fn patch_yaml_entry(lines: &mut Vec<String>, id: &str, replacement: Option<Vec<String>>) -> bool {
    let Some((table_start, table_end, child_indent)) = yaml_table_bounds(lines) else {
        return false;
    };
    let Some((start, end)) = yaml_entry_bounds(lines, table_start, table_end, child_indent, id)
    else {
        if replacement.is_none() {
            return false;
        }
        let block = replacement.unwrap();
        lines.splice(table_end..table_end, block);
        return true;
    };
    let old = lines[start..end].to_vec();
    let comments = old
        .iter()
        .filter(|line| line.trim_start().starts_with('#'))
        .cloned()
        .collect::<Vec<_>>();
    let mut replacement = replacement.unwrap_or_default();
    replacement.extend(comments);
    lines.splice(start..end, replacement);
    true
}

fn update_hermes_yaml(
    text: &str,
    base_url: &str,
    servers: Option<&[Value]>,
    remove: Option<&[String]>,
    key: &str,
) -> Result<(String, Vec<String>, Vec<String>, Vec<String>), String> {
    let yaml: serde_yaml::Value = if text.trim().is_empty() {
        serde_yaml::Value::Mapping(Default::default())
    } else {
        serde_yaml::from_str(text)
            .map_err(|_| "Cannot parse Hermes config; leaving it unchanged.".to_string())?
    };
    let value = serde_json::to_value(yaml)
        .map_err(|_| "Expected a YAML mapping for Hermes config".to_string())?;
    let config = value
        .as_object()
        .ok_or_else(|| "Expected a YAML mapping for Hermes config".to_string())?;
    if let Some(table) = config.get("mcp_servers") {
        if !table.is_object() && !table.is_null() {
            return Err("Expected mcp_servers to be a YAML mapping".to_string());
        }
    }
    let table = config
        .get("mcp_servers")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let owned = owned_entry_names(Some(&table), base_url);
    let mut notes = Vec::new();
    let mut removed = Vec::new();
    let mut operations = Vec::<(String, Option<Vec<String>>)>::new();
    if let Some(servers) = servers {
        for server in servers {
            let id = string_field(server, "id").unwrap_or("").to_string();
            if id.is_empty() {
                continue;
            }
            if let Some(existing) = table.get(&id) {
                if !existing.is_null() && !is_owned_entry(existing, base_url) {
                    notes.push(format!(
                        "Kept existing non-Pollinations server \"{id}\" - not overwritten."
                    ));
                    continue;
                }
            }
            operations.push((id, Some(Vec::new())));
        }
    } else if let Some(requested) = remove {
        removed = if requested.is_empty() {
            owned.clone()
        } else {
            requested
                .iter()
                .filter(|id| owned.contains(id))
                .cloned()
                .collect()
        };
        operations.extend(removed.iter().cloned().map(|id| (id, None)));
    }
    let mut lines = if text.is_empty() {
        Vec::new()
    } else {
        text.lines().map(str::to_string).collect()
    };
    if operations
        .iter()
        .any(|(_, replacement)| replacement.is_some())
    {
        if let Some((start, _, _)) = yaml_table_bounds(&lines) {
            let rest = lines[start]
                .split_once(':')
                .map(|(_, rest)| rest.trim())
                .unwrap_or("");
            if !rest.is_empty() && !rest.starts_with('#') {
                if matches!(rest, "{}" | "null" | "~") {
                    lines[start] = "mcp_servers:".to_string();
                } else {
                    return Err("Inline non-empty mcp_servers mappings are not supported; leaving the file unchanged.".to_string());
                }
            }
        }
    }
    for (id, replacement) in operations {
        if replacement.is_some() && yaml_table_bounds(&lines).is_none() {
            lines.push("mcp_servers:".to_string());
        }
        let child_indent = yaml_table_bounds(&lines)
            .map(|(_, _, indent)| indent)
            .unwrap_or(2);
        let block = replacement.map(|_| {
            let server = servers
                .and_then(|servers| {
                    servers
                        .iter()
                        .find(|server| string_field(server, "id").unwrap_or("") == id.as_str())
                })
                .cloned()
                .unwrap_or_else(|| json!({}));
            yaml_entry_block(&id, &server, key, child_indent)
        });
        patch_yaml_entry(&mut lines, &id, block);
    }
    let trailing_newline = text.is_empty() || text.ends_with('\n');
    let mut updated = lines.join("\n");
    if trailing_newline && !updated.is_empty() {
        updated.push('\n');
    }
    let installed = read_yaml_object_from_text(&updated)
        .ok()
        .and_then(|config| config.get("mcp_servers").cloned())
        .map(|table| owned_entry_names(Some(&table), base_url))
        .unwrap_or_default();
    Ok((updated, installed, removed, notes))
}

fn read_yaml_object_from_text(text: &str) -> Result<Map<String, Value>, String> {
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let yaml: serde_yaml::Value = serde_yaml::from_str(text).map_err(|error| error.to_string())?;
    let value = serde_json::to_value(yaml).map_err(|error| error.to_string())?;
    value
        .as_object()
        .cloned()
        .ok_or_else(|| "Expected a YAML mapping".to_string())
}

#[derive(Debug, Clone, Copy)]
struct HermesMcpClient;

impl HermesMcpClient {
    fn path(&self, context: &McpContext) -> PathBuf {
        hermes_config_path(context)
    }

    fn result(
        &self,
        context: &McpContext,
        installed: Vec<String>,
        removed: Option<Vec<String>>,
        notes: Vec<String>,
    ) -> Value {
        let mut result = json!({
            "client": "hermes",
            "label": "Hermes Agent",
            "installed": installed,
            "files": [self.path(context).to_string_lossy()],
            "notes": notes,
        });
        if let Some(removed) = removed {
            result["removed"] = json!(removed);
        }
        result
    }
}

impl McpClientAdapter for HermesMcpClient {
    fn install(&self, context: &McpContext, servers: &[Value], key: &str) -> Result<Value, String> {
        let path = self.path(context);
        let text = read_text(&path);
        let (updated, installed, _, notes) =
            update_hermes_yaml(&text, &context.base_url, Some(servers), None, key)?;
        if updated != text || !path.exists() {
            write_private_text(&path, updated)?;
        }
        Ok(self.result(context, installed, None, notes))
    }

    fn remove(&self, context: &McpContext, server_ids: &[String]) -> Result<Value, String> {
        let path = self.path(context);
        let text = read_text(&path);
        let (updated, installed, removed, _) =
            update_hermes_yaml(&text, &context.base_url, None, Some(server_ids), "")?;
        if updated != text {
            write_private_text(&path, updated)?;
        }
        Ok(self.result(context, installed, Some(removed), Vec::new()))
    }

    fn status(&self, context: &McpContext) -> Result<Vec<String>, String> {
        let config = read_yaml_object(&self.path(context))?;
        Ok(owned_entry_names(
            config.get("mcp_servers"),
            &context.base_url,
        ))
    }

    fn existing_key(&self, context: &McpContext) -> Option<String> {
        let config = read_yaml_object(&self.path(context)).ok()?;
        recover_key_from_table(config.get("mcp_servers"), &context.base_url)
    }
}

fn resolve_servers(catalog: &[Value], requested: &[String], all: bool) -> CliResult<Vec<Value>> {
    if all {
        return Ok(catalog.to_vec());
    }
    if requested.is_empty() {
        return Err(CliError::new(
            "Pick servers from the catalog (polli mcp list) or pass --all: polli mcp install <client> --all",
        ));
    }
    requested
        .iter()
        .map(|id| {
            catalog
                .iter()
                .find(|server| {
                    string_field(server, "id") == Some(id.as_str())
                        || string_field(server, "name") == Some(id.as_str())
                })
                .cloned()
                .ok_or_else(|| {
                    let known = catalog
                        .iter()
                        .filter_map(|server| string_field(server, "id"))
                        .collect::<Vec<_>>()
                        .join(", ");
                    CliError::new(format!(
                        "Unknown MCP server \"{id}\". Available servers: {known}"
                    ))
                })
        })
        .collect()
}

async fn install(
    args: McpInstallArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let client = find_client(&args.client).ok_or_else(|| {
        CliError::new(format!(
            "Unknown client \"{}\". Supported clients: {}",
            args.client,
            known_clients()
        ))
    })?;
    let catalog = fetch_catalog(config, key_override).await?;
    let servers = resolve_servers(&catalog, &args.servers, args.all)?;
    let context = McpContext::from_config(config);
    let key = if let Some(key) = key_override.filter(|key| !key.is_empty()) {
        key.to_string()
    } else if let Some(key) = client.existing_key(&context) {
        key
    } else {
        require_key(config, None)?
    };
    let _no_browser = args.no_browser;
    let result = client.install(&context, &servers, &key).map_err(|error| {
        CliError::new(format!(
            "Failed to install MCP servers into {}: {error}",
            client.label()
        ))
    })?;
    if mode == OutputMode::Json {
        crate::emit_json(&result)
    } else {
        eprintln!(
            "{}: configured {}.",
            client.label(),
            servers
                .iter()
                .filter_map(|server| string_field(server, "id"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        if let Some(notes) = result.get("notes").and_then(Value::as_array) {
            for note in notes.iter().filter_map(Value::as_str) {
                eprintln!("{note}");
            }
        }
        Ok(())
    }
}

fn remove(args: McpRemoveArgs, config: &Config, mode: OutputMode) -> CliResult<()> {
    let client = find_client(&args.client).ok_or_else(|| {
        CliError::new(format!(
            "Unknown client \"{}\". Supported clients: {}",
            args.client,
            known_clients()
        ))
    })?;
    let context = McpContext::from_config(config);
    let result = client.remove(&context, &args.servers).map_err(|error| {
        CliError::new(format!(
            "Failed to remove MCP servers from {}: {error}",
            client.label()
        ))
    })?;
    if mode == OutputMode::Json {
        crate::emit_json(&result)
    } else {
        let removed = result
            .get("removed")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        if removed.is_empty() {
            eprintln!(
                "{}: no Pollinations-owned MCP entries found; nothing changed.",
                client.label()
            );
        } else {
            eprintln!(
                "{}: removed {removed}. Other MCP entries were left untouched.",
                client.label()
            );
        }
        Ok(())
    }
}

fn status(client: Option<String>, config: &Config, mode: OutputMode) -> CliResult<()> {
    let context = McpContext::from_config(config);
    let clients = if let Some(id) = client {
        vec![find_client(&id).ok_or_else(|| {
            CliError::new(format!(
                "Unknown client \"{id}\". Supported clients: {}",
                known_clients()
            ))
        })?]
    } else {
        all_clients()
    };
    let mut rows = Vec::new();
    for client in clients {
        let installed = client.status(&context).map_err(|error| {
            CliError::new(format!("Failed to inspect MCP client status: {error}"))
        })?;
        rows.push(json!({
            "client": client.id(),
            "label": client.label(),
            "installed": installed.join(", "),
        }));
    }
    if mode == OutputMode::Json {
        return crate::emit_json(&rows);
    }
    let table_rows = rows
        .iter()
        .map(|row| {
            vec![
                string_field(row, "client").unwrap_or("").to_string(),
                string_field(row, "label").unwrap_or("").to_string(),
                string_field(row, "installed").unwrap_or("").to_string(),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["client", "label", "installed"], &table_rows);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_and_key_recovery_ignore_foreign_entries() {
        let table = json!({
            "foreign": {"url": "https://example.com/mcp"},
            "owned": {"url": "https://gen.pollinations.ai/mcp/pollinations", "headers": {"Authorization": "Bearer sk_secret"}}
        });
        assert_eq!(
            owned_entry_names(Some(&table), "https://gen.pollinations.ai"),
            vec!["owned"]
        );
        assert_eq!(
            recover_key_from_table(Some(&table), "https://gen.pollinations.ai").as_deref(),
            Some("sk_secret")
        );
    }

    #[test]
    fn json_adapter_preserves_foreign_servers() {
        let home = tempfile::tempdir().unwrap();
        let client = find_client("cursor").unwrap();
        let context = McpContext {
            home: home.path().to_path_buf(),
            base_url: "https://gen.pollinations.ai".to_string(),
        };
        let path = cursor_path(home.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            json!({"mcpServers": {"foreign": {"url": "https://example.com"}}}).to_string(),
        )
        .unwrap();
        let server = json!({"id": "foreign", "url": "https://gen.pollinations.ai/mcp/foreign"});
        let result = client.install(&context, &[server], "sk_test").unwrap();
        assert!(result["notes"][0]
            .as_str()
            .unwrap()
            .contains("not overwritten"));
        let config = read_json_object(&path).unwrap();
        assert_eq!(
            config["mcpServers"]["foreign"]["url"],
            "https://example.com"
        );
    }

    #[test]
    fn hermes_yaml_preserves_foreign_entries_and_comments() {
        let original = "# keep this comment\nmcp_servers:\n  foreign:\n    url: https://example.com/mcp # foreign comment\nother: true\n";
        let server = json!({"id": "owned", "url": "https://gen.pollinations.ai/mcp/owned"});
        let (updated, installed, _, notes) = update_hermes_yaml(
            original,
            "https://gen.pollinations.ai",
            Some(&[server]),
            None,
            "sk_test",
        )
        .unwrap();
        assert_eq!(installed, vec!["owned"]);
        assert!(notes.is_empty());
        assert!(updated.contains("# keep this comment"));
        assert!(updated.contains("# foreign comment"));
        assert!(updated.contains("other: true"));
        let config = read_yaml_object_from_text(&updated).unwrap();
        assert_eq!(
            config["mcp_servers"]["foreign"]["url"],
            "https://example.com/mcp"
        );
        assert_eq!(
            config["mcp_servers"]["owned"]["headers"]["Authorization"],
            "Bearer sk_test"
        );
        let (after_remove, installed, removed, _) = update_hermes_yaml(
            &updated,
            "https://gen.pollinations.ai",
            None,
            Some(&["owned".to_string()]),
            "",
        )
        .unwrap();
        assert!(installed.is_empty());
        assert_eq!(removed, vec!["owned"]);
        let remaining = read_yaml_object_from_text(&after_remove).unwrap();
        assert!(remaining["mcp_servers"].get("owned").is_none());
        assert!(remaining["mcp_servers"].get("foreign").is_some());

        let (inline, installed, _, _) = update_hermes_yaml(
            "mcp_servers: {}\n",
            "https://gen.pollinations.ai",
            Some(&[json!({"id": "owned", "url": "https://gen.pollinations.ai/mcp/owned"})]),
            None,
            "sk_test",
        )
        .unwrap();
        assert_eq!(installed, vec!["owned"]);
        assert!(read_yaml_object_from_text(&inline).is_ok());
    }

    #[test]
    fn malformed_hermes_yaml_is_not_modified() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("config.yaml");
        let original = "mcp_servers: [not valid\n";
        std::fs::write(&path, original).unwrap();
        assert!(read_yaml_object(&path).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
        assert!(update_hermes_yaml(
            original,
            "https://gen.pollinations.ai",
            Some(&[]),
            None,
            "x"
        )
        .is_err());
    }

    #[test]
    fn codex_parser_and_process_runner_are_injectable() {
        let toml = r#"[mcp_servers.foreign]
url = "https://example.com/mcp/foreign"
[mcp_servers.owned]
url = "https://gen.pollinations.ai/mcp/owned"
[other]
url = "https://gen.pollinations.ai/mcp/not-an-mcp-section"
"#;
        assert_eq!(
            codex_installed_ids(toml, "https://gen.pollinations.ai"),
            vec!["owned"]
        );

        #[derive(Default)]
        struct RecordingRunner {
            calls: std::sync::Mutex<Vec<(String, Vec<String>)>>,
        }
        impl ProcessRunner for RecordingRunner {
            fn run(&self, command: &str, args: &[String]) -> Result<(), String> {
                self.calls
                    .lock()
                    .unwrap()
                    .push((command.to_string(), args.to_vec()));
                Ok(())
            }
        }

        let home = tempfile::tempdir().unwrap();
        let context = McpContext {
            home: home.path().to_path_buf(),
            base_url: "https://gen.pollinations.ai".to_string(),
        };
        let runner = Arc::new(RecordingRunner::default());
        let runner_trait: Arc<dyn ProcessRunner> = runner.clone();
        let client = CliMcpClient {
            id: "codex",
            label: "Codex CLI",
            command: "codex",
            kind: CliKind::Codex,
            runner: runner_trait,
        };
        let server = json!({"id": "owned", "url": "https://gen.pollinations.ai/mcp/owned"});
        client.install(&context, &[server], "sk_test").unwrap();
        let calls = runner.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "codex");
        assert!(calls[0].1.contains(&"POLLI_MCP_CODEX_API_KEY".to_string()));
        drop(calls);
        let env = read_text(&codex_home(&context).join(".env"));
        assert!(env.contains("POLLI_MCP_CODEX_API_KEY=sk_test"));
    }
}
