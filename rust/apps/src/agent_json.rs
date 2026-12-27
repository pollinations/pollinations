//! Port of the `apps/agents/*/agent.json` definitions.
//!
//! Two shapes exist in the folder:
//!
//! * **Prompt agents** carry a `systemPrompt`, a `baseModel` and `mcpServers`,
//!   plus optional listing fields (`name`, `title`, `description`,
//!   `visibility`). Validation mirrors `PromptAgentConfigSchema` and
//!   `ListingFieldsSchema` in `shared/community-endpoints.ts`.
//! * **Code agents** are `{ "type": "code_agent", "repository": ... }`
//!   pointers at a public GitHub repository, validated like
//!   `CodeAgentInputSchema`.

use serde_json::Value;

/// The builtin MCP server ids (`MCP_SERVER_IDS` in `shared/registry/mcp.ts`).
pub const BUILTIN_MCP_SERVERS: &[&str] = &[
    "pollinations",
    "ask-jev",
    "ffmpeg",
    "exa",
    "composio",
    "computer",
    "machines",
    "calculators",
    "network",
    "packages",
    "news",
    "research",
    "pollinations-code",
    "repo",
    "visuals",
];

// Length limits mirror the zod schemas; JavaScript `.length` counts UTF-16
// code units, so the same is counted here.
pub const SYSTEM_PROMPT_MAX: usize = 8000;
pub const BASE_MODEL_MAX: usize = 253;
pub const NAME_MAX: usize = 120;
pub const TITLE_MAX: usize = 42;
pub const DESCRIPTION_MAX: usize = 1000;

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn trim(value: &str) -> &str {
    value.trim()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Private,
    Unlisted,
    Public,
}

impl Visibility {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "private" => Some(Visibility::Private),
            "unlisted" => Some(Visibility::Unlisted),
            "public" => Some(Visibility::Public),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Visibility::Private => "private",
            Visibility::Unlisted => "unlisted",
            Visibility::Public => "public",
        }
    }
}

/// A prompt agent definition: listing fields plus the agent config.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptAgent {
    pub name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub visibility: Option<Visibility>,
    pub system_prompt: String,
    pub base_model: String,
    pub mcp_servers: Vec<String>,
}

/// A code agent definition: a pointer at a public GitHub repository.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeAgent {
    /// Normalized to `https://github.com/<owner>/<repo>`.
    pub repository: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentDefinition {
    Prompt(PromptAgent),
    Code(CodeAgent),
}

const PROMPT_FIELDS: &[&str] = &[
    "name",
    "title",
    "description",
    "visibility",
    "systemPrompt",
    "baseModel",
    "mcpServers",
];

/// Parse and validate one `agent.json` document.
pub fn parse_agent_definition(input: &str) -> Result<AgentDefinition, String> {
    let document: Value = serde_json::from_str(input).map_err(|error| error.to_string())?;
    let object = document
        .as_object()
        .ok_or_else(|| "agent.json must contain an object".to_string())?;

    if let Some(kind) = object.get("type") {
        if kind.as_str() != Some("code_agent") {
            return Err(format!("unsupported agent type {kind}"));
        }
        for field in object.keys() {
            if field != "type" && field != "repository" {
                return Err(format!("{field} is not a code agent field"));
            }
        }
        let repository = object
            .get("repository")
            .and_then(Value::as_str)
            .ok_or_else(|| "repository is required".to_string())?;
        return Ok(AgentDefinition::Code(CodeAgent {
            repository: normalize_github_repository(repository)?,
        }));
    }

    for field in object.keys() {
        if !PROMPT_FIELDS.contains(&field.as_str()) {
            return Err(format!("{field} is not a prompt agent field"));
        }
    }

    let system_prompt = required_trimmed_string(object, "systemPrompt", SYSTEM_PROMPT_MAX)?;
    let base_model = required_trimmed_string(object, "baseModel", BASE_MODEL_MAX)?;

    let mut mcp_servers = Vec::new();
    if let Some(servers) = object.get("mcpServers") {
        let servers = servers
            .as_array()
            .ok_or_else(|| "mcpServers must be an array".to_string())?;
        for server in servers {
            let server = server
                .as_str()
                .ok_or_else(|| "mcpServers entries must be strings".to_string())?;
            if !BUILTIN_MCP_SERVERS.contains(&server) {
                return Err(format!("unknown MCP server {server}"));
            }
            if mcp_servers.iter().any(|known| known == server) {
                return Err("Duplicate MCP servers are not allowed".to_string());
            }
            mcp_servers.push(server.to_string());
        }
    }

    let name = optional_listing_string(object, "name", NAME_MAX)?
        .map(|name| validate_name(&name))
        .transpose()?;
    let title = optional_listing_string(object, "title", TITLE_MAX)?
        .map(|title| {
            if title.is_empty() {
                Err("title must be a non-empty string".to_string())
            } else {
                Ok(title)
            }
        })
        .transpose()?;
    let description = optional_listing_string(object, "description", DESCRIPTION_MAX)?;
    let visibility = match object.get("visibility") {
        None => None,
        Some(value) => {
            let visibility = value.as_str().and_then(Visibility::parse).ok_or_else(|| {
                format!("visibility must be one of private, unlisted, public, got {value}")
            })?;
            Some(visibility)
        }
    };

    Ok(AgentDefinition::Prompt(PromptAgent {
        name,
        title,
        description,
        visibility,
        system_prompt,
        base_model,
        mcp_servers,
    }))
}

/// `z.string().trim().min(1).max(max)` on a required field; the trimmed value
/// is what the schema stores.
fn required_trimmed_string(
    object: &serde_json::Map<String, Value>,
    field: &str,
    max: usize,
) -> Result<String, String> {
    let value = object
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{field} is required and must be a string"))?;
    let value = trim(value);
    if value.is_empty() {
        return Err(format!("{field} must be a non-empty string"));
    }
    if utf16_len(value) > max {
        return Err(format!("{field} must be at most {max} characters"));
    }
    Ok(value.to_string())
}

/// An optional listing field: `z.string().trim().max(max)`, stored trimmed.
fn optional_listing_string(
    object: &serde_json::Map<String, Value>,
    field: &str,
    max: usize,
) -> Result<Option<String>, String> {
    let Some(value) = object.get(field) else {
        return Ok(None);
    };
    let value = value
        .as_str()
        .ok_or_else(|| format!("{field} must be a string"))?;
    let value = trim(value);
    if utf16_len(value) > max {
        return Err(format!("{field} must be at most {max} characters"));
    }
    Ok(Some(value.to_string()))
}

/// `ListingFieldsSchema.name`: letters, numbers, periods, underscores, colons
/// and hyphens.
fn validate_name(name: &str) -> Result<String, String> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
    {
        return Err(
            "Model name may only contain letters, numbers, periods, underscores, colons, and hyphens"
                .to_string(),
        );
    }
    Ok(name.to_string())
}

/// `GitHubRepositorySchema`: an HTTPS GitHub URL with exactly two path
/// segments, normalized to `https://github.com/<owner>/<repo>`.
pub fn normalize_github_repository(value: &str) -> Result<String, String> {
    const ERROR: &str = "Repository must be an HTTPS GitHub repository URL";
    let url = url::Url::parse(trim(value)).map_err(|_| ERROR.to_string())?;
    let path = url.path();
    let path = path.strip_suffix(".git").unwrap_or(path);
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let valid = url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && parts.len() == 2;
    if !valid {
        return Err(ERROR.to_string());
    }
    Ok(format!("https://github.com/{}/{}", parts[0], parts[1]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::{Path, PathBuf};

    /// The repository root, two levels above this crate manifest.
    fn repo_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..")
    }

    #[test]
    fn every_agent_json_in_the_repo_parses_and_validates() {
        let agents_dir = repo_root().join("apps").join("agents");
        let mut checked = 0;
        for entry in std::fs::read_dir(&agents_dir).expect("read apps/agents") {
            let entry = entry.expect("directory entry");
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            for file in ["agent.json", "code-agent.json"] {
                let candidate = path.join(file);
                if !candidate.is_file() {
                    continue;
                }
                let input = std::fs::read_to_string(&candidate)
                    .unwrap_or_else(|error| panic!("{}: {error}", candidate.display()));
                parse_agent_definition(&input)
                    .unwrap_or_else(|error| panic!("{}: {error}", candidate.display()));
                checked += 1;
            }
        }
        // 17 agent.json files plus jev-context-trimmer's code-agent.json.
        assert_eq!(checked, 18);
    }

    #[test]
    fn real_definitions_keep_their_listing_fields() {
        let agents_dir = repo_root().join("apps").join("agents");
        let read = |agent: &str| {
            std::fs::read_to_string(agents_dir.join(agent).join("agent.json")).unwrap()
        };

        let AgentDefinition::Prompt(polli) = parse_agent_definition(&read("polli")).unwrap() else {
            panic!("polli must be a prompt agent");
        };
        assert_eq!(polli.name.as_deref(), Some("polli"));
        assert_eq!(polli.title.as_deref(), Some("Polli"));
        assert_eq!(polli.visibility, Some(Visibility::Public));
        assert_eq!(polli.base_model, "openai/gpt-6.2-sol");
        assert_eq!(polli.mcp_servers, vec!["repo", "exa", "visuals"]);
        assert!(polli.system_prompt.starts_with("# Polli"));

        let AgentDefinition::Prompt(barnaby) =
            parse_agent_definition(&read("barnaby-the-crow")).unwrap()
        else {
            panic!("barnaby-the-crow must be a prompt agent");
        };
        assert_eq!(barnaby.name, None);
        assert_eq!(barnaby.visibility, None);
        assert_eq!(barnaby.mcp_servers, vec!["computer"]);
        assert_eq!(barnaby.base_model, "openai");

        let AgentDefinition::Code(triage) = parse_agent_definition(&read("triage-router")).unwrap()
        else {
            panic!("triage-router must be a code agent");
        };
        assert_eq!(
            triage.repository,
            "https://github.com/your-name/triage-router"
        );

        let code_agent = std::fs::read_to_string(
            agents_dir
                .join("jev-context-trimmer")
                .join("code-agent.json"),
        )
        .unwrap();
        let AgentDefinition::Code(jev) = parse_agent_definition(&code_agent).unwrap() else {
            panic!("jev code-agent.json must be a code agent");
        };
        assert_eq!(
            jev.repository,
            "https://github.com/ale-rls/jev-context-trimmer"
        );
    }

    #[test]
    fn prompt_agents_require_a_valid_config() {
        let base = json!({
            "systemPrompt": "You are helpful.",
            "baseModel": "openai",
            "mcpServers": ["computer"]
        });

        // Unknown fields are rejected (the schemas are strict).
        let mut unknown = base.clone();
        unknown
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), json!(true));
        assert_eq!(
            parse_agent_definition(&unknown.to_string()).unwrap_err(),
            "extra is not a prompt agent field"
        );

        // systemPrompt is required, non-empty after trimming, and capped.
        let mut missing = base.clone();
        missing.as_object_mut().unwrap().remove("systemPrompt");
        assert_eq!(
            parse_agent_definition(&missing.to_string()).unwrap_err(),
            "systemPrompt is required and must be a string"
        );
        let mut empty = base.clone();
        empty
            .as_object_mut()
            .unwrap()
            .insert("systemPrompt".into(), json!("   "));
        assert_eq!(
            parse_agent_definition(&empty.to_string()).unwrap_err(),
            "systemPrompt must be a non-empty string"
        );
        let mut too_long = base.clone();
        too_long
            .as_object_mut()
            .unwrap()
            .insert("systemPrompt".into(), json!("x".repeat(8001)));
        assert_eq!(
            parse_agent_definition(&too_long.to_string()).unwrap_err(),
            "systemPrompt must be at most 8000 characters"
        );

        // baseModel follows the same rules with its 253-character cap.
        let mut no_model = base.clone();
        no_model.as_object_mut().unwrap().remove("baseModel");
        assert_eq!(
            parse_agent_definition(&no_model.to_string()).unwrap_err(),
            "baseModel is required and must be a string"
        );
        let mut long_model = base.clone();
        long_model
            .as_object_mut()
            .unwrap()
            .insert("baseModel".into(), json!("m".repeat(254)));
        assert_eq!(
            parse_agent_definition(&long_model.to_string()).unwrap_err(),
            "baseModel must be at most 253 characters"
        );
    }

    #[test]
    fn mcp_servers_must_be_known_and_unique() {
        let base = json!({
            "systemPrompt": "You are helpful.",
            "baseModel": "openai"
        });

        // mcpServers is optional and defaults to empty.
        let AgentDefinition::Prompt(agent) = parse_agent_definition(&base.to_string()).unwrap()
        else {
            panic!();
        };
        assert!(agent.mcp_servers.is_empty());

        let mut unknown = base.clone();
        unknown
            .as_object_mut()
            .unwrap()
            .insert("mcpServers".into(), json!(["not-a-server"]));
        assert_eq!(
            parse_agent_definition(&unknown.to_string()).unwrap_err(),
            "unknown MCP server not-a-server"
        );

        let mut duplicate = base.clone();
        duplicate
            .as_object_mut()
            .unwrap()
            .insert("mcpServers".into(), json!(["exa", "exa"]));
        assert_eq!(
            parse_agent_definition(&duplicate.to_string()).unwrap_err(),
            "Duplicate MCP servers are not allowed"
        );

        let mut not_array = base.clone();
        not_array
            .as_object_mut()
            .unwrap()
            .insert("mcpServers".into(), json!("exa"));
        assert_eq!(
            parse_agent_definition(&not_array.to_string()).unwrap_err(),
            "mcpServers must be an array"
        );
    }

    #[test]
    fn listing_fields_are_validated() {
        let base = json!({
            "systemPrompt": "You are helpful.",
            "baseModel": "openai"
        });

        let mut bad_name = base.clone();
        bad_name
            .as_object_mut()
            .unwrap()
            .insert("name".into(), json!("not a name!"));
        assert_eq!(
            parse_agent_definition(&bad_name.to_string()).unwrap_err(),
            "Model name may only contain letters, numbers, periods, underscores, colons, and hyphens"
        );

        let mut long_name = base.clone();
        long_name
            .as_object_mut()
            .unwrap()
            .insert("name".into(), json!("a".repeat(121)));
        assert_eq!(
            parse_agent_definition(&long_name.to_string()).unwrap_err(),
            "name must be at most 120 characters"
        );

        let mut empty_title = base.clone();
        empty_title
            .as_object_mut()
            .unwrap()
            .insert("title".into(), json!("  "));
        assert_eq!(
            parse_agent_definition(&empty_title.to_string()).unwrap_err(),
            "title must be a non-empty string"
        );

        let mut long_description = base.clone();
        long_description
            .as_object_mut()
            .unwrap()
            .insert("description".into(), json!("d".repeat(1001)));
        assert_eq!(
            parse_agent_definition(&long_description.to_string()).unwrap_err(),
            "description must be at most 1000 characters"
        );

        let mut bad_visibility = base.clone();
        bad_visibility
            .as_object_mut()
            .unwrap()
            .insert("visibility".into(), json!("secret"));
        assert!(parse_agent_definition(&bad_visibility.to_string())
            .unwrap_err()
            .starts_with("visibility must be one of private, unlisted, public"));

        // Listing fields are trimmed like the zod schemas store them.
        let mut trimmed = base.clone();
        trimmed
            .as_object_mut()
            .unwrap()
            .insert("title".into(), json!("  Polli  "));
        let AgentDefinition::Prompt(agent) = parse_agent_definition(&trimmed.to_string()).unwrap()
        else {
            panic!();
        };
        assert_eq!(agent.title.as_deref(), Some("Polli"));
    }

    #[test]
    fn code_agents_require_a_github_repository() {
        let ok = json!({
            "type": "code_agent",
            "repository": "https://github.com/ale-rls/jev-context-trimmer"
        });
        let AgentDefinition::Code(agent) = parse_agent_definition(&ok.to_string()).unwrap() else {
            panic!();
        };
        assert_eq!(
            agent.repository,
            "https://github.com/ale-rls/jev-context-trimmer"
        );

        // A .git suffix at the end of the path normalizes away; like the
        // schema's `/\.git$/` replace, a trailing slash keeps it.
        let AgentDefinition::Code(agent) = parse_agent_definition(
            &json!({
                "type": "code_agent",
                "repository": "https://github.com/ale-rls/jev-context-trimmer.git"
            })
            .to_string(),
        )
        .unwrap() else {
            panic!();
        };
        assert_eq!(
            agent.repository,
            "https://github.com/ale-rls/jev-context-trimmer"
        );
        let AgentDefinition::Code(agent) = parse_agent_definition(
            &json!({
                "type": "code_agent",
                "repository": "https://github.com/ale-rls/jev-context-trimmer.git/"
            })
            .to_string(),
        )
        .unwrap() else {
            panic!();
        };
        assert_eq!(
            agent.repository,
            "https://github.com/ale-rls/jev-context-trimmer.git"
        );

        for invalid in [
            "http://github.com/ale-rls/jev-context-trimmer",
            "https://gitlab.com/ale-rls/jev-context-trimmer",
            "https://github.com/ale-rls",
            "https://github.com/ale-rls/jev-context-trimmer/extra",
            "https://github.com/ale-rls/jev-context-trimmer?tab=readme",
            "https://user@github.com/ale-rls/jev-context-trimmer",
            "not a url",
        ] {
            let document = json!({ "type": "code_agent", "repository": invalid });
            assert_eq!(
                parse_agent_definition(&document.to_string()).unwrap_err(),
                "Repository must be an HTTPS GitHub repository URL",
                "accepted {invalid}"
            );
        }

        // Unknown types and extra fields are rejected.
        let wrong_type =
            json!({ "type": "endpoint_agent", "repository": "https://github.com/a/b" });
        assert!(parse_agent_definition(&wrong_type.to_string())
            .unwrap_err()
            .starts_with("unsupported agent type"));
        let extra = json!({
            "type": "code_agent",
            "repository": "https://github.com/a/b",
            "systemPrompt": "nope"
        });
        assert_eq!(
            parse_agent_definition(&extra.to_string()).unwrap_err(),
            "systemPrompt is not a code agent field"
        );
    }
}
