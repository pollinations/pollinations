use axum::http::StatusCode;
use serde_json::json;

use crate::adapters::{AdapterRequest, AdapterResponse};

pub(crate) fn extract_api_key(request: &AdapterRequest) -> Option<String> {
    request
        .header("authorization")
        .and_then(bearer_token)
        .or_else(|| {
            request
                .header("x-api-key")
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            query_value(&request.path, "key")
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
}

pub(crate) fn require_api_key(request: &AdapterRequest) -> Result<String, AdapterResponse> {
    extract_api_key(request).ok_or_else(|| {
        AdapterResponse::json(
            StatusCode::UNAUTHORIZED.as_u16(),
            json!({"error": {"message": "Pollinations API key required"}}),
        )
    })
}

pub(crate) fn bearer_token(value: &str) -> Option<String> {
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && parts.next().is_none())
        .then(|| token.to_owned())
}

pub(crate) fn strip_key_query(path: &str) -> String {
    let Some((path, query)) = path.split_once('?') else {
        return path.to_owned();
    };
    let mut pairs = url::form_urlencoded::parse(query.as_bytes())
        .filter(|(key, _)| key.as_ref() != "key")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect::<Vec<_>>();
    if pairs.is_empty() {
        return path.to_owned();
    }
    // Keep the original ordering and encoding for all non-key parameters.
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs.drain(..) {
        serializer.append_pair(&key, &value);
    }
    format!("{path}?{}", serializer.finish())
}

fn query_value(path: &str, name: &str) -> Option<String> {
    let query = path.split_once('?')?.1;
    url::form_urlencoded::parse(query.as_bytes())
        .find_map(|(key, value)| (key.as_ref() == name).then(|| value.into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_and_key_query_are_normalized() {
        assert_eq!(bearer_token("BEARER   abc"), Some("abc".to_owned()));
        assert_eq!(bearer_token("Basic abc"), None);
        let request = AdapterRequest::new("GET", "/mcp/pollinations?key=secret&limit=1")
            .with_header("authorization", "Bearer header");
        assert_eq!(extract_api_key(&request).as_deref(), Some("header"));
        assert_eq!(strip_key_query(&request.path), "/mcp/pollinations?limit=1");
    }

    #[test]
    fn empty_query_keys_are_rejected() {
        for path in ["/mcp/pollinations?key=", "/mcp/pollinations?key=%20%20"] {
            let request = AdapterRequest::new("GET", path);
            assert_eq!(extract_api_key(&request), None, "path: {path}");
            assert!(require_api_key(&request).is_err(), "path: {path}");
        }

        let request = AdapterRequest::new("GET", "/mcp/pollinations?key=%20secret%20");
        assert_eq!(extract_api_key(&request).as_deref(), Some("secret"));
    }
}
