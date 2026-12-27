use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};

use crate::dispatch::{RequestContext, ToolError, ToolHandler};
use crate::gateway::{build_url, fetch_json_with_auth, GatewayAdapter, GatewayRequest};
use crate::protocol::{ContentBlock, ToolDefinition, ToolResult};

pub const BALANCE_NOTE: &str = "Balance in US dollars for the authenticated key. Key-scoped when the key has its own budget, otherwise account-wide.";

pub struct GetBalanceHandler {
    gateway: Arc<dyn GatewayAdapter>,
    api_base_url: String,
}

impl GetBalanceHandler {
    pub fn new(gateway: Arc<dyn GatewayAdapter>, api_base_url: impl Into<String>) -> Self {
        Self {
            gateway,
            api_base_url: api_base_url.into(),
        }
    }
}

impl ToolHandler for GetBalanceHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        context.require_api_key()?;
        let url = build_url(&self.api_base_url, "/account/balance", &[])?;
        let data = fetch_json_with_auth(
            self.gateway.as_ref(),
            GatewayRequest::new(url, "GET"),
            Some(context),
        )?;
        let response = BalanceResponse {
            pollen: data.get("balance"),
            account_balance: data.get("accountBalance"),
            note: BALANCE_NOTE,
        };
        let text = serde_json::to_string_pretty(&response)
            .map_err(|error| ToolError::new(error.to_string()))?;
        Ok(ToolResult::success(vec![ContentBlock::text(text)]))
    }
}

#[derive(Serialize)]
struct BalanceResponse<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pollen: Option<&'a Value>,
    #[serde(rename = "accountBalance", skip_serializing_if = "Option::is_none")]
    account_balance: Option<&'a Value>,
    note: &'static str,
}

pub fn get_balance_definition() -> ToolDefinition {
    ToolDefinition::new(
        "getBalance",
        "Get the current balance for the authenticated API key. A key with its own budget sees that budget and needs no extra permission; otherwise this requires 'account:usage' and returns the account-wide balance.",
        json!({ "type": "object", "properties": {} }),
    )
}
