use crate::public_pricing::public_price_info;
use crate::types::{decimal_serde, BillingRateDefinition, PublicPriceInfo};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub const MCP_USAGE_HEADERS: [(&str, &str); 6] = [
    ("cost", "x-pollinations-mcp-cost"),
    ("tool", "x-pollinations-mcp-tool"),
    ("status", "x-pollinations-mcp-status"),
    ("adjustmentId", "x-pollinations-mcp-adjustment-id"),
    ("adjustmentUnits", "x-pollinations-mcp-adjustment-units"),
    ("error", "x-pollinations-mcp-error"),
];
pub type McpServerId = String;

const OWNER_APP_KEY_ID: &str = "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0";

pub const MCP_USER_ID_HEADER: &str = "x-pollinations-user-id";
pub const MCP_USER_GITHUB_HEADER: &str = "x-pollinations-user-github";
pub const COMPOSIO_ROUTER_TOOLS: [&str; 4] = [
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_GET_TOOL_SCHEMAS",
    "COMPOSIO_MANAGE_CONNECTIONS",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
];

const fn decimal(value: u32, scale: u32) -> Decimal {
    Decimal::from_parts(value, 0, 0, false, scale)
}

// Exact decimal form of the JavaScript value 0.000007780000000000002.
pub const FFMPEG_MCP_PRICE_PER_SECOND: Decimal =
    Decimal::from_parts(1_750_745_090, 1_811_422, 0, false, 21);
pub const EXA_CONTENTS_PRICE_PER_PAGE: Decimal = decimal(1, 3);
pub const EXA_MAX_FETCH_URLS: u32 = 20;
pub const COMPOSIO_TOOL_CALL_PRICE: Decimal = decimal(2, 4);
pub const COMPUTER_TOOL_CALL_PRICE: Decimal = decimal(2, 4);
pub const COMPOSIO_TOOL_CALL_COST: Decimal = decimal(2, 3);
pub const REPO_SEARCH_COST: Decimal = decimal(75, 5);
pub const REPO_SEARCH_RATE: &str = "repo.search.v1";
pub const VISUALS_BROWSER_PRICE_PER_SECOND: Decimal = decimal(25, 6);

#[allow(non_camel_case_types)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum McpBindingName {
    POLLINATIONS_MCP,
    POLLINATIONS_CODE_MCP,
    ASK_JEV_MCP,
    FFMPEG_MCP,
    EXA_MCP,
    COMPOSIO_MCP,
    COMPUTER_MCP,
    MACHINES_MCP,
    CALCULATORS_MCP,
    NETWORK_MCP,
    PACKAGES_MCP,
    NEWS_MCP,
    RESEARCH_MCP,
    REPO_MCP,
    VISUALS_MCP,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpBilling {
    Downstream,
    UsageReceipt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpPricingBasis {
    Model,
    Sandbox,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPricingDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub rates: Vec<BillingRateDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basis: Option<McpPricingBasis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerDefinition {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forward_authorization: Option<bool>,
    pub binding: McpBindingName,
    pub pricing: McpPricingDefinition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_scoped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_guide: Option<bool>,
    #[serde(with = "decimal_serde")]
    pub price_multiplier: Decimal,
    #[serde(
        default,
        with = "decimal_serde::map_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub tool_call_costs: Option<BTreeMap<String, Decimal>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_from_receipt: Option<bool>,
    pub billing: McpBilling,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpPricingInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub rates: Vec<PublicPriceInfo>,
}

static SERVERS: OnceLock<Vec<McpServerDefinition>> = OnceLock::new();

pub fn mcp_servers() -> &'static [McpServerDefinition] {
    SERVERS
        .get_or_init(|| {
            serde_json::from_str(include_str!("mcp.json"))
                .expect("embedded MCP server catalog must be valid")
        })
        .as_slice()
}

pub fn mcp_server_ids() -> Vec<&'static str> {
    mcp_servers()
        .iter()
        .map(|server| server.id.as_str())
        .collect()
}

pub fn get_mcp_server_definition(id: &str) -> Option<&'static McpServerDefinition> {
    mcp_servers().iter().find(|server| server.id == id)
}

pub fn get_mcp_pricing_info(server: &McpServerDefinition) -> McpPricingInfo {
    McpPricingInfo {
        description: server.pricing.description.clone(),
        rates: server
            .pricing
            .rates
            .iter()
            .map(|rate| public_price_info(rate, server.price_multiplier))
            .collect(),
    }
}

/// The subset of an API key needed by the MCP sign-in-app policy. Metadata is
/// kept as JSON so authentication adapters do not need to share a runtime type.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct McpApiKey {
    pub byop_client_key_id: Option<String>,
    pub metadata: BTreeMap<String, Value>,
}

/// Injected redirect/URL resolution. The registry crate does not perform
/// network or authentication I/O; adapters implement this for their URL parser.
pub trait McpAuthResolver {
    fn redirect_host(&self, redirect_origin: Option<&Value>) -> Option<String>;
}

fn metadata_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Apply the sign-in-app precedence rules with injected redirect resolution.
pub fn sign_in_app_with_auth(api_key: &McpApiKey, auth: &dyn McpAuthResolver) -> Option<String> {
    let metadata = &api_key.metadata;
    let app = metadata_string(metadata.get("signInApp"))
        .or_else(|| metadata_string(metadata.get("originAppKeyId")))
        .or_else(|| api_key.byop_client_key_id.clone())
        .or_else(|| {
            if metadata.get("createdVia").and_then(Value::as_str) == Some("redirect-auth") {
                let host = auth.redirect_host(metadata.get("redirectOrigin"));
                Some(
                    host.filter(|host| !host.is_empty())
                        .unwrap_or_else(|| "@device".to_string()),
                )
            } else {
                None
            }
        });
    app.filter(|app| !app.is_empty() && app != OWNER_APP_KEY_ID)
}

/// Resolve an MCP user ID from an API key without performing auth I/O.
pub fn mcp_user_id_from_api_key(
    user_id: &str,
    api_key: &McpApiKey,
    managed_agent_id: Option<&str>,
    auth: &dyn McpAuthResolver,
) -> String {
    if managed_agent_id.is_some_and(|id| !id.is_empty()) {
        return mcp_user_id(user_id, None, managed_agent_id);
    }
    let app = sign_in_app_with_auth(api_key, auth);
    mcp_user_id(user_id, app.as_deref(), None)
}

/// Format the MCP identity after the caller's sign-in app has been resolved.
/// Empty values and the owner app key are treated as absent, as in JavaScript.
pub fn mcp_user_id(user_id: &str, app: Option<&str>, managed_agent_id: Option<&str>) -> String {
    if let Some(agent) = managed_agent_id.filter(|id| !id.is_empty()) {
        return format!("{user_id}:agent:{agent}");
    }
    if let Some(app) = app.filter(|app| !app.is_empty() && *app != OWNER_APP_KEY_ID) {
        return format!("{user_id}:app:{app}");
    }
    user_id.to_string()
}

/// Resolve the sign-in app only when no managed agent overrides it.
pub fn mcp_user_id_with<F>(user_id: &str, managed_agent_id: Option<&str>, sign_in_app: F) -> String
where
    F: FnOnce() -> Option<String>,
{
    if managed_agent_id.is_some_and(|id| !id.is_empty()) {
        return mcp_user_id(user_id, None, managed_agent_id);
    }
    let app = sign_in_app();
    mcp_user_id(user_id, app.as_deref(), None)
}
