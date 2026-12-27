use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use pollinations_registry::{
    build_server_entry, get_mcp_pricing_info, get_mcp_server_definition, mcp_servers,
    McpServerDefinition,
};
use serde_json::{json, Map, Value};

use crate::{middleware::request_origin, text, AppState};

const DEFAULT_SERVER_ID: &str = "pollinations";
const SERVER_CARD_SCHEMA: &str =
    "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
const SERVER_CARD_VERSION: &str = "1.0.0";
const SERVER_CARD_MEDIA_TYPE: &str = "application/mcp-server-card+json";
const SERVER_CARD_RESPONSE_MEDIA_TYPE: &str = "application/mcp-server-card+json; charset=utf-8";
const AI_CATALOG_MEDIA_TYPE: &str = "application/ai-catalog+json; charset=utf-8";
const ARD_MEDIA_TYPE: &str = "application/json; charset=utf-8";
const CACHE_CONTROL: &str = "public, max-age=3600";

pub async fn list_servers(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let data = mcp_servers()
        .iter()
        .map(|server| {
            let mut item = Map::new();
            item.insert("id".to_owned(), json!(server.id));
            item.insert("name".to_owned(), json!(server.name));
            item.insert("description".to_owned(), json!(server.description));
            if let Some(alpha) = server.alpha {
                item.insert("alpha".to_owned(), json!(alpha));
            }
            item.insert(
                "url".to_owned(),
                json!(format!("{origin}/mcp/{}", server.id)),
            );
            item.insert("pricing".to_owned(), pricing_json(server));
            Value::Object(item)
        })
        .collect::<Vec<_>>();
    Json(json!({ "data": data })).into_response()
}

pub async fn server_card(
    State(state): State<AppState>,
    Path(server_id): Path<String>,
    request: Request,
) -> Response {
    let Some(server) = get_mcp_server_definition(&server_id) else {
        return text::error_response(StatusCode::NOT_FOUND, "MCP server not found");
    };
    card_response(&state, &request, server)
}

pub async fn default_server_card(State(state): State<AppState>, request: Request) -> Response {
    let Some(server) = get_mcp_server_definition(DEFAULT_SERVER_ID) else {
        return text::error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Default MCP server not found",
        );
    };
    card_response(&state, &request, server)
}

fn card_response(state: &AppState, request: &Request, server: &McpServerDefinition) -> Response {
    let origin = request_origin(state, request);
    let mut entry = build_server_entry(server, SERVER_CARD_VERSION, Some(&origin));
    entry.schema = SERVER_CARD_SCHEMA.to_owned();
    let body = match serde_json::to_vec_pretty(&entry) {
        Ok(body) => body,
        Err(error) => {
            return text::error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    };
    etag_response(request, body, SERVER_CARD_RESPONSE_MEDIA_TYPE)
}

pub async fn ai_catalog(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let value = json!({
        "specVersion": "1.0",
        "host": {
            "displayName": "Pollinations.ai",
            "identifier": "pollinations.ai",
            "documentationUrl": format!("{origin}/docs/llm.txt")
        },
        "entries": catalog_entries(&origin)
    });
    discovery_response(&request, value, AI_CATALOG_MEDIA_TYPE)
}

pub async fn ard(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    discovery_response(
        &request,
        json!({ "entries": catalog_entries(&origin) }),
        ARD_MEDIA_TYPE,
    )
}

fn catalog_entries(origin: &str) -> Vec<Value> {
    mcp_servers()
        .iter()
        .map(|server| {
            json!({
                "identifier": format!("urn:air:pollinations.ai:mcp:{}", server.id),
                "displayName": server.name,
                "type": SERVER_CARD_MEDIA_TYPE,
                "url": format!("{origin}/mcp/{}/server-card", server.id)
            })
        })
        .collect()
}

fn discovery_response(request: &Request, value: Value, content_type: &'static str) -> Response {
    let body = match serde_json::to_vec_pretty(&value) {
        Ok(body) => body,
        Err(error) => {
            return text::error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    };
    etag_response(request, body, content_type)
}

fn etag_response(request: &Request, body: Vec<u8>, content_type: &'static str) -> Response {
    let etag = format!("\"{}\"", sha1_hex(&body));
    let mut response = Response::new(Body::from(body));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("hex ETag is a valid header value"),
    );
    if etag_matches(
        &etag,
        request
            .headers()
            .get(header::IF_NONE_MATCH)
            .and_then(|value| value.to_str().ok()),
    ) {
        return not_modified(response.headers());
    }
    response
}

fn pricing_json(server: &McpServerDefinition) -> Value {
    let mut value = serde_json::to_value(get_mcp_pricing_info(server)).unwrap_or(Value::Null);
    normalize_pricing(&mut value);
    value
}

fn normalize_pricing(value: &mut Value) {
    match value {
        Value::Object(object) => {
            if let Some(quantity) = object.get_mut("quantity") {
                normalize_quantity(quantity);
            }
            object.retain(|_, value| !value.is_null());
            for value in object.values_mut() {
                normalize_pricing(value);
            }
        }
        Value::Array(values) => {
            for value in values {
                normalize_pricing(value);
            }
        }
        _ => {}
    }
}

fn normalize_quantity(value: &mut Value) {
    let Value::String(text) = value else {
        return;
    };
    if let Ok(number) = serde_json::from_str::<Value>(text) {
        if number.is_number() {
            *value = number;
        }
    }
}

fn etag_matches(etag: &str, if_none_match: Option<&str>) -> bool {
    let Some(value) = if_none_match else {
        return false;
    };
    if value == "*" {
        return true;
    }
    let expected = etag.trim_start_matches("W/").trim_matches('"');
    value.split(',').any(|candidate| {
        let candidate = candidate.trim().trim_start_matches("W/");
        candidate
            .strip_prefix('"')
            .and_then(|candidate| candidate.strip_suffix('"'))
            == Some(expected)
    })
}

fn not_modified(headers: &HeaderMap) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::NOT_MODIFIED;
    for name in [
        "cache-control",
        "content-location",
        "date",
        "etag",
        "expires",
        "vary",
    ] {
        if let Some(value) = headers.get(name) {
            response.headers_mut().insert(name, value.clone());
        }
    }
    response
}

// Hono's etag() middleware uses a quoted SHA-1 digest of the response body.
pub(crate) fn sha1_hex(input: &[u8]) -> String {
    let mut message = input.to_vec();
    let bit_length = (message.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_length.to_be_bytes());

    let mut hash = [
        0x6745_2301u32,
        0xefcd_ab89,
        0x98ba_dcfe,
        0x1032_5476,
        0xc3d2_e1f0,
    ];
    let mut words = [0u32; 80];
    for chunk in message.chunks_exact(64) {
        for (index, word) in chunk.chunks_exact(4).enumerate() {
            words[index] = u32::from_be_bytes(word.try_into().expect("four-byte word"));
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let mut a = hash[0];
        let mut b = hash[1];
        let mut c = hash[2];
        let mut d = hash[3];
        let mut e = hash[4];
        for (index, word) in words.iter().enumerate() {
            let (function, constant) = match index {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc),
                _ => (b ^ c ^ d, 0xca62_c1d6),
            };
            let temporary = a
                .rotate_left(5)
                .wrapping_add(function)
                .wrapping_add(e)
                .wrapping_add(constant)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temporary;
        }
        hash[0] = hash[0].wrapping_add(a);
        hash[1] = hash[1].wrapping_add(b);
        hash[2] = hash[2].wrapping_add(c);
        hash[3] = hash[3].wrapping_add(d);
        hash[4] = hash[4].wrapping_add(e);
    }

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(40);
    for word in hash {
        for byte in word.to_be_bytes() {
            output.push(char::from(HEX[(byte >> 4) as usize]));
            output.push(char::from(HEX[(byte & 0x0f) as usize]));
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::sha1_hex;

    #[test]
    fn sha1_matches_standard_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }
}
