use std::collections::HashMap;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use url::Url;

use crate::{middleware::request_origin, proxy::not_found, AppState};

const CACHE_CONTROL: &str = "public, max-age=3600";
const LLMS_TXT_TEMPLATE: &str = include_str!("../assets/llms.txt.template");
const LANDING_HTML_TEMPLATE: &str = include_str!("../assets/landing.html.template");
const SITEMAP_TAGS: &[&str] = &[
    "Quick Start",
    "Authentication",
    "x402 Prepaid Keys",
    "Pollinations Pay",
    "Publish a Model",
    "Community Models",
    "Publish an Agent",
    "Community Agents",
    "CLI",
    "Coding Harnesses",
    "MCP Servers",
    "Sandboxes",
    "Sandboxes API",
    "Sites",
    "Errors",
    "Safety",
    "Text",
    "Image",
    "Video",
    "Jobs",
    "Realtime",
    "3D",
    "Audio",
    "Embeddings",
    "Models",
    "Quests",
    "Media Storage",
    "Account",
    "Public Stats",
];
const AGENT_DISCOVERY_LINKS: &str = "</openapi.json>; rel=\"service-desc\", </docs/llm.txt>; rel=\"service-doc\", </.well-known/api-catalog>; rel=\"api-catalog\", </.well-known/ai-catalog.json>; rel=\"describedby\"";
const AGENT_SKILLS_SCHEMA: &str = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
const AGENT_SKILLS: &[(&str, &[u8])] = &[
    ("polli", include_bytes!("../assets/agent-skills/polli.md")),
    (
        "pollinations-api",
        include_bytes!("../assets/agent-skills/pollinations-api.md"),
    ),
    (
        "bring-your-own-pollen",
        include_bytes!("../assets/agent-skills/bring-your-own-pollen.md"),
    ),
    (
        "quest-contributor",
        include_bytes!("../assets/agent-skills/quest-contributor.md"),
    ),
    (
        "pollinations-sdk",
        include_bytes!("../assets/agent-skills/pollinations-sdk.md"),
    ),
];
const CONNECT_URL: &str =
    "https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.41/dist/connect.js";
const WEB_APP_MANIFEST: &str = r##"{
    "name": "AI API Docs for Images, Text, Video and Audio | pollinations.ai",
    "short_name": "Docs",
    "description": "Pollinations.ai API docs: OpenAI-compatible image, text, video, audio and embedding models, plus agents, MCP servers, sandboxes and site hosting.",
    "icons": [
        {
            "src": "/icon-192.png",
            "sizes": "192x192",
            "type": "image/png",
            "purpose": "any"
        },
        {
            "src": "/icon-512.png",
            "sizes": "512x512",
            "type": "image/png",
            "purpose": "any"
        },
        {
            "src": "/icon-maskable-512.png",
            "sizes": "512x512",
            "type": "image/png",
            "purpose": "maskable"
        }
    ],
    "theme_color": "#fef8eb",
    "background_color": "#110518",
    "display": "standalone",
    "start_url": "/docs"
}
"##;

pub async fn manifest() -> Response {
    let mut response = Response::new(Body::from(WEB_APP_MANIFEST));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/manifest+json; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

pub async fn connect() -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    response
        .headers_mut()
        .insert(header::LOCATION, HeaderValue::from_static(CONNECT_URL));
    response
}

pub async fn docs_redirect(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
    if let Ok(value) = HeaderValue::from_str(&format!("{origin}/docs")) {
        response.headers_mut().insert(header::LOCATION, value);
    }
    response
}

pub async fn api_catalog(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let value = json!({
        "linkset": [{
            "anchor": origin.clone(),
            "service-desc": [{
                "href": format!("{origin}/openapi.json"),
                "type": "application/json"
            }],
            "service-doc": [{
                "href": format!("{origin}/docs/llm.txt"),
                "type": "text/plain"
            }]
        }]
    });
    let mut response = Json(value).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(
            "application/linkset+json; profile=\"https://www.rfc-editor.org/info/rfc9727\"",
        ),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    if let Ok(value) = HeaderValue::from_str(&format!(
        "<{origin}/.well-known/api-catalog>; rel=\"api-catalog\""
    )) {
        response.headers_mut().insert(header::LINK, value);
    }
    response
}

pub async fn oauth_protected_resource(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let value = json!({
        "resource": origin.clone(),
        "authorization_servers": [sibling_enter_origin(&origin)],
        "scopes_supported": ["generate", "profile", "usage", "keys", "machines"],
        "bearer_methods_supported": ["header"],
        "resource_name": "Pollinations API",
        "resource_documentation": format!("{origin}/docs/llm.txt")
    });
    let mut response = Json(value).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

pub async fn sitemap(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let mut response = Response::new(Body::from(sitemap_xml(&origin)));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/xml; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

fn sitemap_xml(origin: &str) -> String {
    let mut body = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">",
    );
    for path in std::iter::once("/docs".to_owned()).chain(
        SITEMAP_TAGS
            .iter()
            .map(|tag| format!("/docs/tag/{}", section_slug(tag))),
    ) {
        body.push_str("\n  <url>\n    <loc>");
        body.push_str(origin);
        body.push_str(&path);
        body.push_str("</loc>\n  </url>");
    }
    body.push_str("\n</urlset>");
    body
}

fn section_slug(name: &str) -> String {
    let lowercase = name.to_lowercase();
    let mut slug = String::new();
    let mut separator = false;
    for character in lowercase.chars() {
        if character.is_ascii_alphanumeric() {
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            separator = false;
            slug.push(character);
        } else {
            separator = true;
        }
    }
    slug
}

fn llms_txt_body(origin: &str) -> String {
    let enter_origin = sibling_enter_origin(origin);
    LLMS_TXT_TEMPLATE
        .replace("${origin}", origin)
        .replace("${enterOrigin}", &enter_origin)
}

pub async fn landing(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let accept = request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let mut response = if accepts_markdown(accept) {
        let mut response = Response::new(Body::from(llms_txt_body(&origin)));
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
        let mut response = Response::new(Body::from(docs_landing_html(&origin)));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=UTF-8"),
        );
        response
    };
    response
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept"));
    response.headers_mut().insert(
        header::LINK,
        HeaderValue::from_static(AGENT_DISCOVERY_LINKS),
    );
    response
}

fn docs_landing_html(origin: &str) -> String {
    LANDING_HTML_TEMPLATE
        .replace("${escapedOrigin}", &escape_attribute(origin))
        .replace("${origin}", origin)
}

fn escape_attribute(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '"' => escaped.push_str("&quot;"),
            '<' => escaped.push_str("&lt;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

pub(crate) fn accepts_markdown(accept: &str) -> bool {
    let mut weights: HashMap<String, f64> = HashMap::new();
    for range in accept.to_lowercase().split(',') {
        let mut parts = range.split(';').map(str::trim);
        let media_type = parts.next().unwrap_or_default();
        let quality = match parts.find(|parameter| parameter.starts_with("q=")) {
            Some(parameter) => parse_quality(&parameter[2..]),
            None => Some(1.0),
        };
        if let Some(quality) = quality {
            weights
                .entry(media_type.to_owned())
                .and_modify(|current| *current = current.max(quality))
                .or_insert(quality);
        }
    }
    let markdown = weights.get("text/markdown").copied().unwrap_or(0.0);
    let other = weights
        .get("text/html")
        .copied()
        .or_else(|| weights.get("text/*").copied())
        .or_else(|| weights.get("*/*").copied())
        .unwrap_or(0.0);
    markdown > 0.0 && markdown >= other
}

fn parse_quality(value: &str) -> Option<f64> {
    let value = value.trim();
    let quality = if value.is_empty() {
        0.0
    } else if let Some(digits) = value.strip_prefix("0x") {
        u64::from_str_radix(digits, 16).ok()? as f64
    } else if let Some(digits) = value.strip_prefix("0b") {
        u64::from_str_radix(digits, 2).ok()? as f64
    } else if let Some(digits) = value.strip_prefix("0o") {
        u64::from_str_radix(digits, 8).ok()? as f64
    } else {
        value.parse::<f64>().ok()?
    };
    (0.0..=1.0).contains(&quality).then_some(quality)
}

pub async fn llms_txt(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let body = llms_txt_body(&origin);
    let mut response = Response::new(Body::from(body));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

pub async fn agent_skills_index() -> Response {
    let skills = AGENT_SKILLS
        .iter()
        .map(|&(name, markdown)| {
            json!({
                "name": name,
                "type": "skill-md",
                "description": agent_skill_description(markdown),
                "url": format!("/.well-known/agent-skills/{name}/SKILL.md"),
                "digest": format!("sha256:{}", sha256_hex(markdown)),
            })
        })
        .collect::<Vec<_>>();
    let mut response = Json(json!({
        "$schema": AGENT_SKILLS_SCHEMA,
        "skills": skills,
    }))
    .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

pub async fn agent_skill(Path(name): Path<String>) -> Response {
    let Some(markdown) = AGENT_SKILLS
        .iter()
        .find_map(|&(skill_name, markdown)| (skill_name == name.as_str()).then_some(markdown))
    else {
        return not_found();
    };
    let mut response = Response::new(Body::from(bytes::Bytes::from_static(markdown)));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/markdown; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response
}

fn agent_skill_description(markdown: &[u8]) -> &str {
    std::str::from_utf8(markdown)
        .expect("agent skill assets are UTF-8")
        .lines()
        .find_map(|line| line.strip_prefix("description:"))
        .map(str::trim)
        .unwrap_or("")
}

fn sha256_hex(markdown: &[u8]) -> String {
    Sha256::digest(markdown)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn sibling_enter_origin(origin: &str) -> String {
    if origin == "https://gen.pollinations.dev" {
        return "https://enter.pollinations.dev".to_owned();
    }
    let hostname = Url::parse(origin)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned));
    match hostname.as_deref() {
        Some("dev.gen.pollinations.ai" | "dev.gen.myceli.ai") => {
            "https://dev.enter.pollinations.ai".to_owned()
        }
        _ => "https://enter.pollinations.ai".to_owned(),
    }
}
