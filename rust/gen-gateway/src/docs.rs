use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use crate::{
    adapters::{request_from_axum, AdapterRequest, ProviderAdapter},
    llms_full,
    middleware::request_origin,
    static_routes, AppState,
};

const CACHE_CONTROL: &str = "public, max-age=3600";
const DISCOVERY_LINKS: &str = "</openapi.json>; rel=\"service-desc\", </docs/llm.txt>; rel=\"service-doc\", </.well-known/api-catalog>; rel=\"api-catalog\", </.well-known/ai-catalog.json>; rel=\"describedby\"";
const CLI_SKILL: &str = include_str!("../assets/llms-full/cli/SKILL.md");
const CLI_TASKS: &str = include_str!("../assets/llms-full/cli/TASKS.md");
const DOCS_LOGO: &[u8] = include_bytes!("../assets/docs-logo.svg");
const DOCS_MARK: &[u8] = include_bytes!("../assets/docs-mark.svg");

/// Serve the Gen schema, merging only explicitly injected Enter/Media
/// adapters. The default app keeps the self-contained local snapshot.
pub async fn openapi(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let yaml = query_format(&request).as_deref() == Some("yaml");
    merged_openapi_response(&state, &origin, yaml).await
}

/// Keep the legacy Scalar URL working. When an upstream is configured it is
/// used for compatibility; if it is unavailable the same local snapshot is
/// served. New clients should use `/openapi.json`.
pub async fn legacy_openapi(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let yaml = query_format(&request).as_deref() == Some("yaml");
    if state.merge_schema {
        return merged_openapi_response(&state, &origin, yaml).await;
    }
    // Remote Enter/Media schema merging is intentionally not performed. The
    // legacy compatibility adapter is restricted to an explicit loopback
    // upstream, which is also what native integration tests use.
    if !state.gen_upstream.is_loopback() {
        return local_openapi_response(&origin, yaml);
    }
    let adapter_request = match request_from_axum(request, 1024 * 1024).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    match state.gen_adapter.send(adapter_request).await {
        Ok(response) if !(502..=504).contains(&response.status) => response.into_response(),
        _ => local_openapi_response(&origin, yaml),
    }
}

pub async fn openapi_alias(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let yaml = query_format(&request).as_deref() == Some("yaml");
    merged_openapi_response(&state, &origin, yaml).await
}

async fn merged_openapi_response(state: &AppState, origin: &str, yaml: bool) -> Response {
    let mut value = local_openapi_snapshot(origin);
    if state.merge_schema {
        let enter = merge_remote_schema(
            &mut value,
            state.enter_adapter.as_ref(),
            "/api/docs/open-api/generate-schema",
        )
        .await;
        let media = if let Some(adapter) = &state.media_schema_adapter {
            merge_remote_schema(&mut value, adapter.as_ref(), "/openapi.json").await
        } else {
            false
        };
        value["x-schema-sources"] = json!({"gen": true, "enter": enter, "media": media});
    }
    schema_response(value, yaml)
}

async fn merge_remote_schema(base: &mut Value, adapter: &dyn ProviderAdapter, path: &str) -> bool {
    let request = AdapterRequest::new("GET", path).with_header("accept", "application/json");
    let Ok(response) = adapter.send(request).await else {
        return false;
    };
    if !(200..300).contains(&response.status) {
        return false;
    }
    let Ok(schema) = serde_json::from_slice::<Value>(&response.body) else {
        return false;
    };
    merge_schema(base, schema)
}

fn merge_schema(base: &mut Value, schema: Value) -> bool {
    let Some(paths) = schema.get("paths").and_then(Value::as_object).cloned() else {
        return false;
    };
    let has_operations = !paths.is_empty();
    let base_paths = base
        .get_mut("paths")
        .and_then(Value::as_object_mut)
        .expect("local OpenAPI paths");
    for (path, item) in paths {
        let Some(item) = item.as_object() else {
            continue;
        };
        let base_item = base_paths
            .entry(path)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("OpenAPI path item");
        for (method, operation) in item {
            base_item
                .entry(method.clone())
                .or_insert_with(|| operation.clone());
        }
    }
    if let Some(schemas) = schema
        .pointer("/components/schemas")
        .and_then(Value::as_object)
    {
        if let Some(base_schemas) = base
            .pointer_mut("/components/schemas")
            .and_then(Value::as_object_mut)
        {
            for (name, schema) in schemas {
                base_schemas
                    .entry(name.clone())
                    .or_insert_with(|| schema.clone());
            }
        }
    }
    has_operations
}

fn local_openapi_response(origin: &str, yaml: bool) -> Response {
    schema_response(local_openapi_snapshot(origin), yaml)
}

fn schema_response(value: Value, yaml: bool) -> Response {
    if yaml {
        let body = serde_json::to_vec_pretty(&value).unwrap_or_else(|_| b"{}".to_vec());
        let mut response = Response::new(Body::from(body));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/yaml; charset=utf-8"),
        );
        response
    } else {
        Json(value).into_response()
    }
}

fn query_format(request: &Request) -> Option<String> {
    request.uri().query().and_then(|query| {
        url::form_urlencoded::parse(query.as_bytes())
            .find_map(|(key, value)| (key.as_ref() == "format").then(|| value.into_owned()))
    })
}

pub async fn docs_page(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let path = request.uri().path().to_owned();
    let Some(markdown) = llms_full::docs_page_markdown(&path) else {
        return crate::proxy::not_found();
    };
    let accept = request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let mut response = if static_routes::accepts_markdown(accept) {
        let mut response = Response::new(Body::from(markdown));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/markdown; charset=utf-8"),
        );
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=3600"),
        );
        response
    } else {
        let mut response = Response::new(Body::from(docs_html(&origin, &path)));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=UTF-8"),
        );
        response
    };
    response
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept"));
    response
        .headers_mut()
        .insert(header::LINK, HeaderValue::from_static(DISCOVERY_LINKS));
    response
}

pub async fn guides_redirect() -> Response {
    redirect("/docs")
}

pub async fn guide_redirect(Path(id): Path<String>) -> Response {
    let tag = match id.as_str() {
        "byop" => "pollinations-pay",
        "models" | "community-models" => "publish-a-model",
        "agents" | "community-agents" => "publish-an-agent",
        "cli" => "cli",
        "mcp" => "mcp-servers",
        _ => {
            let mut response = Response::new(Body::from("Guide not found"));
            *response.status_mut() = StatusCode::NOT_FOUND;
            return response;
        }
    };
    redirect(&format!("/docs/tag/{tag}"))
}

fn redirect(location: &str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
    response.headers_mut().insert(
        header::LOCATION,
        HeaderValue::from_str(location).expect("static docs redirect"),
    );
    response
}

pub async fn docs_asset(request: Request) -> Response {
    let asset = request.uri().path().rsplit('/').next().unwrap_or_default();
    let (body, content_type): (&[u8], &str) = match asset {
        "polli-skill.md" => (CLI_SKILL.as_bytes(), "text/markdown; charset=utf-8"),
        "polli-tasks.md" => (CLI_TASKS.as_bytes(), "text/plain; charset=utf-8"),
        "logo.svg" => (DOCS_LOGO, "image/svg+xml"),
        "mark.svg" => (DOCS_MARK, "image/svg+xml"),
        _ => return crate::proxy::not_found(),
    };
    let mut response = Response::new(Body::from(bytes::Bytes::from_static(body)));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

fn docs_html(origin: &str, path: &str) -> String {
    let title = if path == "/docs" {
        "Pollinations API Docs".to_owned()
    } else {
        format!(
            "Pollinations Docs: {}",
            path.rsplit('/').next().unwrap_or("Docs")
        )
    };
    format!(
        "<!doctype html><html class=\"dark\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title></head><body><main id=\"docs-text\"><img src=\"/docs/logo.svg\" alt=\"Pollinations\" width=\"240\"><h1>{title}</h1><p><a href=\"{origin}/docs/llm.txt\">Agent guide</a></p><a href=\"{origin}/openapi.json\">OpenAPI schema</a></main><div id=\"app\"></div><script>window.pollinationsDocsConfiguration={{sources:[{{url:\"/docs/open-api/generate-schema\",title:\"API\"}}],hideDarkModeToggle:false,darkMode:true}};</script></body></html>"
    )
}

fn local_openapi_snapshot(origin: &str) -> Value {
    let mut paths = Map::new();

    for path in ["/v1/chat/completions", "/v1/responses", "/v1/messages"] {
        insert(
            &mut paths,
            path,
            "post",
            json_operation("Text", "Generate text", Some(chat_request_schema()), true),
        );
    }
    for (path, method, tag, summary) in [
        ("/text", "post", "Text", "Generate text from messages"),
        ("/text/{prompt}", "get", "Text", "Generate simple text"),
        ("/alpha/decisions", "post", "Text", "Create Decision"),
        ("/v1/systemone", "post", "Text", "Create Decision"),
        ("/v1/embeddings", "post", "Embeddings", "Create Embeddings"),
        ("/v1/moderations", "post", "Safety", "Create Moderation"),
    ] {
        let schema = match path {
            "/v1/embeddings" => Some(embedding_request_schema()),
            _ => None,
        };
        insert(
            &mut paths,
            path,
            method,
            json_operation(tag, summary, schema, false),
        );
    }

    for (path, method, tag) in [
        ("/image/{prompt}", "get", "Image"),
        ("/video/{prompt}", "get", "Video"),
        ("/3d/{prompt}", "get", "3D"),
        ("/3d/{prompt}", "post", "3D"),
        ("/audio/{text}", "get", "Audio"),
        ("/v1/images/generations", "post", "Image"),
        ("/v1/audio/speech", "post", "Audio"),
        ("/v1/audio/voice-changer", "post", "Audio"),
        ("/v1/audio/voice-isolator", "post", "Audio"),
        ("/alpha/audio/stem-separation", "post", "Audio"),
    ] {
        let mut operation = media_operation(tag, "Generate media");
        if path == "/v1/images/generations" {
            operation["requestBody"] = json!({
                "required": true,
                "content": {"application/json": {"schema": image_request_schema()}}
            });
        } else if path == "/v1/audio/speech" {
            operation["requestBody"] = json!({
                "required": true,
                "content": {"application/json": {"schema": speech_request_schema()}}
            });
        }
        insert(&mut paths, path, method, operation);
    }
    insert(
        &mut paths,
        "/v1/images/edits",
        "post",
        image_edit_operation(),
    );
    for path in [
        "/v1/audio/transcriptions",
        "/v1/audio/speech/with-timestamps",
    ] {
        insert(
            &mut paths,
            path,
            "post",
            json_operation(
                "Audio",
                "Generate audio",
                Some(json!({"type": "object"})),
                false,
            ),
        );
    }

    for path in [
        "/models",
        "/v1/models",
        "/text/models",
        "/image/models",
        "/video/models",
        "/audio/models",
        "/embeddings/models",
        "/3d/models",
    ] {
        insert(
            &mut paths,
            path,
            "get",
            model_list_operation(path == "/v1/models"),
        );
    }
    let mut missing_model = json_operation("Models", "Retrieve Model", None, false);
    missing_model["responses"]["404"] = json!({
        "description": "Model not found",
        "content": {"application/json": {"schema": error_schema()}}
    });
    insert(&mut paths, "/v1/models/{model}", "get", missing_model);
    let mut status = json_operation("Models", "Model status", None, false);
    status["parameters"] = json!([
        {"name": "traffic", "in": "query", "schema": {"type": "boolean"}},
        {"name": "minutes", "in": "query", "schema": {"type": "integer"}}
    ]);
    insert(&mut paths, "/models/status", "get", status);

    for (path, method) in [
        ("/models/stats", "get"),
        ("/stats/{pipe}", "get"),
        ("/quests/catalog", "get"),
        ("/mcp", "get"),
        ("/mcp/{serverId}", "post"),
        ("/v1/jobs/{id}", "get"),
        ("/v1/jobs/{id}/result", "get"),
        ("/realtime", "get"),
        ("/v1/realtime", "get"),
    ] {
        insert(
            &mut paths,
            path,
            method,
            json_operation("API", "Pollinations API operation", None, false),
        );
    }
    for (path, method) in [
        ("/alpha/e2b/pricing", "get"),
        ("/alpha/e2b/sandboxes", "post"),
        ("/alpha/e2b/v2/sandboxes", "post"),
        ("/alpha/e2b/v2/sandboxes", "get"),
        ("/alpha/e2b/sandboxes/{id}", "get"),
        ("/alpha/e2b/sandboxes/{id}", "delete"),
        ("/alpha/e2b/sandboxes/{id}/metrics", "get"),
        ("/alpha/e2b/sandboxes/{id}/logs", "get"),
        ("/alpha/e2b/sandboxes/{id}/pause", "post"),
        ("/alpha/e2b/sandboxes/{id}/network", "put"),
        ("/alpha/e2b/sandboxes/{id}/timeout", "post"),
        ("/alpha/e2b/sandboxes/{id}/connect", "post"),
        ("/alpha/e2b/v2/sandboxes/{id}/connect", "post"),
        ("/alpha/e2b/sandboxes/{id}/ports/{port}", "put"),
        ("/alpha/e2b/sandboxes/{id}/ports/{port}", "delete"),
    ] {
        let mut operation = json_operation("Sandboxes API", "E2B sandbox operation", None, false);
        operation["description"] = json!("See https://docs.e2b.dev/api-reference/sandboxes/");
        if path == "/alpha/e2b/pricing" {
            operation["security"] = json!([]);
        }
        if path == "/alpha/e2b/sandboxes" && method == "post" {
            operation["deprecated"] = json!(true);
        }
        insert(&mut paths, path, method, operation);
    }

    json!({
        "openapi": "3.1.0",
        "info": {"title": "Pollinations Gen API", "version": "0.1.0"},
        "servers": [{"url": origin}],
        "externalDocs": {
            "description": "Agent guide: authentication, first call, errors and retries",
            "url": format!("{origin}/docs/llm.txt")
        },
        "x-schema-sources": {"gen": true, "enter": false, "media": false},
        "paths": paths,
        "components": {"schemas": {
            "Error": error_schema(),
            "ValidationErrorDetails": {"type": "object"},
            "ErrorDetails": {"type": "object"}
        }}
    })
}

fn insert(paths: &mut Map<String, Value>, path: &str, method: &str, operation: Value) {
    paths
        .entry(path.to_owned())
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .expect("path item object")
        .insert(method.to_owned(), operation);
}

fn json_operation(tag: &str, summary: &str, request: Option<Value>, stream: bool) -> Value {
    let mut operation = json!({
        "tags": [tag],
        "summary": summary,
        "responses": {
            "200": {
                "description": "Success",
                "content": {"application/json": {"schema": {"type": "object"}}}
            },
            "502": {"description": "Upstream provider failed"}
        }
    });
    if let Some(request) = request {
        operation["requestBody"] = json!({
            "required": true,
            "content": {"application/json": {"schema": request}}
        });
    }
    if stream {
        operation["responses"]["200"]["content"]["text/event-stream"] = json!({
            "schema": {"type": "string"}
        });
    }
    operation
}

fn media_operation(tag: &str, summary: &str) -> Value {
    let mut operation = json_operation(tag, summary, None, false);
    operation["responses"]["200"]["headers"] = json!({
        "Link": {
            "description": "Hosted media enclosure",
            "schema": {"type": "string"},
            "example": "<https://media.pollinations.ai/example>; rel=\"enclosure\""
        }
    });
    operation["responses"]["200"]["content"] = json!({
        "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
    });
    operation
}

fn model_list_operation(openai: bool) -> Value {
    let mut operation = json_operation("Models", "List Models", None, false);
    operation["parameters"] = json!([{
        "name": "pollinations-model-source",
        "in": "header",
        "required": false,
        "schema": {"type": "string", "enum": ["official", "community"]}
    }]);
    let model = model_schema(openai);
    operation["responses"]["200"]["content"]["application/json"]["schema"] = if openai {
        json!({"type": "object", "properties": {"data": {"type": "array", "items": model}}})
    } else {
        json!({"type": "array", "items": model})
    };
    operation
}

fn model_schema(openai: bool) -> Value {
    let mut properties = json!({
        "name": {"type": "string"},
        "category": {"type": "string", "enum": ["text", "image", "audio", "video", "3d", "embedding", "realtime", "decision", "safety"]},
        "community": {"type": "boolean"},
        "input_modalities": {"type": "array", "items": {"type": "string", "enum": ["text", "image", "audio", "video"]}},
        "output_modalities": {"type": "array", "items": {"type": "string", "enum": ["text", "image", "audio", "video", "embedding", "3d"]}}
    });
    if openai {
        properties["id"] = json!({"type": "string"});
        properties["owned_by"] = json!({"type": "string"});
        properties["aliases"] = json!({"type": "object"});
    }
    json!({"type": "object", "properties": properties})
}

fn error_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "error": {
                "type": "object",
                "required": ["code", "message", "timestamp"],
                "properties": {
                    "code": {"type": "string"},
                    "message": {"type": "string"},
                    "timestamp": {"type": "string"}
                }
            }
        }
    })
}

fn chat_request_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "model": {"type": "string"},
            "messages": {"type": "array"},
            "input": {},
            "reasoning_effort": {"type": "string"},
            "metadata": {"type": "object"}
        }
    })
}

fn image_request_schema() -> Value {
    json!({
        "type": "object",
        "required": ["prompt"],
        "properties": {
            "model": {"type": "string"},
            "prompt": {"type": "string"},
            "response_format": {"type": "string", "enum": ["url", "b64_json"], "default": "b64_json"}
        }
    })
}

fn speech_request_schema() -> Value {
    json!({
        "type": "object",
        "required": ["input"],
        "properties": {
            "model": {"type": "string"},
            "input": {"type": "string", "minLength": 1, "maxLength": 10000},
            "voice": {"type": "string", "default": "alloy"},
            "reference_audio": {"type": "string", "format": "uri"},
            "composition_plan": {"type": "object"},
            "response_format": {"type": "string", "enum": ["mp3", "opus", "aac", "flac", "wav", "pcm"]}
        }
    })
}

fn embedding_request_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "input": {},
            "input_type": {"type": "string", "enum": ["query", "document"]},
            "task_type": {"type": "string"}
        }
    })
}

fn image_edit_operation() -> Value {
    let image = json!({
        "anyOf": [
            {"type": "string", "format": "binary"},
            {"type": "string"},
            {"type": "array", "items": {}, "minItems": 1}
        ]
    });
    let mut operation = media_operation("Image", "Edit Image");
    operation["requestBody"] = json!({
        "required": true,
        "content": {
            "application/json": {"schema": {
                "type": "object",
                "required": ["prompt", "image"],
                "properties": {
                    "prompt": {"type": "string"},
                    "image": image,
                    "response_format": {"type": "string", "enum": ["url", "b64_json"], "default": "b64_json"}
                }
            }},
            "multipart/form-data": {"schema": {
                "anyOf": [
                    {"required": ["prompt", "image"]},
                    {"required": ["prompt", "image[]"]}
                ],
                "properties": {
                    "prompt": {"type": "string"},
                    "image": image,
                    "image[]": {"type": "array", "items": {"type": "string", "format": "binary"}}
                }
            }}
        }
    });
    operation
}
