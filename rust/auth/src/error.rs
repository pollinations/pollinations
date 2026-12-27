use std::fmt;

/// Errors returned by the authentication primitives.
///
/// Messages deliberately do not include configuration values, tokens, or
/// cookie payloads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthError {
    InvalidConfig(&'static str),
    MissingEnvironment(&'static str),
    InvalidPkce,
    InvalidOAuthRequest(&'static str),
    InvalidState,
    InvalidCookie,
    InvalidSignature,
    ExpiredSession,
    OriginMismatch,
    AdminRequired,
    InvalidToken,
    Crypto,
    Json,
    Url,
    Random,
    AuthUnavailable,
}

pub type Result<T> = std::result::Result<T, AuthError>;

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::InvalidConfig(message) => message,
            Self::MissingEnvironment(name) => {
                return write!(f, "missing environment variable {name}")
            }
            Self::InvalidPkce => "invalid PKCE verifier or challenge",
            Self::InvalidOAuthRequest(message) => message,
            Self::InvalidState => "invalid OAuth state",
            Self::InvalidCookie => "invalid authentication cookie",
            Self::InvalidSignature => "invalid session signature",
            Self::ExpiredSession => "session has expired",
            Self::OriginMismatch => "session origin does not match",
            Self::AdminRequired => "an admin role is required",
            Self::InvalidToken => "invalid encrypted token",
            Self::Crypto => "cryptographic operation failed",
            Self::Json => "invalid authentication JSON",
            Self::Url => "invalid URL",
            Self::Random => "secure random generation failed",
            Self::AuthUnavailable => {
                "Pollinations sign-in is temporarily unavailable. Please try again."
            }
        };
        f.write_str(message)
    }
}

impl std::error::Error for AuthError {}

impl From<serde_json::Error> for AuthError {
    fn from(_: serde_json::Error) -> Self {
        Self::Json
    }
}

impl From<url::ParseError> for AuthError {
    fn from(_: url::ParseError) -> Self {
        Self::Url
    }
}
