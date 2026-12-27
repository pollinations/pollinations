use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use pollinations_auth::{
    AuthError, SessionTokenCodec, SessionTokenConfig, SESSION_TOKEN_ISSUER, SESSION_TOKEN_PREFIX,
    SESSION_TOKEN_TTL_SECONDS,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const SECRET: &str = "test-better-auth-secret";
const USER_ID: &str = "user-1";
const NOW: i64 = 1_700_000_000;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Claims {
    iss: String,
    aud: String,
    sub: String,
    iat: i64,
    exp: i64,
}

fn config(environment: &str) -> SessionTokenConfig {
    SessionTokenConfig::new(SECRET, environment).unwrap()
}

fn key() -> Vec<u8> {
    let mut key = b"pollinations-session-token:v1\0".to_vec();
    key.extend_from_slice(SECRET.as_bytes());
    key
}

fn claims(audience: &str) -> Claims {
    Claims {
        iss: SESSION_TOKEN_ISSUER.to_owned(),
        aud: audience.to_owned(),
        sub: USER_ID.to_owned(),
        iat: NOW,
        exp: NOW + SESSION_TOKEN_TTL_SECONDS,
    }
}

fn decode_independent(token: &str, audience: &str) -> Claims {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_issuer(&[SESSION_TOKEN_ISSUER]);
    validation.set_audience(&[audience]);
    validation.validate_exp = false;
    let raw_token = token.strip_prefix(SESSION_TOKEN_PREFIX).unwrap_or(token);
    decode::<Claims>(raw_token, &DecodingKey::from_secret(&key()), &validation)
        .unwrap()
        .claims
}

fn prefixed(token: String) -> String {
    format!("{SESSION_TOKEN_PREFIX}{token}")
}

fn tamper_signature(token: &str) -> String {
    let mut parts: Vec<String> = token.split('.').map(str::to_owned).collect();
    let mut signature = parts.pop().unwrap();
    let first = signature.remove(0);
    signature.insert(0, if first == 'A' { 'B' } else { 'A' });
    parts.push(signature);
    parts.join(".")
}

#[test]
fn sess_token_interoperates_with_independent_jwt_library() {
    let codec = SessionTokenCodec::new(&config("production")).unwrap();
    let token = codec.sign(USER_ID, NOW).unwrap();
    assert!(token.starts_with(SESSION_TOKEN_PREFIX));
    assert_eq!(
        decode_independent(&token, "pollinations-api:production"),
        claims("pollinations-api:production")
    );
    assert_eq!(codec.verify(&token, NOW).unwrap(), USER_ID);

    let independent = prefixed(
        encode(
            &Header::new(Algorithm::HS256),
            &claims("pollinations-api:production"),
            &EncodingKey::from_secret(&key()),
        )
        .unwrap(),
    );
    assert_eq!(codec.verify(&independent, NOW).unwrap(), USER_ID);
}

#[test]
fn sess_token_enforces_expiry_tampering_and_audience() {
    let codec = SessionTokenCodec::new(&config("production")).unwrap();
    let token = codec.sign(USER_ID, NOW).unwrap();
    assert!(codec
        .verify(&token, NOW + SESSION_TOKEN_TTL_SECONDS + 4)
        .is_ok());
    assert!(matches!(
        codec.verify(&token, NOW + SESSION_TOKEN_TTL_SECONDS + 5),
        Err(AuthError::ExpiredSession)
    ));
    assert!(matches!(
        codec.verify(&tamper_signature(&token), NOW),
        Err(AuthError::InvalidToken)
    ));
    assert!(matches!(
        codec.verify(&token.replacen(SESSION_TOKEN_PREFIX, "xxxxxx", 1), NOW),
        Err(AuthError::InvalidToken)
    ));

    let other_audience = SessionTokenCodec::new(&config("development")).unwrap();
    assert!(matches!(
        other_audience.verify(&token, NOW),
        Err(AuthError::InvalidToken)
    ));
}

#[test]
fn sess_token_rejects_wrong_algorithms_and_missing_claims() {
    let codec = SessionTokenCodec::new(&config("production")).unwrap();
    let wrong_algorithm = prefixed(
        encode(
            &Header::new(Algorithm::HS384),
            &claims("pollinations-api:production"),
            &EncodingKey::from_secret(&key()),
        )
        .unwrap(),
    );
    assert!(matches!(
        codec.verify(&wrong_algorithm, NOW),
        Err(AuthError::InvalidToken)
    ));

    let missing_expiry = json!({
        "iss": SESSION_TOKEN_ISSUER,
        "aud": "pollinations-api:production",
        "sub": USER_ID,
        "iat": NOW
    });
    let missing_expiry = prefixed(
        encode(
            &Header::new(Algorithm::HS256),
            &missing_expiry,
            &EncodingKey::from_secret(&key()),
        )
        .unwrap(),
    );
    assert!(matches!(
        codec.verify(&missing_expiry, NOW),
        Err(AuthError::InvalidToken)
    ));

    let empty_subject = json!({
        "iss": SESSION_TOKEN_ISSUER,
        "aud": "pollinations-api:production",
        "sub": "",
        "iat": NOW,
        "exp": NOW + SESSION_TOKEN_TTL_SECONDS
    });
    let empty_subject = prefixed(
        encode(
            &Header::new(Algorithm::HS256),
            &empty_subject,
            &EncodingKey::from_secret(&key()),
        )
        .unwrap(),
    );
    assert!(matches!(
        codec.verify(&empty_subject, NOW),
        Err(AuthError::InvalidToken)
    ));
}

#[test]
fn sess_token_environment_audiences_and_secret_redaction() {
    let development = SessionTokenCodec::new(&config("development")).unwrap();
    let token = development.sign(USER_ID, NOW).unwrap();
    assert_eq!(
        decode_independent(&token, "pollinations-api:local").sub,
        USER_ID
    );

    let isolated_config =
        config("staging").with_better_auth_url("https://enter.pollinations.dev/some/path");
    let isolated = SessionTokenCodec::new(&isolated_config).unwrap();
    let token = isolated.sign(USER_ID, NOW).unwrap();
    assert_eq!(
        decode_independent(&token, "pollinations-api:isolated-staging").sub,
        USER_ID
    );

    let debug = format!("{:?}", isolated_config);
    assert!(!debug.contains(SECRET));
    assert!(SessionTokenConfig::new("", "production").is_err());
    assert!(SessionTokenConfig::new(SECRET, " ").is_err());
}
