use crate::mcp::McpServerDefinition;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const GEN_ORIGIN: &str = "https://gen.pollinations.ai";
pub const KEYS_URL: &str = "https://enter.pollinations.ai/keys";
pub const SERVER_SCHEMA: &str =
    "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repository {
    pub url: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerVariable {
    pub description: String,
    pub is_required: bool,
    pub is_secret: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerHeader {
    pub name: String,
    pub description: String,
    pub is_required: bool,
    pub is_secret: bool,
    pub value: String,
    pub variables: BTreeMap<String, ServerVariable>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Remote {
    #[serde(rename = "type")]
    pub remote_type: String,
    pub url: String,
    pub headers: Vec<ServerHeader>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEntry {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub name: String,
    pub title: String,
    pub description: String,
    pub version: String,
    pub website_url: String,
    pub repository: Repository,
    pub remotes: Vec<Remote>,
}

pub fn build_server_entry(
    server: &McpServerDefinition,
    version: &str,
    origin: Option<&str>,
) -> ServerEntry {
    let origin = origin.unwrap_or(GEN_ORIGIN);
    let description = if server.id == "composio" {
        "Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio."
    } else {
        &server.description
    };
    let variables = BTreeMap::from([(
        "api_key".to_string(),
        ServerVariable {
            description: "Pollinations API key".to_string(),
            is_required: true,
            is_secret: true,
        },
    )]);
    ServerEntry {
        schema: SERVER_SCHEMA.to_string(),
        name: format!("io.github.pollinations/{}", server.id),
        title: server.name.clone(),
        description: description.to_string(),
        version: version.to_string(),
        website_url: format!("{origin}/docs/tag/mcp-servers"),
        repository: Repository {
            url: "https://github.com/pollinations/pollinations".to_string(),
            source: "github".to_string(),
        },
        remotes: vec![Remote {
            remote_type: "streamable-http".to_string(),
            url: format!("{origin}/mcp/{}", server.id),
            headers: vec![ServerHeader {
                name: "Authorization".to_string(),
                description: format!("Pollinations API key. Get one at {KEYS_URL}."),
                is_required: true,
                is_secret: true,
                value: "Bearer {api_key}".to_string(),
                variables,
            }],
        }],
    }
}
