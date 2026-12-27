use std::collections::BTreeMap;
use std::fmt;

use serde_json::{json, Value};

use crate::protocol::{
    JsonRpcRequest, JsonRpcResponse, ToolCallParams, ToolDefinition, ToolResult, INTERNAL_ERROR,
    INVALID_PARAMS, INVALID_REQUEST, JSONRPC_VERSION, METHOD_NOT_FOUND,
};
use crate::{SERVER_NAME, SERVER_VERSION};

pub const SERVER_INSTRUCTIONS: &str = "# Pollinations MCP Server\n\n\
Send a Pollinations API key with every MCP request as `Authorization: Bearer YOUR_KEY`.\n\
The credential is forwarded only for that request.\n\
Use listModels before claiming that a model is unavailable.";

#[derive(Clone, PartialEq, Eq)]
pub struct AuthInfo {
    token: String,
    client_id: String,
    scopes: Vec<String>,
}

impl AuthInfo {
    pub fn from_token(token: impl Into<String>) -> Self {
        Self {
            token: token.into(),
            client_id: "pollinations-api-key".to_owned(),
            scopes: Vec::new(),
        }
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    pub fn scopes(&self) -> &[String] {
        &self.scopes
    }
}

impl fmt::Debug for AuthInfo {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AuthInfo")
            .field("token", &"[redacted]")
            .field("client_id", &self.client_id)
            .field("scopes", &self.scopes)
            .finish()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestContext {
    auth: Option<AuthInfo>,
}

impl RequestContext {
    pub fn new(auth: Option<AuthInfo>) -> Self {
        Self { auth }
    }

    pub fn from_token(token: impl Into<String>) -> Self {
        Self::new(Some(AuthInfo::from_token(token)))
    }

    pub fn auth_info(&self) -> Option<&AuthInfo> {
        self.auth.as_ref()
    }

    pub fn api_key(&self) -> Option<&str> {
        self.auth.as_ref().map(AuthInfo::token)
    }

    pub fn require_api_key(&self) -> Result<&str, ToolError> {
        self.api_key().ok_or_else(|| {
            ToolError::new(
                "API key required. Send it as an Authorization bearer token. \
                 Get your key at https://enter.pollinations.ai/keys",
            )
        })
    }

    pub fn auth_headers(&self) -> BTreeMap<String, String> {
        self.api_key()
            .map(|token| BTreeMap::from([("Authorization".to_owned(), format!("Bearer {token}"))]))
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError {
    message: String,
}

impl ToolError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ToolError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ToolError {}

pub trait ToolHandler {
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError>;
}

impl<F> ToolHandler for F
where
    F: Fn(&Value, &RequestContext) -> Result<ToolResult, ToolError>,
{
    fn handle(&self, arguments: &Value, context: &RequestContext) -> Result<ToolResult, ToolError> {
        self(arguments, context)
    }
}

struct RegisteredTool {
    definition: ToolDefinition,
    handler: Box<dyn ToolHandler>,
}

#[derive(Default)]
pub struct Dispatcher {
    tools: BTreeMap<String, RegisteredTool>,
}

impl Dispatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register<H>(&mut self, definition: ToolDefinition, handler: H) -> Result<(), ToolError>
    where
        H: ToolHandler + 'static,
    {
        if self.tools.contains_key(&definition.name) {
            return Err(ToolError::new(format!(
                "Tool already registered: {}",
                definition.name
            )));
        }
        self.tools.insert(
            definition.name.clone(),
            RegisteredTool {
                definition,
                handler: Box::new(handler),
            },
        );
        Ok(())
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        self.tools
            .values()
            .map(|tool| tool.definition.clone())
            .collect()
    }

    pub fn call(
        &self,
        name: &str,
        arguments: &Value,
        context: &RequestContext,
    ) -> Result<ToolResult, ToolError> {
        let tool = self
            .tools
            .get(name)
            .ok_or_else(|| ToolError::new(format!("Unknown tool: {name}")))?;
        if !arguments.is_object() {
            return Err(ToolError::new("Tool arguments must be a JSON object"));
        }
        tool.handler.handle(arguments, context)
    }

    pub fn handle_request(
        &self,
        request: JsonRpcRequest,
        context: &RequestContext,
    ) -> Option<JsonRpcResponse> {
        let id = request.id.clone().unwrap_or(Value::Null);
        let valid_id = match request.id.as_ref() {
            None | Some(Value::Null) | Some(Value::String(_)) | Some(Value::Number(_)) => true,
            Some(_) => false,
        };
        if request.jsonrpc != JSONRPC_VERSION || request.method.trim().is_empty() || !valid_id {
            return Some(JsonRpcResponse::error(
                id,
                INVALID_REQUEST,
                "Invalid Request",
            ));
        }

        let result = self.execute(&request, context);
        if request.id.is_none() {
            return None;
        }
        match result {
            Ok(value) => Some(JsonRpcResponse::success(id, value)),
            Err(error) => Some(JsonRpcResponse::error(id, error.code, error.message)),
        }
    }

    fn execute(
        &self,
        request: &JsonRpcRequest,
        context: &RequestContext,
    ) -> Result<Value, RpcError> {
        match request.method.as_str() {
            "initialize" => self.initialize_result(request.params.as_ref()),
            "ping" | "notifications/initialized" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": self.definitions() })),
            "tools/call" => self.execute_tool_call(request.params.as_ref(), context),
            _ => Err(RpcError::new(
                METHOD_NOT_FOUND,
                format!("Method not found: {}", request.method),
            )),
        }
    }

    fn initialize_result(&self, params: Option<&Value>) -> Result<Value, RpcError> {
        let Some(Value::Object(map)) = params else {
            return Err(RpcError::new(
                INVALID_PARAMS,
                "initialize params must be an object",
            ));
        };
        let Some(Value::String(protocol_version)) = map.get("protocolVersion") else {
            return Err(RpcError::new(
                INVALID_PARAMS,
                "protocolVersion must be a string",
            ));
        };
        Ok(json!({
            "protocolVersion": protocol_version,
            "capabilities": { "tools": {} },
            "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION },
            "instructions": SERVER_INSTRUCTIONS,
        }))
    }

    fn execute_tool_call(
        &self,
        params: Option<&Value>,
        context: &RequestContext,
    ) -> Result<Value, RpcError> {
        let params = params.cloned().unwrap_or_else(|| json!({}));
        let call: ToolCallParams = serde_json::from_value(params)
            .map_err(|error| RpcError::new(INVALID_PARAMS, error.to_string()))?;
        if call.name.trim().is_empty() {
            return Err(RpcError::new(INVALID_PARAMS, "Tool name is required"));
        }
        if !call.arguments.is_object() {
            return Err(RpcError::new(
                INVALID_PARAMS,
                "Tool arguments must be a JSON object",
            ));
        }

        let result = match self.call(&call.name, &call.arguments, context) {
            Ok(result) => result,
            Err(error) => ToolResult::error(error.message()),
        };
        serde_json::to_value(result)
            .map_err(|error| RpcError::new(INTERNAL_ERROR, error.to_string()))
    }
}

struct RpcError {
    code: i64,
    message: String,
}

impl RpcError {
    fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
