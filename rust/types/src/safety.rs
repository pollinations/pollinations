use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::{require, Field, ValidationError, ValidationResult};

pub const SAFETY_HEADER_NAME: &str = "Pollinations-Safe";
pub const SAFETY_FEATURES: [&str; 5] = ["privacy", "secrets", "sexual", "violence", "shield"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyFeature {
    Privacy,
    Secrets,
    Sexual,
    Violence,
    Shield,
}

impl SafetyFeature {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Privacy => "privacy",
            Self::Secrets => "secrets",
            Self::Sexual => "sexual",
            Self::Violence => "violence",
            Self::Shield => "shield",
        }
    }

    fn from_token(token: &str) -> Option<Self> {
        match token {
            "privacy" => Some(Self::Privacy),
            "secrets" => Some(Self::Secrets),
            "sexual" => Some(Self::Sexual),
            "violence" => Some(Self::Violence),
            "shield" => Some(Self::Shield),
            _ => None,
        }
    }
}

pub const HARMFUL_CONTENT_SAFETY_FEATURES: [SafetyFeature; 2] =
    [SafetyFeature::Sexual, SafetyFeature::Violence];

/// The JSON representation accepted by `SafeSchema`: a string or boolean.
/// `Option<SafeValue>` represents the schema's omitted/null input at the field
/// boundary; the helper functions also accept `None` for JavaScript undefined.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SafeValue {
    String(String),
    Bool(bool),
}

impl From<bool> for SafeValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<String> for SafeValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<&str> for SafeValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

pub fn normalize_safe_value(value: Option<&SafeValue>) -> Option<String> {
    match value {
        None => None,
        Some(SafeValue::Bool(value)) => Some(value.to_string()),
        Some(SafeValue::String(value)) => Some(value.clone()),
    }
}

fn is_valid_safe_token(token: &str) -> bool {
    SafetyFeature::from_token(token).is_some() || matches!(token, "true" | "nsfw" | "false" | "0")
}

pub fn invalid_safe_tokens(value: Option<&SafeValue>) -> Vec<String> {
    let Some(normalized) = normalize_safe_value(value) else {
        return Vec::new();
    };
    if normalized.is_empty() {
        return Vec::new();
    }
    normalized
        .split(',')
        .map(|part| part.trim().to_lowercase())
        .filter(|part| !part.is_empty() && !is_valid_safe_token(part))
        .collect()
}

pub fn parse_safe_features(value: Option<&SafeValue>) -> BTreeSet<SafetyFeature> {
    let mut features = BTreeSet::new();
    let Some(normalized) = normalize_safe_value(value) else {
        return features;
    };
    if normalized.is_empty() {
        return features;
    }

    for part in normalized.split(',') {
        let token = part.trim().to_lowercase();
        if !is_valid_safe_token(&token) || matches!(token.as_str(), "false" | "0") {
            continue;
        }
        match token.as_str() {
            "true" => {
                features.insert(SafetyFeature::Privacy);
                features.insert(SafetyFeature::Secrets);
            }
            "nsfw" => features.extend(HARMFUL_CONTENT_SAFETY_FEATURES),
            _ => {
                if let Some(feature) = SafetyFeature::from_token(&token) {
                    features.insert(feature);
                }
            }
        }
    }
    features
}

/// Validates the token list without changing the caller's string/boolean form.
pub fn validate_safe_value(value: Option<&SafeValue>) -> ValidationResult {
    let invalid = invalid_safe_tokens(value);
    require(
        invalid.is_empty(),
        format!("Unknown safe feature: {}", invalid.join(", ")),
    )
}

/// Parse the direct `SafeSchema` input and return its normalized string form.
pub fn parse_safe_value(value: Option<&SafeValue>) -> Result<Option<String>, ValidationError> {
    validate_safe_value(value)?;
    Ok(normalize_safe_value(value))
}

/// Parse a schema field while retaining the distinction between an omitted
/// value and an explicitly null value. `SafeSchema` accepts omission, but not
/// null, and always normalizes a present value to a string.
pub fn parse_safe_field(value: &Field<SafeValue>) -> Result<Field<String>, ValidationError> {
    match value {
        Field::Undefined => Ok(Field::Undefined),
        Field::Null => Err(ValidationError::new(
            "safe must be a string or boolean when present",
        )),
        Field::Value(value) => {
            validate_safe_value(Some(value))?;
            Ok(match normalize_safe_value(Some(value)) {
                Some(normalized) => Field::Value(normalized),
                None => Field::Undefined,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_aliases_and_disabled_tokens_match_the_schema() {
        let value = SafeValue::from(" TRUE, nsfw, 0, privacy ");
        let features = parse_safe_features(Some(&value));
        assert!(features.contains(&SafetyFeature::Privacy));
        assert!(features.contains(&SafetyFeature::Secrets));
        assert!(features.contains(&SafetyFeature::Sexual));
        assert!(features.contains(&SafetyFeature::Violence));
        assert!(!features.contains(&SafetyFeature::Shield));
        assert!(invalid_safe_tokens(Some(&value)).is_empty());

        let invalid = SafeValue::from("privacy,unknown");
        assert_eq!(invalid_safe_tokens(Some(&invalid)), ["unknown"]);
        assert!(validate_safe_value(Some(&invalid)).is_err());
    }

    #[test]
    fn safe_value_uses_json_string_or_boolean() {
        assert_eq!(
            serde_json::to_string(&SafeValue::Bool(true)).unwrap(),
            "true"
        );
        assert_eq!(
            serde_json::from_str::<SafeValue>("\"privacy,secrets\"").unwrap(),
            SafeValue::from("privacy,secrets")
        );
    }

    #[test]
    fn safe_schema_parser_normalizes_and_rejects_null() {
        assert_eq!(
            parse_safe_value(Some(&SafeValue::Bool(true))).unwrap(),
            Some("true".to_owned())
        );
        assert!(parse_safe_value(Some(&SafeValue::from("unknown"))).is_err());
        assert!(parse_safe_field(&Field::Undefined).unwrap().is_undefined());
        assert!(parse_safe_field(&Field::Null).is_err());
        assert_eq!(
            parse_safe_field(&Field::Value(SafeValue::from("nsfw"))).unwrap(),
            Field::Value("nsfw".to_owned())
        );
    }
}
