use std::collections::BTreeMap;

use async_stream::stream;
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Request, State},
    http::{header, response::Parts, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use pollinations_registry::{openai_usage_to_usage, OpenAIUsage, Usage, UsageType};
use rust_decimal::Decimal;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::{proxy, text, AppState};

const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 100 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
const INVALID_CHAT_RESPONSE: &str = "Provider returned an invalid response or omitted usage";
const INVALID_TOOL_ARGUMENTS: &str = "Provider returned invalid tool arguments";
const CONTENT_POLICY: &str = "Upstream rejected generation for content policy";

struct Translation {
    streaming: bool,
    model: String,
    body: Value,
}

pub async fn create_message(State(state): State<AppState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, MAX_REQUEST_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return messages_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds the 32 MiB limit",
            );
        }
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => return messages_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    let translation = match translate_request(&value) {
        Ok(translation) => translation,
        Err(message) => return messages_error(StatusCode::BAD_REQUEST, message),
    };
    let models = match text::resolve_models(&state, &translation.model, "/v1/messages") {
        Ok(models) => models,
        Err(message) => return messages_error(StatusCode::BAD_REQUEST, message),
    };
    let mut body = translation.body;
    body["model"] = json!(models.join(","));
    let body = match serde_json::to_vec(&body) {
        Ok(body) => body,
        Err(error) => return messages_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut parts = parts;
    parts.method = Method::POST;
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let request = Request::from_parts(parts, Body::from(body));
    let response = proxy::forward(
        &state,
        request,
        state.gen_upstream.url("/v1/chat/completions"),
    )
    .await;
    if !response.status().is_success() {
        return upstream_error(response).await;
    }
    let model_used = response
        .headers()
        .get("x-model-used")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(&models[0])
        .to_owned();
    if translation.streaming {
        stream_response(response, model_used, translation.model)
    } else {
        json_response(response, model_used, &translation.model).await
    }
}

fn translate_request(value: &Value) -> Result<Translation, String> {
    validate_request(value)?;
    let object = value.as_object().expect("validated object");
    let model = object["model"]
        .as_str()
        .expect("validated model")
        .to_owned();
    let streaming = object
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut chat = Map::new();
    chat.insert("model".to_owned(), json!(model));
    let mut messages = Vec::new();
    if let Some(system) = object.get("system") {
        messages.push(system_message(system)?);
    }
    for message in object["messages"].as_array().expect("validated messages") {
        messages.extend(message_to_chat(message)?);
    }
    chat.insert("messages".to_owned(), json!(messages));
    let max_tokens = object["max_tokens"].as_u64().expect("validated max_tokens");
    chat.insert("max_tokens".to_owned(), json!(max_tokens.max(16)));
    chat.insert("stream".to_owned(), json!(streaming));
    if let Some(stop) = object.get("stop_sequences").and_then(Value::as_array) {
        if !stop.is_empty() {
            chat.insert("stop".to_owned(), json!(stop));
        }
    }
    for key in ["temperature", "top_p"] {
        if let Some(value) = object.get(key) {
            chat.insert(key.to_owned(), value.clone());
        }
    }
    if let Some(effort) = reasoning_effort(object) {
        chat.insert("reasoning_effort".to_owned(), json!(effort));
    }
    let tools = translate_tools(object)?;
    if !tools.is_empty() {
        chat.insert("tools".to_owned(), json!(tools));
    }
    if let Some(choice) = object.get("tool_choice") {
        translate_tool_choice(choice, &mut chat)?;
    }
    Ok(Translation {
        streaming,
        model,
        body: Value::Object(chat),
    })
}

fn validate_request(value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Request body must be a JSON object".to_owned())?;
    if object
        .get("model")
        .and_then(Value::as_str)
        .is_none_or(|model| model.is_empty())
    {
        return Err("model is required and must be a nonempty string".to_owned());
    }
    if object
        .get("max_tokens")
        .and_then(Value::as_u64)
        .is_none_or(|max_tokens| max_tokens == 0)
    {
        return Err("max_tokens must be a positive integer".to_owned());
    }
    let messages = object
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| "messages must be an array".to_owned())?;
    if messages.is_empty() {
        return Err("messages must not be empty".to_owned());
    }
    for message in messages {
        let message = message
            .as_object()
            .ok_or_else(|| "Each message must be an object".to_owned())?;
        if !message
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| matches!(role, "user" | "assistant" | "system"))
        {
            return Err("Message role must be user, assistant, or system".to_owned());
        }
        match message.get("content") {
            Some(Value::String(_)) => {}
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    if !block
                        .as_object()
                        .is_some_and(|block| block.get("type").is_some_and(Value::is_string))
                    {
                        return Err("Each content block must have a string type".to_owned());
                    }
                }
            }
            _ => return Err("Message content must be a string or array".to_owned()),
        }
    }
    if let Some(system) = object.get("system") {
        match system {
            Value::String(_) => {}
            Value::Array(blocks) => {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) != Some("text")
                        || !block.get("text").is_some_and(Value::is_string)
                    {
                        return Err("system arrays may contain only text blocks".to_owned());
                    }
                    validate_cache_control(block)?;
                }
            }
            _ => return Err("system must be a string or text block array".to_owned()),
        }
    }
    if let Some(stream) = object.get("stream") {
        if !stream.is_boolean() {
            return Err("stream must be a boolean".to_owned());
        }
    }
    if let Some(stop) = object.get("stop_sequences") {
        let stop = stop
            .as_array()
            .ok_or_else(|| "stop_sequences must be an array".to_owned())?;
        if stop.len() > 4 || !stop.iter().all(Value::is_string) {
            return Err("stop_sequences must contain at most four strings".to_owned());
        }
    }
    for key in ["temperature", "top_p"] {
        if let Some(value) = object.get(key) {
            if !value.as_f64().is_some_and(f64::is_finite) {
                return Err(format!("{key} must be a number"));
            }
        }
    }
    if let Some(tools) = object.get("tools") {
        let tools = tools
            .as_array()
            .ok_or_else(|| "tools must be an array".to_owned())?;
        for tool in tools {
            let tool = tool
                .as_object()
                .ok_or_else(|| "Each tool must be an object".to_owned())?;
            if tool
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|name| name.is_empty())
            {
                return Err("Each tool must have a nonempty name".to_owned());
            }
            if let Some(kind) = tool.get("type") {
                if !kind.is_string() {
                    return Err("Tool type must be a string".to_owned());
                }
            }
            if let Some(description) = tool.get("description") {
                if !description.is_string() {
                    return Err("Tool description must be a string".to_owned());
                }
            }
            if let Some(schema) = tool.get("input_schema") {
                if !schema.is_object() {
                    return Err("Tool input_schema must be an object".to_owned());
                }
            }
        }
    }
    if let Some(choice) = object.get("tool_choice") {
        let choice = choice
            .as_object()
            .ok_or_else(|| "tool_choice must be an object".to_owned())?;
        let kind = choice
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "tool_choice.type is required".to_owned())?;
        if !matches!(kind, "auto" | "any" | "tool" | "none") {
            return Err("Invalid tool_choice.type".to_owned());
        }
        if kind == "tool"
            && choice
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|name| name.is_empty())
        {
            return Err("tool_choice.name is required when type is tool".to_owned());
        }
        if let Some(name) = choice.get("name") {
            if !name.is_string() {
                return Err("tool_choice.name must be a string".to_owned());
            }
        }
        if let Some(disabled) = choice.get("disable_parallel_tool_use") {
            if !disabled.is_boolean() {
                return Err("disable_parallel_tool_use must be a boolean".to_owned());
            }
        }
    }
    if let Some(thinking) = object.get("thinking") {
        let thinking = thinking
            .as_object()
            .ok_or_else(|| "thinking must be an object".to_owned())?;
        if !thinking.get("type").is_some_and(Value::is_string) {
            return Err("thinking.type is required".to_owned());
        }
        if let Some(budget) = thinking.get("budget_tokens") {
            if budget.as_u64().is_none_or(|budget| budget < 1024) {
                return Err("thinking.budget_tokens must be at least 1024".to_owned());
            }
        }
        if thinking.get("type").and_then(Value::as_str) == Some("enabled")
            && !thinking.contains_key("budget_tokens")
        {
            return Err("budget_tokens is required when thinking.type is enabled".to_owned());
        }
    }
    if let Some(output) = object.get("output_config") {
        let output = output
            .as_object()
            .ok_or_else(|| "output_config must be an object".to_owned())?;
        if let Some(effort) = output.get("effort") {
            if !effort.is_string() {
                return Err("output_config.effort must be a string".to_owned());
            }
        }
    }
    Ok(())
}

fn validate_cache_control(block: &Value) -> Result<(), String> {
    if let Some(cache) = block.get("cache_control") {
        if cache.get("type").and_then(Value::as_str) != Some("ephemeral") {
            return Err("cache_control.type must be ephemeral".to_owned());
        }
    }
    Ok(())
}

fn system_message(system: &Value) -> Result<Value, String> {
    let content = match system {
        Value::String(content) => content.clone().into(),
        Value::Array(blocks) => {
            let parts = blocks
                .iter()
                .map(content_part)
                .collect::<Result<Vec<_>, _>>()?;
            json!(parts)
        }
        _ => return Err("Invalid system prompt".to_owned()),
    };
    Ok(json!({"role": "system", "content": content}))
}

fn message_to_chat(message: &Value) -> Result<Vec<Value>, String> {
    let object = message.as_object().expect("validated message");
    let role = object["role"].as_str().expect("validated role");
    match object.get("content") {
        Some(Value::String(content)) => Ok(vec![json!({"role": role, "content": content})]),
        Some(Value::Array(blocks)) if role == "assistant" => assistant_message(blocks),
        Some(Value::Array(blocks)) if role == "system" => {
            let blocks = blocks
                .iter()
                .filter(|block| {
                    !matches!(
                        block.get("type").and_then(Value::as_str),
                        Some("tool_addition" | "tool_removal")
                    )
                })
                .collect::<Vec<_>>();
            if blocks.is_empty() {
                Ok(Vec::new())
            } else {
                Ok(vec![json!({
                    "role": "system",
                    "content": blocks.into_iter().map(content_part).collect::<Result<Vec<_>, _>>()?
                })])
            }
        }
        Some(Value::Array(blocks)) => user_message(blocks),
        _ => Err("Invalid message content".to_owned()),
    }
}

fn content_part(block: &Value) -> Result<Value, String> {
    let object = block
        .as_object()
        .ok_or_else(|| "Content block must be an object".to_owned())?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "Content block type is required".to_owned())?;
    validate_cache_control(block)?;
    let mut part = match kind {
        "text" => {
            let text = object
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "Text block requires text".to_owned())?;
            json!({"type": "text", "text": text})
        }
        "image" => {
            let source = object
                .get("source")
                .and_then(Value::as_object)
                .ok_or_else(|| "Image block requires a source".to_owned())?;
            let url = match source.get("type").and_then(Value::as_str) {
                Some("base64") => {
                    let media_type = source
                        .get("media_type")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Image base64 source requires media_type".to_owned())?;
                    let data = source
                        .get("data")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Image base64 source requires data".to_owned())?;
                    format!("data:{media_type};base64,{data}")
                }
                Some("url") => source
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Image URL source requires url".to_owned())?
                    .to_owned(),
                _ => return Err("Unsupported image source".to_owned()),
            };
            json!({"type": "image_url", "image_url": {"url": url}})
        }
        "document" => {
            let source = object
                .get("source")
                .and_then(Value::as_object)
                .ok_or_else(|| "Document block requires a source".to_owned())?;
            match source.get("type").and_then(Value::as_str) {
                Some("base64") => {
                    let media_type = source
                        .get("media_type")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Document base64 source requires media_type".to_owned())?;
                    let data = source
                        .get("data")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Document base64 source requires data".to_owned())?;
                    json!({"type": "file", "file": {"file_data": format!("data:{media_type};base64,{data}")}})
                }
                Some("text") => {
                    let data = source
                        .get("data")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "Document text source requires data".to_owned())?;
                    json!({"type": "text", "text": data})
                }
                Some(other) => {
                    return Err(format!(
                        "A document with a {other} source is not supported; send PDFs as base64 and text as a text source"
                    ));
                }
                None => return Err("Document source type is required".to_owned()),
            }
        }
        "tool_reference" => {
            let name = object
                .get("tool_name")
                .and_then(Value::as_str)
                .ok_or_else(|| "tool_reference requires tool_name".to_owned())?;
            json!({"type": "text", "text": format!("Tool loaded: {name}")})
        }
        _ => return Err(format!("A {kind} block is not allowed in this message")),
    };
    if object.contains_key("cache_control") {
        part["cache_control"] = json!({"type": "ephemeral"});
    }
    Ok(part)
}

fn assistant_message(blocks: &[Value]) -> Result<Vec<Value>, String> {
    let mut parts = Vec::new();
    let mut calls = Vec::new();
    let mut thought_signature = None;
    for block in blocks {
        let object = block
            .as_object()
            .ok_or_else(|| "Content block must be an object".to_owned())?;
        validate_cache_control(block)?;
        match object.get("type").and_then(Value::as_str) {
            Some("tool_use") => {
                let id = object
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "tool_use requires id".to_owned())?;
                let name = object
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "tool_use requires name".to_owned())?;
                let input = object.get("input").cloned().unwrap_or_else(|| json!({}));
                calls.push(ToolCall {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    arguments: serde_json::to_string(&input).map_err(|error| error.to_string())?,
                    thought_signature: None,
                });
            }
            Some("thinking") => {
                let thinking = object
                    .get("thinking")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "thinking block requires thinking".to_owned())?;
                let signature = object.get("signature").and_then(Value::as_str);
                if let Some(signature) =
                    signature.filter(|signature| signature.starts_with("gemini:"))
                {
                    thought_signature = Some(signature["gemini:".len()..].to_owned());
                } else if let Some(signature) = signature.filter(|signature| !signature.is_empty())
                {
                    parts.push(
                        json!({"type": "thinking", "thinking": thinking, "signature": signature}),
                    );
                }
            }
            Some("redacted_thinking") => {
                let data = object
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "redacted_thinking requires data".to_owned())?;
                parts.push(json!({"type": "redacted_thinking", "data": data}));
            }
            _ => parts.push(content_part(block)?),
        }
    }
    if let (Some(signature), Some(first)) = (thought_signature, calls.first_mut()) {
        first.thought_signature = Some(signature);
    }
    let plain = parts.iter().all(|part| {
        part.get("type").and_then(Value::as_str) == Some("text")
            && part.get("cache_control").is_none()
    });
    let content = if plain {
        let content = parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<String>();
        if content.is_empty() {
            Value::Null
        } else {
            json!(content)
        }
    } else {
        json!(parts)
    };
    let mut message = json!({"role": "assistant", "content": content});
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls.iter().map(tool_call_chat).collect::<Vec<_>>());
    }
    Ok(vec![message])
}

fn user_message(blocks: &[Value]) -> Result<Vec<Value>, String> {
    let mut tool_messages = Vec::new();
    let mut tool_media = Vec::new();
    let mut parts = Vec::new();
    for block in blocks {
        let object = block
            .as_object()
            .ok_or_else(|| "Content block must be an object".to_owned())?;
        validate_cache_control(block)?;
        if object.get("type").and_then(Value::as_str) != Some("tool_result") {
            parts.push(content_part(block)?);
            continue;
        }
        let tool_use_id = object
            .get("tool_use_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "tool_result requires tool_use_id".to_owned())?;
        let result = object.get("content").cloned().unwrap_or_else(|| json!(""));
        let (content, media) = match result {
            Value::String(content) => (json!(content), Vec::new()),
            Value::Array(result_blocks) => {
                let parts = result_blocks
                    .iter()
                    .map(content_part)
                    .collect::<Result<Vec<_>, _>>()?;
                let text = parts
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                    .cloned()
                    .collect::<Vec<_>>();
                let media = parts
                    .into_iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) != Some("text"))
                    .collect::<Vec<_>>();
                if text.is_empty() {
                    (json!(""), media)
                } else {
                    (json!(text), media)
                }
            }
            _ => return Err("tool_result content must be a string or array".to_owned()),
        };
        let mut tool_message =
            json!({"role": "tool", "tool_call_id": tool_use_id, "content": content});
        if object.contains_key("cache_control") {
            tool_message["cache_control"] = json!({"type": "ephemeral"});
        }
        tool_messages.push(tool_message);
        tool_media.extend(media);
    }
    let mut user_parts = tool_media;
    user_parts.extend(parts);
    if !user_parts.is_empty() {
        tool_messages.push(json!({"role": "user", "content": user_parts}));
    }
    Ok(tool_messages)
}

fn translate_tools(object: &Map<String, Value>) -> Result<Vec<Value>, String> {
    let mut listed: Vec<(String, Value)> = Vec::new();
    if let Some(tools) = object.get("tools").and_then(Value::as_array) {
        for tool in tools {
            let tool = tool.as_object().expect("validated tool");
            if tool
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind != "custom")
            {
                return Err(format!(
                    "Input tag '{}' found using 'type' does not match any of the expected tags: 'custom'",
                    tool["type"].as_str().expect("validated type")
                ));
            }
            upsert_tool(
                &mut listed,
                tool["name"].as_str().expect("validated name").to_owned(),
                Value::Object(tool.clone()),
            );
        }
    }
    if let Some(messages) = object.get("messages").and_then(Value::as_array) {
        for message in messages {
            let Some(blocks) = message.get("content").and_then(Value::as_array) else {
                continue;
            };
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("tool_addition") {
                    continue;
                }
                let tool = block
                    .get("tool")
                    .and_then(Value::as_object)
                    .ok_or_else(|| "tool_addition requires tool".to_owned())?;
                if tool.get("type").and_then(Value::as_str) == Some("tool_definition") {
                    let definition = tool
                        .get("definition")
                        .and_then(Value::as_object)
                        .ok_or_else(|| "tool_addition requires definition".to_owned())?;
                    if definition
                        .get("name")
                        .and_then(Value::as_str)
                        .is_none_or(|name| name.is_empty())
                    {
                        return Err("tool_addition definition requires a name".to_owned());
                    }
                    upsert_tool(
                        &mut listed,
                        definition["name"].as_str().expect("validated").to_owned(),
                        Value::Object(definition.clone()),
                    );
                }
            }
        }
    }
    Ok(listed
        .into_iter()
        .map(|(_, tool)| {
            let mut function = Map::new();
            function.insert("name".to_owned(), tool["name"].clone());
            if let Some(description) = tool.get("description").filter(|value| !value.is_null()) {
                function.insert("description".to_owned(), description.clone());
            }
            function.insert(
                "parameters".to_owned(),
                tool.get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object"})),
            );
            json!({"type": "function", "function": function})
        })
        .collect())
}

fn upsert_tool(tools: &mut Vec<(String, Value)>, name: String, tool: Value) {
    if let Some((_, current)) = tools.iter_mut().find(|(current, _)| current == &name) {
        *current = tool;
    } else {
        tools.push((name, tool));
    }
}

fn reasoning_effort(object: &Map<String, Value>) -> Option<&'static str> {
    let thinking = object.get("thinking")?.as_object()?;
    match thinking.get("type").and_then(Value::as_str) {
        Some("disabled") => Some("none"),
        Some("enabled") => {
            let budget = thinking
                .get("budget_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Some(if budget <= 1024 {
                "low"
            } else if budget <= 2048 {
                "medium"
            } else if budget <= 4096 {
                "high"
            } else {
                "xhigh"
            })
        }
        _ => object
            .get("output_config")
            .and_then(|output| output.get("effort"))
            .and_then(Value::as_str)
            .and_then(|effort| match effort {
                "low" => Some("low"),
                "medium" => Some("medium"),
                "high" => Some("high"),
                "xhigh" => Some("xhigh"),
                "max" => Some("max"),
                _ => None,
            }),
    }
}

fn translate_tool_choice(choice: &Value, chat: &mut Map<String, Value>) -> Result<(), String> {
    let choice = choice
        .as_object()
        .ok_or_else(|| "tool_choice must be an object".to_owned())?;
    let kind = choice["type"].as_str().expect("validated tool choice");
    if choice
        .get("disable_parallel_tool_use")
        .and_then(Value::as_bool)
        == Some(true)
    {
        chat.insert("parallel_tool_calls".to_owned(), json!(false));
    }
    match kind {
        "any" => {
            chat.insert("tool_choice".to_owned(), json!("required"));
        }
        "tool" => {
            let name = choice["name"].as_str().expect("validated tool name");
            chat.insert(
                "tool_choice".to_owned(),
                json!({"type": "function", "function": {"name": name}}),
            );
        }
        "none" => {
            chat.insert("tool_choice".to_owned(), json!("none"));
        }
        _ => {
            chat.insert("tool_choice".to_owned(), json!("auto"));
        }
    }
    Ok(())
}

#[derive(Clone, Default)]
struct ToolCall {
    id: String,
    name: String,
    arguments: String,
    thought_signature: Option<String>,
}

fn tool_call_chat(call: &ToolCall) -> Value {
    let mut function = json!({"name": call.name, "arguments": call.arguments});
    if let Some(signature) = &call.thought_signature {
        function["thought_signature"] = json!(signature);
    }
    json!({"id": call.id, "type": "function", "function": function})
}

async fn json_response(response: Response, model_used: String, requested_model: &str) -> Response {
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return response_error(parts, StatusCode::BAD_GATEWAY, INVALID_CHAT_RESPONSE);
        }
    };
    let value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => {
            return response_error(parts, StatusCode::BAD_GATEWAY, INVALID_CHAT_RESPONSE);
        }
    };
    if let Some(message) = chat_choice_error(&value) {
        return response_error(parts, StatusCode::BAD_GATEWAY, message);
    }
    let usage = match text::validate_chat_response(&value) {
        Ok(usage) => usage,
        Err(message) if message == CONTENT_POLICY => {
            return response_error(parts, StatusCode::UNPROCESSABLE_ENTITY, message);
        }
        Err(_) => {
            return response_error(parts, StatusCode::BAD_GATEWAY, INVALID_CHAT_RESPONSE);
        }
    };
    let translated = match chat_to_messages_response(&value, &usage, requested_model) {
        Ok(translated) => translated,
        Err(message) => return response_error(parts, StatusCode::BAD_GATEWAY, message),
    };
    text::add_usage_headers(&mut parts.headers, &model_used, &usage, value.get("usage"));
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    let body = match serde_json::to_vec(&translated) {
        Ok(body) => body,
        Err(error) => {
            return response_error(parts, StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    };
    Response::from_parts(parts, Body::from(body))
}

fn chat_choice_error(value: &Value) -> Option<String> {
    for choice in value.get("choices")?.as_array()? {
        if choice.get("finish_reason").and_then(Value::as_str) == Some("error")
            || choice.get("error").is_some_and(error_present)
        {
            return Some(error_message(
                choice.get("error"),
                "Chat Completions provider failed to complete the response",
            ));
        }
    }
    None
}

fn error_present(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn error_message(value: Option<&Value>, fallback: &str) -> String {
    let Some(value) = value else {
        return fallback.to_owned();
    };
    if let Some(message) = value
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
    {
        return message.to_owned();
    }
    if let Some(message) = value.as_str().filter(|message| !message.trim().is_empty()) {
        return message.to_owned();
    }
    if let Some(nested) = value.get("error") {
        return error_message(Some(nested), fallback);
    }
    fallback.to_owned()
}

fn chat_to_messages_response(
    completion: &Value,
    usage: &Usage,
    requested_model: &str,
) -> Result<Value, String> {
    let choice = completion
        .pointer("/choices/0")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let message = choice
        .get("message")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let calls = message
        .get("tool_calls")
        .and_then(Value::as_array)
        .map(|calls| {
            calls
                .iter()
                .map(|call| ToolCall {
                    id: call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    name: call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    arguments: call
                        .pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    thought_signature: call
                        .pointer("/function/thought_signature")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut content = Vec::new();
    if let Some(blocks) = message.get("content_blocks").and_then(Value::as_array) {
        let thinking = blocks
            .iter()
            .filter(|block| {
                matches!(
                    block.get("type").and_then(Value::as_str),
                    Some("thinking" | "redacted_thinking")
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        if !thinking.is_empty() {
            content.extend(thinking);
        }
    }
    if content.is_empty() {
        if let Some(reasoning) = message.get("reasoning_content").and_then(Value::as_str) {
            if !reasoning.is_empty() {
                content.push(json!({"type": "thinking", "thinking": reasoning, "signature": ""}));
            }
        }
    }
    for key in ["content", "refusal"] {
        if let Some(value) = message.get(key).and_then(Value::as_str) {
            if !value.is_empty() {
                content.push(json!({"type": "text", "text": value}));
            }
        }
    }
    if let Some(signature) = calls
        .iter()
        .find_map(|call| call.thought_signature.as_ref())
    {
        content.push(
            json!({"type": "thinking", "thinking": "", "signature": format!("gemini:{signature}")}),
        );
    }
    let finish_reason = choice.get("finish_reason").and_then(Value::as_str);
    let tool_uses = tool_use_blocks(&calls, finish_reason == Some("length"))?;
    let has_tool_use = !tool_uses.is_empty();
    content.extend(tool_uses);
    Ok(json!({
        "id": completion.get("id").and_then(Value::as_str).unwrap_or_default(),
        "type": "message",
        "role": "assistant",
        "model": requested_model,
        "content": content,
        "stop_reason": stop_reason(finish_reason, has_tool_use),
        "stop_sequence": null,
        "usage": messages_usage(usage),
    }))
}

fn tool_use_blocks(calls: &[ToolCall], truncated: bool) -> Result<Vec<Value>, String> {
    let mut blocks = Vec::new();
    for call in calls {
        if truncated && call.arguments.is_empty() {
            continue;
        }
        let input = if call.arguments.is_empty() {
            json!({})
        } else {
            match serde_json::from_str(&call.arguments) {
                Ok(input) => input,
                Err(_) if truncated => continue,
                Err(_) => return Err(INVALID_TOOL_ARGUMENTS.to_owned()),
            }
        };
        blocks.push(json!({"type": "tool_use", "id": call.id, "name": call.name, "input": input}));
    }
    Ok(blocks)
}

fn stop_reason(finish_reason: Option<&str>, has_tool_use: bool) -> &'static str {
    match finish_reason {
        Some("length") => "max_tokens",
        _ if has_tool_use => "tool_use",
        Some("content_filter") => "refusal",
        _ => "end_turn",
    }
}

fn messages_usage(usage: &Usage) -> Value {
    json!({
        "input_tokens": usage_sum(usage, &[UsageType::PromptTextTokens, UsageType::PromptAudioTokens, UsageType::PromptImageTokens, UsageType::PromptVideoTokens]),
        "output_tokens": usage_sum(usage, &[UsageType::CompletionTextTokens, UsageType::CompletionReasoningTokens, UsageType::CompletionAudioTokens, UsageType::CompletionImageTokens]),
        "cache_read_input_tokens": usage_sum(usage, &[UsageType::PromptCachedTokens]),
        "cache_creation_input_tokens": usage_sum(usage, &[UsageType::PromptCacheWriteTokens]),
    })
}

fn usage_sum(usage: &Usage, kinds: &[UsageType]) -> i64 {
    kinds
        .iter()
        .filter_map(|kind| usage.get(*kind))
        .fold(Decimal::ZERO, |sum, value| sum + value)
        .trunc()
        .to_string()
        .parse()
        .unwrap_or(0)
}

async fn upstream_error(response: Response) -> Response {
    let status = response.status();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, MAX_RESPONSE_BYTES).await.unwrap_or_default();
    let message = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| {
            value
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| String::from_utf8_lossy(&bytes).into_owned());
    response_error(
        parts,
        status,
        if message.is_empty() {
            "Upstream request failed"
        } else {
            &message
        },
    )
}

fn response_error(parts: Parts, status: StatusCode, message: impl Into<String>) -> Response {
    let mut response = messages_error(status, message);
    *response.headers_mut() = parts.headers;
    response.headers_mut().remove(header::CONTENT_LENGTH);
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

fn messages_error(status: StatusCode, message: impl Into<String>) -> Response {
    let message = message.into();
    let error_type = match status.as_u16() {
        400 => "invalid_request_error",
        401 => "authentication_error",
        402 => "billing_error",
        403 => "permission_error",
        404 => "not_found_error",
        413 => "request_too_large",
        429 => "rate_limit_error",
        503 | 529 => "overloaded_error",
        504 => "timeout_error",
        status if status >= 500 => "api_error",
        _ => "invalid_request_error",
    };
    let mut response = (
        status,
        Json(json!({"type": "error", "error": {"type": error_type, "message": message}})),
    )
        .into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

fn stream_response(response: Response, model_used: String, requested_model: String) -> Response {
    let (mut parts, body) = response.into_parts();
    let is_stream = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/event-stream"));
    if !is_stream {
        return response_error(
            parts,
            StatusCode::BAD_GATEWAY,
            "Provider returned a non-SSE response",
        );
    }
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    parts
        .headers
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(value) = HeaderValue::from_str(&model_used) {
        parts.headers.insert("x-model-used", value);
    }
    let output = stream! {
        let mut translator = MessageStream::new(requested_model);
        yield Ok::<Bytes, std::io::Error>(Bytes::from(translator.message_start()));
        let mut pending = Vec::new();
        let mut upstream = body.into_data_stream();
        let mut ended = false;
        while !ended {
            match upstream.next().await {
                Some(Ok(chunk)) => pending.extend_from_slice(&chunk),
                Some(Err(error)) => {
                    yield Ok(Bytes::from(stream_error_event(&error.to_string())));
                    return;
                }
                None => ended = true,
            }
            while let Some(event) = text::take_event(&mut pending) {
                if event.len() > MAX_EVENT_BYTES {
                    yield Ok(Bytes::from(stream_error_event("Provider stream event is too large")));
                    return;
                }
                match translator.feed(&event) {
                    Ok(events) => {
                        for event in events {
                            yield Ok(Bytes::from(event));
                        }
                    }
                    Err(message) => {
                        yield Ok(Bytes::from(stream_error_event(&message)));
                        return;
                    }
                }
            }
            if !ended && pending.len() > MAX_EVENT_BYTES {
                yield Ok(Bytes::from(stream_error_event("Provider stream event is too large")));
                return;
            }
        }
        if !pending.is_empty() {
            let event = std::mem::take(&mut pending);
            match translator.feed(&event) {
                Ok(events) => {
                    for event in events {
                        yield Ok(Bytes::from(event));
                    }
                }
                Err(message) => {
                    yield Ok(Bytes::from(stream_error_event(&message)));
                    return;
                }
            }
        }
        match translator.finish() {
            Ok(events) => {
                for event in events {
                    yield Ok(Bytes::from(event));
                }
            }
            Err(message) => yield Ok(Bytes::from(stream_error_event(&message))),
        }
    };
    Response::from_parts(parts, Body::from_stream(output))
}

struct MessageStream {
    model: String,
    block_index: i64,
    open_block: Option<String>,
    last_usage: Option<Value>,
    finish_reason: Option<String>,
    content_filtered: bool,
    tool_calls: BTreeMap<usize, ToolCall>,
    ended: bool,
}

impl MessageStream {
    fn new(model: String) -> Self {
        Self {
            model,
            block_index: -1,
            open_block: None,
            last_usage: None,
            finish_reason: None,
            content_filtered: false,
            tool_calls: BTreeMap::new(),
            ended: false,
        }
    }

    fn message_start(&self) -> Vec<u8> {
        stream_event(
            "message_start",
            json!({"message": {
                "id": format!("msg_{}", Uuid::new_v4().simple()),
                "type": "message",
                "role": "assistant",
                "model": self.model.clone(),
                "content": [],
                "stop_reason": null,
                "stop_sequence": null,
                "usage": {"input_tokens": 0, "output_tokens": 0}
            }}),
        )
    }

    fn feed(&mut self, event: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        if self.ended {
            return Ok(Vec::new());
        }
        let data = text::sse_data(event);
        if data.trim() == "[DONE]" {
            return self.complete();
        }
        let Ok(chunk) = serde_json::from_str::<Value>(&data) else {
            return Ok(Vec::new());
        };
        let Some(object) = chunk.as_object() else {
            return Ok(Vec::new());
        };
        if object.get("error").is_some_and(error_present) {
            return Err(error_message(object.get("error"), "Provider stream failed"));
        }
        if let Some(message) = chat_choice_error(&chunk) {
            return Err(message);
        }
        if let Some(usage) = object.get("usage") {
            let metadata_only = usage.is_object()
                && !["prompt_tokens", "completion_tokens", "total_tokens"]
                    .iter()
                    .any(|key| usage.get(*key).is_some());
            if !metadata_only && !usage.is_null() {
                self.last_usage = Some(usage.clone());
            }
        }
        let Some(choice) = object
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
        else {
            return Ok(Vec::new());
        };
        if let Some(finish) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(finish.to_owned());
            if finish == "content_filter" {
                self.content_filtered = true;
            }
        }
        let delta = choice
            .get("delta")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut events = Vec::new();
        let reasoning = delta
            .get("reasoning_content")
            .and_then(Value::as_str)
            .or_else(|| delta.get("reasoning").and_then(Value::as_str));
        if let Some(reasoning) = reasoning.filter(|reasoning| !reasoning.is_empty()) {
            events.extend(
                self.thinking_delta(json!({"type": "thinking_delta", "thinking": reasoning})),
            );
        }
        if let Some(blocks) = delta.get("content_blocks").and_then(Value::as_array) {
            for block in blocks {
                if let Some(thinking) = block.pointer("/delta/thinking").and_then(Value::as_str) {
                    events.extend(
                        self.thinking_delta(
                            json!({"type": "thinking_delta", "thinking": thinking}),
                        ),
                    );
                }
                if let Some(signature) = block.pointer("/delta/signature").and_then(Value::as_str) {
                    events.extend(self.thinking_delta(
                        json!({"type": "signature_delta", "signature": signature}),
                    ));
                }
            }
        }
        for key in ["content", "refusal"] {
            if let Some(content) = delta
                .get(key)
                .and_then(Value::as_str)
                .filter(|content| !content.is_empty())
            {
                events.extend(self.text_delta(content));
            }
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let index = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(self.tool_calls.len() as u64) as usize;
                let existing = self.tool_calls.entry(index).or_insert_with(|| ToolCall {
                    id: call
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("toolu_{index}")),
                    ..Default::default()
                });
                if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                    existing.name.push_str(name);
                }
                if let Some(arguments) = call.pointer("/function/arguments").and_then(Value::as_str)
                {
                    existing.arguments.push_str(arguments);
                }
                if existing.thought_signature.is_none() {
                    existing.thought_signature = call
                        .pointer("/function/thought_signature")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
            }
        }
        Ok(events)
    }

    fn complete(&mut self) -> Result<Vec<Vec<u8>>, String> {
        let Some(usage) = self
            .last_usage
            .as_ref()
            .filter(|usage| text::valid_usage_value(usage))
        else {
            if self.content_filtered {
                return Err(CONTENT_POLICY.to_owned());
            }
            return Err("Provider returned no usage".to_owned());
        };
        let openai: OpenAIUsage = serde_json::from_value(usage.clone())
            .map_err(|_| "Provider returned no usage".to_owned())?;
        let normalized = openai_usage_to_usage(&openai);
        let mut events = self.close_block();
        let signature = self
            .tool_calls
            .values()
            .find_map(|call| call.thought_signature.clone());
        if let Some(signature) = signature {
            events.extend(self.thinking_delta(
                json!({"type": "signature_delta", "signature": format!("gemini:{signature}")}),
            ));
            events.extend(self.close_block());
        }
        let tool_uses = tool_use_blocks(
            &self.tool_calls.values().cloned().collect::<Vec<_>>(),
            self.finish_reason.as_deref() == Some("length"),
        )?;
        for block in &tool_uses {
            events.extend(self.start_block(json!({
                "type": "tool_use",
                "id": block["id"],
                "name": block["name"],
                "input": {}
            })));
            events.push(stream_event(
                "content_block_delta",
                json!({"index": self.block_index, "delta": {"type": "input_json_delta", "partial_json": serde_json::to_string(&block["input"]).map_err(|error| error.to_string())?}}),
            ));
            events.extend(self.close_block());
        }
        let has_tool_use = !tool_uses.is_empty();
        events.push(stream_event(
            "message_delta",
            json!({
                "delta": {
                    "stop_reason": stop_reason(self.finish_reason.as_deref(), has_tool_use),
                    "stop_sequence": null
                },
                "usage": messages_usage(&normalized)
            }),
        ));
        events.push(stream_event("message_stop", json!({})));
        self.ended = true;
        Ok(events)
    }

    fn finish(&self) -> Result<Vec<Vec<u8>>, String> {
        if self.ended {
            Ok(Vec::new())
        } else {
            Err("Provider stream ended before completion".to_owned())
        }
    }

    fn start_block(&mut self, block: Value) -> Vec<Vec<u8>> {
        let mut events = self.close_block();
        self.block_index += 1;
        self.open_block = block.get("type").and_then(Value::as_str).map(str::to_owned);
        events.push(stream_event(
            "content_block_start",
            json!({"index": self.block_index, "content_block": block}),
        ));
        events
    }

    fn close_block(&mut self) -> Vec<Vec<u8>> {
        if self.open_block.is_some() {
            self.open_block = None;
            vec![stream_event(
                "content_block_stop",
                json!({"index": self.block_index}),
            )]
        } else {
            Vec::new()
        }
    }

    fn thinking_delta(&mut self, delta: Value) -> Vec<Vec<u8>> {
        let mut events = Vec::new();
        if self.open_block.as_deref() != Some("thinking") {
            events.extend(
                self.start_block(json!({"type": "thinking", "thinking": "", "signature": ""})),
            );
            self.open_block = Some("thinking".to_owned());
        }
        events.push(stream_event(
            "content_block_delta",
            json!({"index": self.block_index, "delta": delta}),
        ));
        events
    }

    fn text_delta(&mut self, content: &str) -> Vec<Vec<u8>> {
        let mut events = Vec::new();
        if self.open_block.as_deref() != Some("text") {
            events.extend(self.start_block(json!({"type": "text", "text": ""})));
            self.open_block = Some("text".to_owned());
        }
        events.push(stream_event(
            "content_block_delta",
            json!({"index": self.block_index, "delta": {"type": "text_delta", "text": content}}),
        ));
        events
    }
}

fn stream_event(name: &str, data: Value) -> Vec<u8> {
    let mut object = data.as_object().cloned().unwrap_or_default();
    object.insert("type".to_owned(), json!(name));
    format!("event: {name}\ndata: {}\n\n", Value::Object(object)).into_bytes()
}

fn stream_error_event(message: &str) -> Vec<u8> {
    stream_event(
        "error",
        json!({"error": {"type": "api_error", "message": message}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_basic_messages_request() {
        let request = json!({
            "model": "gpt-5-nano",
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "hello"}],
            "system": "be brief",
            "temperature": 0.2
        });
        let translation = translate_request(&request).expect("translation");
        assert_eq!(translation.body["max_tokens"], 16);
        assert_eq!(translation.body["messages"][0]["role"], "system");
        assert_eq!(translation.body["messages"][1]["content"], "hello");
    }

    #[test]
    fn converts_chat_usage_to_messages_usage() {
        let usage: Usage = serde_json::from_value(json!({
            "promptTextTokens": 2,
            "promptCachedTokens": 1,
            "promptCacheWriteTokens": 1,
            "completionTextTokens": 3,
            "completionReasoningTokens": 1
        }))
        .expect("usage");
        assert_eq!(
            messages_usage(&usage),
            json!({"input_tokens": 2, "output_tokens": 4, "cache_read_input_tokens": 1, "cache_creation_input_tokens": 1})
        );
    }
}
