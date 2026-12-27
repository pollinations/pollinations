use serde::{Deserialize, Serialize};

use crate::{require, Field, ValidationResult};

pub mod infrastructure;
pub mod lifecycle;
pub mod metadata;
pub mod redirect;

pub use crate::domain::ApiKeyType;
pub use infrastructure::*;
pub use lifecycle::*;
pub use metadata::*;
pub use redirect::*;

/// Caller-controlled API-key metadata. Infrastructure implementations are
/// injected through ApiKeyInfrastructure; lifecycle helpers are pure or injected.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallerMetadata {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub redirect_uris: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub redirect_uri: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub redirect_origin: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub device_user_code: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub requested_client_id: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub description: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub earnings_enabled: Field<bool>,
}

impl CallerMetadata {
    pub fn validate(&self) -> ValidationResult {
        require(
            !matches!(&self.redirect_uris, Field::Null),
            "redirectUris must not be null",
        )?;
        require(
            !matches!(&self.redirect_uri, Field::Null),
            "redirectUri must not be null",
        )?;
        require(
            !matches!(&self.redirect_origin, Field::Null),
            "redirectOrigin must not be null",
        )?;
        require(
            !matches!(&self.device_user_code, Field::Null),
            "deviceUserCode must not be null",
        )?;
        require(
            !matches!(&self.requested_client_id, Field::Null),
            "requestedClientId must not be null",
        )?;
        require(
            !matches!(&self.description, Field::Null),
            "description must not be null",
        )?;
        require(
            !matches!(&self.earnings_enabled, Field::Null),
            "earningsEnabled must not be null",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caller_metadata_preserves_omitted_and_explicit_null() {
        let metadata: CallerMetadata = serde_json::from_str(r#"{"redirectUri":null}"#).unwrap();
        assert!(matches!(metadata.redirect_uri, Field::Null));
        assert!(metadata.description.is_undefined());
        assert!(metadata.validate().is_err());
        let json = serde_json::to_value(metadata).unwrap();
        assert!(json.get("redirectUri").is_some());
        assert!(json.get("description").is_none());
    }
}
