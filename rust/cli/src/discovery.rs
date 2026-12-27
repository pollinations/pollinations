use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use clap::{Args, Subcommand};
use reqwest::Method;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::{
    account::{empty_request, encode_segment, json_request, raw_request, send_raw},
    browser::BrowserOpener,
    config::Config,
    endpoint,
    output::{print_table, OutputMode},
    require_key, string_array, string_field, CliError, CliResult,
};

fn display(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string())
}

#[derive(Args)]
pub struct AgentsArgs {
    #[command(subcommand)]
    command: AgentsCommand,
}

#[derive(Subcommand)]
enum AgentsCommand {
    /// List agents owned by your account
    List,
    /// Get an agent owned by your account
    Get { id: String },
    /// Create a managed agent
    Create(AgentsCreateArgs),
    /// Update an agent
    Update(AgentsUpdateArgs),
    /// Deploy the latest revision of a code agent
    Sync { id: String },
    /// Delete an agent and its model registration
    Delete { id: String },
}

#[derive(Args)]
struct AgentsCreateArgs {
    #[arg(long)]
    config: PathBuf,
    #[arg(long)]
    name: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    description: Option<String>,
    #[arg(long)]
    visibility: Option<String>,
}

#[derive(Args)]
struct AgentsUpdateArgs {
    id: String,
    #[arg(long)]
    config: Option<PathBuf>,
    #[arg(long)]
    name: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    description: Option<String>,
    #[arg(long)]
    visibility: Option<String>,
}

pub(crate) async fn agents(
    args: AgentsArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    match args.command {
        AgentsCommand::List => {
            let value = json_request(config, &key, Method::GET, "/account/agents", None)
                .await
                .map_err(|error| {
                    CliError::new(format!("Failed to list agents: {}", error.message))
                })?;
            let agents = value
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            print_agents(&agents, mode)?;
            Ok(())
        }
        AgentsCommand::Get { id } => {
            let agent = json_request(
                config,
                &key,
                Method::GET,
                &format!("/account/agents/{}", encode_segment(&id)),
                None,
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to get agent: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&agent)
            } else {
                print_agents(&[agent], mode)
            }
        }
        AgentsCommand::Create(args) => {
            let body = agent_body(
                Some(&args.config),
                args.name,
                args.title,
                args.description,
                args.visibility,
            )?;
            let agent = json_request(
                config,
                &key,
                Method::POST,
                "/account/agents",
                Some(Value::Object(body)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to create agent: {}", error.message)))?;
            if mode == OutputMode::Human {
                eprintln!(
                    "Agent created: {}",
                    string_field(&agent, "id").unwrap_or("-")
                );
            }
            if mode == OutputMode::Json {
                crate::emit_json(&agent)
            } else {
                print_agents(&[agent], mode)
            }
        }
        AgentsCommand::Update(args) => {
            let body = agent_body(
                args.config.as_deref(),
                args.name,
                args.title,
                args.description,
                args.visibility,
            )?;
            let agent = json_request(
                config,
                &key,
                Method::PATCH,
                &format!("/account/agents/{}", encode_segment(&args.id)),
                Some(Value::Object(body)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to update agent: {}", error.message)))?;
            if mode == OutputMode::Human {
                eprintln!(
                    "Agent updated: {}",
                    string_field(&agent, "id").unwrap_or("-")
                );
            }
            if mode == OutputMode::Json {
                crate::emit_json(&agent)
            } else {
                print_agents(&[agent], mode)
            }
        }
        AgentsCommand::Sync { id } => {
            let result = json_request(
                config,
                &key,
                Method::POST,
                &format!("/account/agents/{}/sync", encode_segment(&id)),
                None,
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to sync agent: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&result)
            } else {
                let updated = result.get("updated").and_then(Value::as_bool) == Some(true);
                let sha = string_field(&result, "deployedCommitSha").unwrap_or("-");
                if updated {
                    eprintln!("Agent deployed at {sha}");
                } else {
                    eprintln!("Agent already uses {sha}");
                }
                Ok(())
            }
        }
        AgentsCommand::Delete { id } => {
            empty_request(
                config,
                &key,
                Method::DELETE,
                &format!("/account/agents/{}", encode_segment(&id)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to delete agent: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"id": id}))
            } else {
                eprintln!("Agent deleted: {id}");
                Ok(())
            }
        }
    }
}

fn agent_body(
    config: Option<&Path>,
    name: Option<String>,
    title: Option<String>,
    description: Option<String>,
    visibility: Option<String>,
) -> CliResult<Map<String, Value>> {
    if let Some(visibility) = visibility.as_deref() {
        if !matches!(visibility, "private" | "unlisted" | "public") {
            return Err(CliError::new(
                "--visibility must be 'private', 'unlisted', or 'public'",
            ));
        }
    }
    let mut body = if let Some(path) = config {
        let text = std::fs::read_to_string(path)
            .map_err(|error| CliError::new(format!("Failed to read agent config: {error}")))?;
        let value: Value = serde_json::from_str(text.trim_start_matches('\u{FEFF}'))
            .map_err(|error| CliError::new(format!("Failed to read agent config: {error}")))?;
        value.as_object().cloned().ok_or_else(|| {
            CliError::new("Failed to read agent config: config must be a JSON object")
        })?
    } else {
        Map::new()
    };
    if let Some(name) = name {
        body.insert("name".to_string(), json!(name));
    }
    if let Some(title) = title {
        body.insert("title".to_string(), json!(title));
    }
    if let Some(description) = description {
        body.insert("description".to_string(), json!(description));
    }
    if let Some(visibility) = visibility {
        body.insert("visibility".to_string(), json!(visibility));
    }
    Ok(body)
}

fn print_agents(agents: &[Value], mode: OutputMode) -> CliResult<()> {
    if mode == OutputMode::Json {
        return crate::emit_json(agents);
    }
    if agents.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    let rows = agents
        .iter()
        .map(|agent| {
            let agent_type = string_field(agent, "type").unwrap_or("-");
            let base_model = if agent_type == "prompt_agent" {
                string_field(agent, "baseModel").unwrap_or("-")
            } else {
                "-"
            };
            let tools = if agent_type == "prompt_agent" {
                if string_array(agent.get("mcpServers"))
                    .iter()
                    .any(|server| server == "pollinations")
                {
                    "yes"
                } else {
                    "no"
                }
            } else {
                "built in"
            };
            vec![
                string_field(agent, "id").unwrap_or("-").to_string(),
                string_field(agent, "name").unwrap_or("-").to_string(),
                string_field(agent, "model").unwrap_or("-").to_string(),
                agent_type.to_string(),
                base_model.to_string(),
                string_field(agent, "visibility").unwrap_or("-").to_string(),
                tools.to_string(),
            ]
        })
        .collect::<Vec<_>>();
    print_table(
        &[
            "id",
            "name",
            "model",
            "type",
            "base_model",
            "visibility",
            "pollinations_tools",
        ],
        &rows,
    );
    Ok(())
}

#[derive(Args)]
pub struct UploadArgs {
    /// Path to the local file to upload
    file: PathBuf,
}

pub(crate) async fn upload(
    args: UploadArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    let bytes = std::fs::read(&args.file).map_err(|error| {
        CliError::new(format!("Could not read {}: {error}", args.file.display()))
    })?;
    let name = args
        .file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let mime = mime_type(&args.file);
    let url = endpoint(&config.media_url, "/upload");
    let client = reqwest::Client::new();
    let request = if mime == "application/json" {
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(name)
            .mime_str(mime)
            .map_err(|error| CliError::new(error.to_string()))?;
        client
            .post(url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
            .multipart(reqwest::multipart::Form::new().part("file", part))
    } else {
        let mut request = client
            .post(url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"))
            .header(reqwest::header::CONTENT_TYPE, mime)
            .header(
                reqwest::header::CONTENT_DISPOSITION,
                format!("attachment; filename*=UTF-8''{}", encode_ext(&name)),
            )
            .body(bytes);
        if name
            .chars()
            .all(|character| matches!(character as u32, 0x20..=0x7e | 0xa0..=0xff))
        {
            request = request.header("X-File-Name", name);
        }
        request
    };
    let response = send_raw(request)
        .await
        .map_err(|error| CliError::new(format!("Upload failed: {}", error.message)))?;
    let value: Value = serde_json::from_slice(&response.body)
        .map_err(|error| CliError::new(format!("Invalid upload response: {error}")))?;
    if mode == OutputMode::Json {
        crate::emit_json(&value)
    } else {
        println!("{}", string_field(&value, "url").unwrap_or(""));
        eprintln!("id: {}", string_field(&value, "id").unwrap_or("-"));
        eprintln!(
            "contentType: {}",
            string_field(&value, "contentType").unwrap_or("-")
        );
        eprintln!(
            "size: {}",
            value
                .get("size")
                .map(display)
                .unwrap_or_else(|| "-".to_string())
        );
        Ok(())
    }
}

pub(crate) fn mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "txt" => "text/plain",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" => "text/javascript",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn encode_ext(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

#[derive(Args)]
pub struct DocsArgs {
    /// Filter docs to a specific endpoint
    endpoint: Option<String>,
    /// Open documentation in a browser
    #[arg(long)]
    open: bool,
}

pub(crate) async fn docs(
    args: DocsArgs,
    config: &Config,
    mode: OutputMode,
    browser: &dyn BrowserOpener,
) -> CliResult<()> {
    if args.open {
        let docs_url = format!("{}/docs", config.base_url.trim_end_matches('/'));
        let url = if let Some(endpoint) = args.endpoint.as_deref() {
            endpoint_docs_url(config, endpoint, &docs_url)
                .await
                .unwrap_or_else(|| docs_url.clone())
        } else {
            docs_url
        };
        if mode == OutputMode::Human {
            eprintln!("Opening {url}");
        }
        return browser
            .open(&url)
            .map_err(|error| CliError::new(format!("Could not open browser: {error}")));
    }
    let response = raw_request(config, None, Method::GET, "/docs/llm.txt", None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch docs: {}", error.message)))?;
    let document = String::from_utf8_lossy(&response.body).into_owned();
    let content = if let Some(endpoint) = args.endpoint.as_deref() {
        filter_docs(&document, endpoint)
            .ok_or_else(|| CliError::new(format!("No docs found matching \"{endpoint}\"")))?
    } else {
        document
    };
    if mode == OutputMode::Json {
        crate::emit_json(&json!({"endpoint": args.endpoint, "content": content}))
    } else {
        println!("{content}");
        Ok(())
    }
}

async fn endpoint_docs_url(config: &Config, endpoint: &str, docs_url: &str) -> Option<String> {
    let response = raw_request(
        config,
        None,
        Method::GET,
        "/docs/open-api/generate-schema",
        None,
    )
    .await
    .ok()?;
    let schema: Value = serde_json::from_slice(&response.body).ok()?;
    endpoint_docs_url_from_schema(&schema, endpoint, docs_url)
}

fn endpoint_docs_url_from_schema(schema: &Value, endpoint: &str, docs_url: &str) -> Option<String> {
    let paths = schema.get("paths")?.as_object()?;
    let wanted = format!("/{}", endpoint.trim_start_matches('/'));
    let parameter_prefix = format!("{wanted}/{{");
    let child_prefix = format!("{wanted}/");
    let mut candidates = vec![wanted];
    candidates.extend(
        paths
            .keys()
            .filter(|key| key.starts_with(&parameter_prefix))
            .cloned(),
    );
    candidates.extend(
        paths
            .keys()
            .filter(|key| key.starts_with(&child_prefix))
            .cloned(),
    );
    let path = candidates.into_iter().find(|key| paths.contains_key(key))?;
    let (method, tag) = paths
        .get(&path)?
        .as_object()?
        .iter()
        .find_map(|(method, operation)| {
            let tag = operation.get("tags")?.as_array()?.first()?.as_str()?;
            if method.is_empty() || tag.is_empty() {
                return None;
            }
            Some((method.clone(), tag.to_string()))
        })?;
    let slug = docs_slug(&tag);
    Some(format!(
        "{docs_url}#tag/{slug}/{}{}",
        method.to_uppercase(),
        encode_uri(&path)
    ))
}

fn docs_slug(tag: &str) -> String {
    let mut slug = String::new();
    let mut separator = false;
    for character in tag.to_lowercase().chars() {
        if character.is_ascii_alphanumeric() {
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            slug.push(character);
            separator = false;
        } else {
            separator = true;
        }
    }
    slug
}

fn encode_uri(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                *byte,
                b'-' | b'_'
                    | b'.'
                    | b'!'
                    | b'~'
                    | b'*'
                    | b'\''
                    | b'('
                    | b')'
                    | b';'
                    | b'/'
                    | b'?'
                    | b':'
                    | b'@'
                    | b'&'
                    | b'='
                    | b'+'
                    | b'$'
                    | b','
                    | b'#'
            )
        {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn filter_docs(document: &str, endpoint: &str) -> Option<String> {
    let needle = endpoint.trim_start_matches('/').to_lowercase();
    let mut sections = vec![String::new()];
    let mut in_fence = false;
    for line in document.split_inclusive('\n') {
        if line.starts_with("```") {
            in_fence = !in_fence;
        }
        if !in_fence && heading_level(line).is_some() {
            sections.push(String::new());
        }
        sections.last_mut()?.push_str(line);
    }
    let mut matches: Vec<String> = Vec::new();
    let mut selected_level = 0;
    for section in &sections {
        let first = section.lines().next().unwrap_or("");
        let Some(level) = heading_level(first) else {
            continue;
        };
        if selected_level > 0 && level > selected_level {
            if let Some(last) = matches.last_mut() {
                last.push_str(section);
            }
        } else if first.to_lowercase().contains(&needle) {
            selected_level = level;
            matches.push(section.clone());
        } else {
            selected_level = 0;
        }
    }
    if matches.is_empty() {
        matches = sections
            .into_iter()
            .filter(|section| section.to_lowercase().contains(&needle))
            .collect();
    }
    if matches.is_empty() {
        None
    } else {
        Some(matches.join("\n"))
    }
}

fn heading_level(line: &str) -> Option<usize> {
    let hashes = line
        .chars()
        .take_while(|character| *character == '#')
        .count();
    if (1..=6).contains(&hashes) && line.chars().nth(hashes) == Some(' ') {
        Some(hashes)
    } else {
        None
    }
}

#[derive(Args)]
pub struct SitesArgs {
    #[command(subcommand)]
    command: SitesCommand,
}

#[derive(Args)]
struct SitesDeployArgs {
    /// Folder to publish, e.g. your build output
    #[arg(default_value = ".")]
    dir: PathBuf,
    /// Site name: 3-32 lowercase letters, digits and hyphens
    #[arg(long)]
    name: String,
    /// Check every published file against the local build
    #[arg(long)]
    verify: bool,
}

#[derive(Subcommand)]
enum SitesCommand {
    /// Publish a folder of static files
    Deploy(SitesDeployArgs),
    /// List your sites
    List,
    /// Take a site offline and free its name
    Delete { name: String },
}

pub(crate) async fn sites(
    args: SitesArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let key = require_key(config, key_override)?;
    match args.command {
        SitesCommand::Deploy(args) => deploy_site(args, config, &key, mode).await,
        SitesCommand::List => {
            let value = json_request(config, &key, Method::GET, "/account/sites", None)
                .await
                .map_err(|error| {
                    CliError::new(format!("Failed to list sites: {}", error.message))
                })?;
            let sites = value
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if mode == OutputMode::Json {
                return crate::emit_json(&sites);
            }
            if sites.is_empty() {
                eprintln!("No results.");
                return Ok(());
            }
            let rows = sites
                .iter()
                .map(|site| {
                    let url = if site.get("blocked").and_then(Value::as_bool) == Some(true) {
                        "taken down".to_string()
                    } else if site.get("publishedAt").map_or(true, Value::is_null) {
                        "not published".to_string()
                    } else {
                        string_field(site, "url").unwrap_or("-").to_string()
                    };
                    vec![
                        string_field(site, "name").unwrap_or("-").to_string(),
                        url,
                        string_field(site, "publishedAt").unwrap_or("-").to_string(),
                    ]
                })
                .collect::<Vec<_>>();
            print_table(&["name", "url", "published"], &rows);
            Ok(())
        }
        SitesCommand::Delete { name } => {
            empty_request(
                config,
                &key,
                Method::DELETE,
                &format!("/account/sites/{}", encode_segment(&name)),
            )
            .await
            .map_err(|error| CliError::new(format!("Failed to delete site: {}", error.message)))?;
            if mode == OutputMode::Json {
                crate::emit_json(&json!({"name": name}))
            } else {
                eprintln!("Site deleted: {name}");
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalSiteFile {
    path: String,
    file: PathBuf,
    hash: String,
    size: usize,
}

fn site_root(dir: &Path) -> CliResult<PathBuf> {
    let root = if dir.is_absolute() {
        dir.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| CliError::new(format!("Could not resolve site directory: {error}")))?
            .join(dir)
    };
    if !root.is_dir() {
        return Err(CliError::new(format!(
            "Not a directory: {}",
            root.display()
        )));
    }
    Ok(root)
}

fn site_asset_hash(file: &Path, base64: &str) -> String {
    let extension = file
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("");
    let digest = Sha256::digest(format!("{base64}{extension}").as_bytes());
    digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..32]
        .to_string()
}

fn collect_site_files(root: &Path) -> CliResult<Vec<LocalSiteFile>> {
    fn walk(root: &Path, current: &Path, files: &mut Vec<LocalSiteFile>) -> CliResult<()> {
        let entries = std::fs::read_dir(current).map_err(|error| {
            CliError::new(format!(
                "Could not read site directory {}: {error}",
                current.display()
            ))
        })?;
        for entry in entries {
            let entry = entry.map_err(|error| {
                CliError::new(format!("Could not read site directory: {error}"))
            })?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let skipped =
                (name.starts_with('.') && name != ".well-known") || name == "node_modules";
            if skipped {
                continue;
            }
            let path = entry.path();
            let file_type = entry.file_type().map_err(|error| {
                CliError::new(format!("Could not inspect {}: {error}", path.display()))
            })?;
            if file_type.is_symlink() {
                eprintln!(
                    "Skipped symlink {}",
                    path.strip_prefix(root).unwrap_or(&path).display()
                );
            } else if file_type.is_dir() {
                walk(root, &path, files)?;
            } else if file_type.is_file() {
                let bytes = std::fs::read(&path).map_err(|error| {
                    CliError::new(format!("Could not read {}: {error}", path.display()))
                })?;
                let relative = path.strip_prefix(root).unwrap_or(&path);
                let url_path = relative
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/");
                let base64 = BASE64.encode(&bytes);
                files.push(LocalSiteFile {
                    path: format!("/{url_path}"),
                    hash: site_asset_hash(&path, &base64),
                    size: bytes.len(),
                    file: path,
                });
            }
        }
        Ok(())
    }

    let mut files = Vec::new();
    walk(root, root, &mut files)?;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn asset_type(file: &Path) -> &'static str {
    let content_type = mime_type(file);
    if content_type == "application/octet-stream" {
        "application/null"
    } else {
        content_type
    }
}

async fn upload_site_buckets(
    session: &Value,
    files: &[LocalSiteFile],
) -> CliResult<(String, usize)> {
    let upload_url = session
        .get("uploadUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::new("Site upload response is missing uploadUrl"))?;
    let mut jwt = session
        .get("jwt")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let buckets = session
        .get("buckets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let client = reqwest::Client::new();
    let mut uploaded = 0;
    for bucket in buckets {
        let hashes = bucket
            .as_array()
            .ok_or_else(|| CliError::new("Site upload response contains an invalid bucket"))?;
        let mut form = reqwest::multipart::Form::new();
        for hash in hashes {
            let hash = hash.as_str().ok_or_else(|| {
                CliError::new("Site upload response contains an invalid file hash")
            })?;
            let file = files.iter().find(|file| file.hash == hash).ok_or_else(|| {
                CliError::new(format!("Cloudflare asked for unknown file {hash}"))
            })?;
            let bytes = std::fs::read(&file.file).map_err(|error| {
                CliError::new(format!("Could not read {}: {error}", file.file.display()))
            })?;
            let base64 = BASE64.encode(&bytes);
            if bytes.len() != file.size || site_asset_hash(&file.file, &base64) != hash {
                return Err(CliError::new(format!(
                    "Site file changed during deployment: {}. Wait for the build to finish and retry.",
                    file.path
                )));
            }
            let part = reqwest::multipart::Part::bytes(base64.into_bytes())
                .file_name(hash.to_string())
                .mime_str(asset_type(&file.file))
                .map_err(|error| CliError::new(error.to_string()))?;
            form = form.part(hash.to_string(), part);
            uploaded += 1;
        }
        let response = client
            .post(upload_url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {jwt}"))
            .multipart(form)
            .send()
            .await
            .map_err(|error| CliError::new(format!("Upload failed: {error}")))?;
        let status = response.status();
        let body = response.bytes().await.map_err(|error| {
            CliError::new(format!("Upload failed while reading response: {error}"))
        })?;
        let value = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
        if !status.is_success() || value.get("success").and_then(Value::as_bool) != Some(true) {
            let reason = value
                .get("errors")
                .and_then(Value::as_array)
                .map(|errors| {
                    errors
                        .iter()
                        .filter_map(|error| error.get("message").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("; ")
                })
                .filter(|reason| !reason.is_empty());
            return Err(CliError::new(format!(
                "Upload failed ({status}){}",
                reason
                    .map(|reason| format!(": {reason}"))
                    .unwrap_or_default()
            )));
        }
        if let Some(next_jwt) = value
            .get("result")
            .and_then(|result| result.get("jwt"))
            .and_then(Value::as_str)
        {
            jwt = next_jwt.to_string();
        }
    }
    Ok((jwt, uploaded))
}

async fn verify_site_files(files: &[LocalSiteFile], site_url: &str) -> CliResult<()> {
    let base = url::Url::parse(site_url)
        .map_err(|error| CliError::new(format!("Invalid published site URL: {error}")))?;
    let client = reqwest::Client::new();
    for file in files {
        let path = file
            .path
            .split('/')
            .map(encode_ext)
            .collect::<Vec<_>>()
            .join("/");
        let url = base
            .join(&path)
            .map_err(|error| CliError::new(format!("Invalid published file URL: {error}")))?;
        let expected = std::fs::read(&file.file).map_err(|error| {
            CliError::new(format!("Could not read {}: {error}", file.file.display()))
        })?;
        let mut last_error = None;
        for attempt in 0..6 {
            match client.get(url.clone()).send().await {
                Ok(response) if response.status().is_success() => match response.bytes().await {
                    Ok(actual) if actual.as_ref() == expected.as_slice() => {
                        last_error = None;
                        break;
                    }
                    Ok(_) => {
                        last_error = Some("deployed bytes differ from the local file".to_string())
                    }
                    Err(error) => last_error = Some(error.to_string()),
                },
                Ok(response) => last_error = Some(format!("HTTP {}", response.status())),
                Err(error) => last_error = Some(error.to_string()),
            }
            if attempt < 5 {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        }
        if let Some(error) = last_error {
            return Err(CliError::new(format!(
                "Verification failed for {}: {error}",
                file.path
            )));
        }
    }
    Ok(())
}

async fn deploy_site(
    args: SitesDeployArgs,
    config: &Config,
    key: &str,
    mode: OutputMode,
) -> CliResult<()> {
    let root = site_root(&args.dir)?;
    let files = collect_site_files(&root)?;
    let manifest = files
        .iter()
        .map(|file| {
            (
                file.path.clone(),
                json!({"hash": file.hash, "size": file.size}),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let path = format!("/account/sites/{}/upload", encode_segment(&args.name));
    let session = json_request(
        config,
        key,
        Method::POST,
        &path,
        Some(json!({"manifest": manifest})),
    )
    .await
    .map_err(|error| CliError::new(format!("Failed to deploy site: {}", error.message)))?;
    let (jwt, uploaded) = upload_site_buckets(&session, &files)
        .await
        .map_err(|error| CliError::new(format!("Failed to deploy site: {}", error.message)))?;
    let site_path = format!("/account/sites/{}", encode_segment(&args.name));
    let site = json_request(
        config,
        key,
        Method::PUT,
        &site_path,
        Some(json!({"jwt": jwt})),
    )
    .await
    .map_err(|error| CliError::new(format!("Failed to deploy site: {}", error.message)))?;
    if mode == OutputMode::Json {
        crate::emit_json(&site)?;
    } else {
        eprintln!("Published {}", string_field(&site, "url").unwrap_or("-"));
        eprintln!(
            "{} files, {} uploaded, {} unchanged",
            files.len(),
            uploaded,
            files.len().saturating_sub(uploaded)
        );
    }
    if args.verify {
        let site_url = string_field(&site, "url")
            .ok_or_else(|| CliError::new("Site published, but the response is missing its URL"))?;
        verify_site_files(&files, site_url).await.map_err(|error| {
            CliError::new(format!(
                "Site published at {}, but verification failed: {}",
                site_url, error.message
            ))
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::RecordingBrowser;

    fn config() -> Config {
        Config {
            environment: "custom".to_string(),
            base_url: "http://docs.fixture".to_string(),
            enter_url: "http://enter.fixture".to_string(),
            media_url: "http://media.fixture".to_string(),
            config_dir: PathBuf::from("unused-config"),
            credentials_file: PathBuf::from("unused-credentials"),
            env_api_key: None,
            login_client_id: None,
        }
    }

    #[tokio::test]
    async fn docs_open_uses_injected_browser() {
        let browser = RecordingBrowser::new();
        let result = docs(
            DocsArgs {
                endpoint: None,
                open: true,
            },
            &config(),
            OutputMode::Json,
            &browser,
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(browser.urls(), vec!["http://docs.fixture/docs"]);
    }

    #[tokio::test]
    async fn docs_open_reports_browser_failure() {
        let browser = RecordingBrowser::failing();
        let error = docs(
            DocsArgs {
                endpoint: None,
                open: true,
            },
            &config(),
            OutputMode::Json,
            &browser,
        )
        .await
        .unwrap_err();
        assert!(error.message.contains("Could not open browser"));
        assert_eq!(browser.urls(), vec!["http://docs.fixture/docs"]);
    }

    #[test]
    fn endpoint_docs_url_uses_operation_tag_and_encoded_path() {
        let schema = json!({
            "paths": {
                "/v1/chat/completions": {"post": {"tags": ["Text"]}},
                "/image/{prompt}": {"get": {"tags": ["Image Generation"]}}
            }
        });
        assert_eq!(
            endpoint_docs_url_from_schema(
                &schema,
                "/v1/chat/completions",
                "http://docs.fixture/docs"
            )
            .as_deref(),
            Some("http://docs.fixture/docs#tag/text/POST/v1/chat/completions")
        );
        assert_eq!(
            endpoint_docs_url_from_schema(&schema, "/image", "http://docs.fixture/docs").as_deref(),
            Some("http://docs.fixture/docs#tag/image-generation/GET/image/%7Bprompt%7D")
        );
    }
}
