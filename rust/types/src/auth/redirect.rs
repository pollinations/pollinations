use url::Url;

use crate::{ValidationError, ValidationResult};

pub const INVALID_REDIRECT_SCHEME_MESSAGE: &str =
    "Must be a valid URL with a scheme (e.g. https://...)";
pub const REDIRECT_FRAGMENT_MESSAGE: &str = "Redirect URI must not include a fragment";
pub const REDIRECT_SINGLE_URL_MESSAGE: &str = "Redirect URI must be a single URL";
pub const REDIRECT_SCHEME_POLICY_MESSAGE: &str =
    "Redirect URI must use https://, except http:// is allowed for loopback hosts";

const BROWSER_SCHEMES: [&str; 7] = [
    "javascript:",
    "data:",
    "vbscript:",
    "file:",
    "blob:",
    "about:",
    "filesystem:",
];

fn has_url_scheme_shape(value: &str) -> bool {
    let Some((scheme, remainder)) = value.split_once("://") else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && chars.all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || matches!(character, '+' | '-' | '.')
        })
        && !remainder.is_empty()
        && !remainder.contains(['\n', '\r'])
}

fn normalize_hostname(hostname: &str) -> String {
    let hostname = hostname.to_lowercase();
    let hostname = hostname
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(&hostname);
    hostname.strip_suffix('.').unwrap_or(hostname).to_string()
}

fn normalize_pathname(pathname: &str) -> &str {
    if pathname.len() > 1 && pathname.ends_with('/') {
        &pathname[..pathname.len() - 1]
    } else {
        pathname
    }
}

pub fn is_loopback_hostname(hostname: &str) -> bool {
    let hostname = normalize_hostname(hostname);
    if matches!(hostname.as_str(), "localhost" | "0.0.0.0" | "::1") {
        return true;
    }
    let mut parts = hostname.split('.');
    matches!(parts.next(), Some("127"))
        && parts.count() == 3
        && hostname.split('.').skip(1).all(|part| {
            !part.is_empty() && part.chars().all(|character| character.is_ascii_digit())
        })
}

pub fn is_allowed_redirect_url(url: &Url) -> bool {
    url.scheme() == "https"
        || (url.scheme() == "http" && url.host_str().is_some_and(is_loopback_hostname))
}

pub fn validate_redirect_uri_format(redirect_uri: &str) -> ValidationResult {
    if !has_url_scheme_shape(redirect_uri) {
        return Err(ValidationError::new(INVALID_REDIRECT_SCHEME_MESSAGE));
    }
    let parsed = Url::parse(redirect_uri)
        .map_err(|_| ValidationError::new(INVALID_REDIRECT_SCHEME_MESSAGE))?;
    if has_fragment(&parsed) {
        return Err(ValidationError::new(REDIRECT_FRAGMENT_MESSAGE));
    }
    if parsed.path().contains("://") {
        return Err(ValidationError::new(REDIRECT_SINGLE_URL_MESSAGE));
    }
    if !is_allowed_redirect_url(&parsed) {
        return Err(ValidationError::new(REDIRECT_SCHEME_POLICY_MESSAGE));
    }
    Ok(())
}

fn has_fragment(url: &Url) -> bool {
    url.fragment().is_some_and(|fragment| !fragment.is_empty())
}

fn search(url: &Url) -> String {
    url.query()
        .filter(|query| !query.is_empty())
        .map(|query| format!("?{query}"))
        .unwrap_or_default()
}

fn matches_entry(incoming: &Url, entry: &Url, exact_query: bool) -> bool {
    if has_fragment(incoming) || has_fragment(entry) {
        return false;
    }
    if incoming.scheme() != entry.scheme() {
        return false;
    }
    let incoming_host = incoming.host_str().map(normalize_hostname);
    let entry_host = entry.host_str().map(normalize_hostname);
    if incoming_host != entry_host
        || normalize_pathname(incoming.path()) != normalize_pathname(entry.path())
    {
        return false;
    }
    if exact_query {
        if search(incoming) != search(entry) {
            return false;
        }
    } else if !search(entry).is_empty() && search(incoming) != search(entry) {
        return false;
    }
    is_loopback_hostname(entry.host_str().unwrap_or_default()) || incoming.port() == entry.port()
}

pub fn redirect_uri_matches_allowlist(
    uri: &str,
    allowlist: Option<&[String]>,
    exact_query: bool,
) -> bool {
    let Some(allowlist) = allowlist.filter(|allowlist| !allowlist.is_empty()) else {
        return false;
    };
    let Ok(incoming) = Url::parse(uri) else {
        return false;
    };
    allowlist.iter().any(|entry| {
        Url::parse(entry)
            .map(|entry| matches_entry(&incoming, &entry, exact_query))
            .unwrap_or(false)
    })
}

pub fn parse_authorize_redirect_url(value: &str) -> Option<Url> {
    let parsed = Url::parse(value).ok()?;
    let scheme = format!("{}:", parsed.scheme());
    (!BROWSER_SCHEMES.contains(&scheme.as_str())).then_some(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_validation_enforces_scheme_fragment_and_loopback_rules() {
        validate_redirect_uri_format("https://example.com/callback").unwrap();
        validate_redirect_uri_format("http://127.0.0.1:8080/callback").unwrap();
        assert_eq!(
            validate_redirect_uri_format("http://example.com/callback")
                .unwrap_err()
                .message(),
            REDIRECT_SCHEME_POLICY_MESSAGE
        );
        assert!(validate_redirect_uri_format("https://example.com/cb#fragment").is_err());
        assert!(validate_redirect_uri_format("https://example.com/cb#").is_ok());
        assert!(validate_redirect_uri_format("not a url").is_err());
    }

    #[test]
    fn allowlist_matching_handles_queries_trailing_slashes_and_ports() {
        let allowlist = vec!["https://example.com/cb".to_string()];
        assert!(redirect_uri_matches_allowlist(
            "https://example.com/cb/?state=abc",
            Some(&allowlist),
            false
        ));
        assert!(!redirect_uri_matches_allowlist(
            "https://example.com/cb/?state=abc",
            Some(&allowlist),
            true
        ));
        assert!(redirect_uri_matches_allowlist(
            "https://example.com/cb?",
            Some(&allowlist),
            true
        ));
        let loopback = vec!["http://localhost:1234/cb".to_string()];
        assert!(redirect_uri_matches_allowlist(
            "http://localhost:9999/cb",
            Some(&loopback),
            false
        ));
    }

    #[test]
    fn authorize_redirect_rejects_browser_schemes() {
        assert!(parse_authorize_redirect_url("myapp://callback").is_some());
        assert!(parse_authorize_redirect_url("javascript:alert(1)").is_none());
    }
}
