use pollinations_auth::{
    is_allowed_redirect_url, parse_authorize_redirect_url, validate_redirect_uri_format,
};
use url::Url;

#[test]
fn registration_policy_accepts_https_and_loopback_http_only() {
    for valid in [
        "https://app.example/cb",
        "https://app.example/cb#",
        "http://127.0.0.1:3000/cb",
        "http://localhost:3000/cb",
        "http://0.0.0.0:3000/cb",
        "http://[::1]:4280/cb",
    ] {
        assert!(validate_redirect_uri_format(valid).is_ok(), "{valid}");
    }

    for invalid in [
        "http://app.example/cb",
        "ftp://app.example/cb",
        "HTTPS://app.example/cb",
        "https://app.example/cb#fragment",
        "https://app.example/cb/https://evil.example",
        "not a URL",
        "https://",
        "myapp://callback",
    ] {
        assert!(validate_redirect_uri_format(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn consent_target_policy_rejects_browser_schemes_but_allows_native_apps() {
    assert!(parse_authorize_redirect_url("https://app.example/cb").is_some());
    assert!(parse_authorize_redirect_url("myapp://callback").is_some());
    for blocked in [
        "javascript:alert(1)",
        "data:text/plain,hello",
        "vbscript:msgbox(1)",
        "file:///tmp/callback",
        "blob:https://app.example/id",
        "about:blank",
        "filesystem:https://app.example/temporary/callback",
        "/relative/callback",
    ] {
        assert!(parse_authorize_redirect_url(blocked).is_none(), "{blocked}");
    }

    assert!(is_allowed_redirect_url(
        &Url::parse("https://app.example/cb").unwrap()
    ));
    assert!(is_allowed_redirect_url(
        &Url::parse("http://127.0.0.1:3000/cb").unwrap()
    ));
    assert!(!is_allowed_redirect_url(
        &Url::parse("http://app.example/cb").unwrap()
    ));
}
