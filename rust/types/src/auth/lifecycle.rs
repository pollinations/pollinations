use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{redirect::validate_redirect_uri_format, ApiKeyType, CallerMetadata};
use crate::{require, Field, JsonObject, ValidationError, ValidationResult};

pub const DEFAULT_CONSENT_BUDGET: f64 = 5.0;
pub const DEFAULT_CONSENT_EXPIRY_DAYS: f64 = 7.0;
pub const MAX_LINK_CONSENT_BUDGET: f64 = 10.0;
pub const SECONDS_PER_DAY: f64 = 86_400.0;
const MAX_JAVASCRIPT_DATE_MS: f64 = 8_640_000_000_000_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsentPermission {
    Profile,
    Usage,
    Keys,
    Machines,
}

pub const CONSENT_PERMISSIONS: [ConsentPermission; 4] = [
    ConsentPermission::Profile,
    ConsentPermission::Usage,
    ConsentPermission::Keys,
    ConsentPermission::Machines,
];

pub fn parse_scope_list(value: &Value) -> Option<Vec<String>> {
    if let Value::Array(values) = value {
        let joined = values
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        return parse_scope_list(&Value::String(joined));
    }
    let Value::String(value) = value else {
        return None;
    };
    if value.is_empty() {
        return None;
    }
    let items: Vec<String> = value
        .split(|character: char| character.is_whitespace() || character == ',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect();
    (!items.is_empty()).then_some(items)
}

pub fn is_client_metadata_url(client_id: Option<&str>) -> bool {
    client_id.is_some_and(|client_id| client_id.starts_with("https://"))
}

fn js_math_round(value: f64) -> f64 {
    if !value.is_finite() {
        return value;
    }
    (value + 0.5).floor()
}

pub fn expiry_days_to_expires_in(expiry_days: Option<f64>) -> Option<f64> {
    expiry_days.map(|days| js_math_round(days * SECONDS_PER_DAY))
}

pub fn validate_api_key_expires_in(seconds: f64, now_ms: f64) -> ValidationResult {
    require(
        seconds.is_finite() && seconds.fract() == 0.0 && seconds > 0.0,
        "expiresIn must be a positive whole number of seconds",
    )?;
    let deadline = now_ms + seconds * 1000.0;
    require(
        deadline.is_finite() && deadline.abs() <= MAX_JAVASCRIPT_DATE_MS,
        "Expiry is outside the supported date range",
    )
}

pub fn is_valid_pkce_s256_challenge(value: &str) -> bool {
    value.len() == 43
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
}

pub fn sanitize_authorize_account_permissions(
    permissions: Option<&[String]>,
) -> Option<Vec<ConsentPermission>> {
    let permissions = permissions.filter(|permissions| !permissions.is_empty())?;
    let mut seen = BTreeSet::new();
    let mut sanitized = Vec::new();
    for permission in permissions {
        let permission = match permission.as_str() {
            "profile" => ConsentPermission::Profile,
            "usage" => ConsentPermission::Usage,
            "keys" => ConsentPermission::Keys,
            "machines" => ConsentPermission::Machines,
            _ => continue,
        };
        if seen.insert(permission) {
            sanitized.push(permission);
        }
    }
    (!sanitized.is_empty()).then_some(sanitized)
}

pub fn get_preselected_consent_permissions(
    permissions: Option<&[String]>,
) -> Option<Vec<ConsentPermission>> {
    let preselected: Vec<_> = sanitize_authorize_account_permissions(permissions)?
        .into_iter()
        .filter(|permission| {
            !matches!(
                permission,
                ConsentPermission::Keys | ConsentPermission::Machines
            )
        })
        .collect();
    (!preselected.is_empty()).then_some(preselected)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeDefaultsInput {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub models: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub budget: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub expiry: Field<f64>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub permissions: Field<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeInitialPermissions {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub allowed_models: Field<Vec<String>>,
    pub pollen_budget: f64,
    pub expiry_days: f64,
    pub account_permissions: Option<Vec<ConsentPermission>>,
}

fn js_min(left: f64, right: f64) -> f64 {
    if left.is_nan() || right.is_nan() {
        f64::NAN
    } else {
        left.min(right)
    }
}

fn js_max(left: f64, right: f64) -> f64 {
    if left.is_nan() || right.is_nan() {
        f64::NAN
    } else {
        left.max(right)
    }
}

pub fn get_authorize_initial_permissions(
    input: &AuthorizeDefaultsInput,
) -> AuthorizeInitialPermissions {
    let budget = match &input.budget {
        Field::Value(budget) => *budget,
        Field::Undefined | Field::Null => DEFAULT_CONSENT_BUDGET,
    };
    let expiry_days = match &input.expiry {
        Field::Value(expiry) => *expiry,
        Field::Undefined | Field::Null => DEFAULT_CONSENT_EXPIRY_DAYS,
    };
    let permissions = match &input.permissions {
        Field::Value(permissions) => Some(permissions.as_slice()),
        Field::Undefined | Field::Null => None,
    };
    AuthorizeInitialPermissions {
        allowed_models: input.models.clone(),
        pollen_budget: js_max(0.0, js_min(budget, MAX_LINK_CONSENT_BUDGET)),
        expiry_days,
        account_permissions: get_preselected_consent_permissions(permissions),
    }
}

pub fn get_granted_oauth_scope(
    requested: &BTreeSet<String>,
    account_permissions: &[String],
) -> Option<String> {
    if requested.is_empty() {
        return None;
    }
    let mut scopes = Vec::new();
    if requested.contains("generate") {
        scopes.push("generate".to_string());
    }
    scopes.extend(account_permissions.iter().cloned());
    Some(scopes.join(" "))
}

fn clean_redirect_uris(metadata: Option<&CallerMetadata>) -> Vec<String> {
    let Some(metadata) = metadata else {
        return Vec::new();
    };
    match &metadata.redirect_uris {
        Field::Value(uris) => uris
            .iter()
            .map(|uri| uri.trim().to_string())
            .filter(|uri| !uri.is_empty())
            .collect(),
        Field::Undefined | Field::Null => Vec::new(),
    }
}

/// Pure allowlist projection used by API-key creation. Server-controlled
/// metadata is deliberately not accepted from the caller.
pub fn pick_caller_metadata(metadata: Option<&CallerMetadata>, is_publishable: bool) -> JsonObject {
    let mut output = JsonObject::new();
    let redirect_uris = clean_redirect_uris(metadata);
    if is_publishable && !redirect_uris.is_empty() {
        output.insert(
            "redirectUris".to_string(),
            Value::Array(redirect_uris.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(metadata) = metadata {
        for (name, value) in [
            ("redirectOrigin", &metadata.redirect_origin),
            ("deviceUserCode", &metadata.device_user_code),
            ("description", &metadata.description),
        ] {
            if let Field::Value(value) = value {
                output.insert(name.to_string(), Value::String(value.clone()));
            }
        }
    }
    if is_publishable {
        let earnings_enabled = metadata
            .is_some_and(|metadata| matches!(&metadata.earnings_enabled, Field::Value(true)));
        output.insert("earningsEnabled".to_string(), Value::Bool(earnings_enabled));
    }
    output
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiKeyCreationPlanInput {
    pub key_type: ApiKeyType,
    pub requested_expires_in: Option<f64>,
    /// Fixed deadline in milliseconds since the Unix epoch.
    pub requested_expires_at_ms: Option<f64>,
    pub pollen_budget: Option<f64>,
    pub quest_pollen_only: bool,
    pub account_permissions: Option<Vec<String>>,
    pub metadata: Option<CallerMetadata>,
    pub default_created_via: String,
    pub created_by_api_key_id: Option<String>,
    pub origin_app_key_id: Option<String>,
    pub sign_in_app: Option<String>,
    /// Resolved by the caller; no model database lookup occurs in this crate.
    pub resolved_model_permissions: Option<Vec<String>>,
    /// Verified client attribution, when a client ID was bound by the caller.
    pub verified_client_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiKeyCreationPlan {
    pub prefix: String,
    pub effective_pollen_budget: Option<f64>,
    pub quest_pollen_only: bool,
    pub byop_client_key_id: Option<String>,
    pub caller_metadata: JsonObject,
    pub base_metadata: JsonObject,
    pub expires_at_ms: Option<f64>,
    pub expires_in: Option<f64>,
    pub permissions: BTreeMap<String, Vec<String>>,
}

impl ApiKeyCreationPlanInput {
    pub fn plan(self, now_ms: f64) -> Result<ApiKeyCreationPlan, ValidationError> {
        let is_publishable = self.key_type == ApiKeyType::Publishable;
        if is_publishable && self.pollen_budget.is_some_and(|budget| budget != 0.0) {
            return Err(ValidationError::new(
                "Publishable keys must have a budget of 0",
            ));
        }
        if let Some(expires_in) = self.requested_expires_in {
            validate_api_key_expires_in(expires_in, now_ms)?;
        }
        if let Some(expires_at) = self.requested_expires_at_ms {
            if !expires_at.is_finite() || expires_at.abs() > MAX_JAVASCRIPT_DATE_MS {
                return Err(ValidationError::new(
                    "Expiry is outside the supported date range",
                ));
            }
        }
        if let Some(metadata) = &self.metadata {
            metadata.validate()?;
        }
        let caller_metadata = pick_caller_metadata(self.metadata.as_ref(), is_publishable);
        if let Some(Value::Array(uris)) = caller_metadata.get("redirectUris") {
            for uri in uris.iter().filter_map(Value::as_str) {
                validate_redirect_uri_format(uri)?;
            }
        }
        let mut permissions = BTreeMap::new();
        if !is_publishable {
            if let Some(models) = self.resolved_model_permissions {
                permissions.insert("models".to_string(), models);
            }
            if let Some(account) =
                sanitize_authorize_account_permissions(self.account_permissions.as_deref())
            {
                permissions.insert(
                    "account".to_string(),
                    account
                        .into_iter()
                        .map(|permission| match permission {
                            ConsentPermission::Profile => "profile",
                            ConsentPermission::Usage => "usage",
                            ConsentPermission::Keys => "keys",
                            ConsentPermission::Machines => "machines",
                        })
                        .map(str::to_string)
                        .collect(),
                );
            }
        }
        let expires_at_ms = self
            .requested_expires_at_ms
            .map(|expires_at| (expires_at / 1000.0).floor() * 1000.0);
        let expires_in = match expires_at_ms {
            Some(expires_at) => Some(((expires_at - now_ms) / 1000.0).ceil().max(1.0)),
            None => self.requested_expires_in,
        };
        let mut base_metadata = caller_metadata.clone();
        base_metadata.insert(
            "keyType".to_string(),
            Value::String(
                match self.key_type {
                    ApiKeyType::Secret => "secret",
                    ApiKeyType::Publishable => "publishable",
                }
                .to_string(),
            ),
        );
        base_metadata.insert(
            "createdVia".to_string(),
            Value::String(self.default_created_via),
        );
        for (name, value) in [
            ("createdByApiKeyId", self.created_by_api_key_id),
            ("originAppKeyId", self.origin_app_key_id),
            ("signInApp", self.sign_in_app),
        ] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                base_metadata.insert(name.to_string(), Value::String(value));
            }
        }
        Ok(ApiKeyCreationPlan {
            prefix: if is_publishable { "pk" } else { "sk" }.to_string(),
            effective_pollen_budget: if is_publishable {
                Some(0.0)
            } else {
                self.pollen_budget
            },
            quest_pollen_only: self.quest_pollen_only,
            byop_client_key_id: if is_publishable {
                None
            } else {
                self.verified_client_id
            },
            caller_metadata,
            base_metadata,
            expires_at_ms,
            expires_in,
            permissions,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_and_scope_helpers_match_whole_second_behavior() {
        assert_eq!(expiry_days_to_expires_in(Some(0.5)), Some(43_200.0));
        assert!(validate_api_key_expires_in(60.0, 0.0).is_ok());
        assert!(validate_api_key_expires_in(1.5, 0.0).is_err());
        assert_eq!(
            parse_scope_list(&Value::Array(vec![
                Value::String("usage keys".to_string()),
                Value::String("profile".to_string()),
            ])),
            Some(vec![
                "usage".to_string(),
                "keys".to_string(),
                "profile".to_string()
            ])
        );
        assert!(is_valid_pkce_s256_challenge(&"a".repeat(43)));
        assert!(!is_valid_pkce_s256_challenge(&"a".repeat(42)));
    }

    #[test]
    fn authorize_defaults_preserve_empty_scope_and_clamp_budget() {
        let requested = BTreeSet::from(["other".to_string()]);
        assert_eq!(
            get_granted_oauth_scope(&requested, &[]),
            Some(String::new())
        );
        assert_eq!(get_granted_oauth_scope(&BTreeSet::new(), &[]), None);
        let defaults = get_authorize_initial_permissions(&AuthorizeDefaultsInput {
            budget: Field::Value(99.0),
            permissions: Field::Value(vec!["keys".to_string(), "usage".to_string()]),
            ..Default::default()
        });
        assert_eq!(defaults.pollen_budget, MAX_LINK_CONSENT_BUDGET);
        assert_eq!(defaults.expiry_days, DEFAULT_CONSENT_EXPIRY_DAYS);
        assert_eq!(
            defaults.account_permissions,
            Some(vec![ConsentPermission::Usage])
        );
    }

    #[test]
    fn key_plan_is_pure_and_enforces_publishable_budget() {
        let input = ApiKeyCreationPlanInput {
            key_type: ApiKeyType::Publishable,
            requested_expires_in: Some(60.0),
            requested_expires_at_ms: None,
            pollen_budget: Some(1.0),
            quest_pollen_only: false,
            account_permissions: None,
            metadata: None,
            default_created_via: "test".to_string(),
            created_by_api_key_id: None,
            origin_app_key_id: None,
            sign_in_app: None,
            resolved_model_permissions: None,
            verified_client_id: None,
        };
        assert!(input.clone().plan(0.0).is_err());
        let input = ApiKeyCreationPlanInput {
            pollen_budget: Some(0.0),
            ..input
        };
        let plan = input.plan(0.0).unwrap();
        assert_eq!(plan.prefix, "pk");
        assert_eq!(plan.effective_pollen_budget, Some(0.0));
        assert_eq!(plan.base_metadata["keyType"], "publishable");
        assert!(!plan.base_metadata.contains_key("plaintextKey"));
    }

    #[test]
    fn caller_metadata_projection_drops_server_controlled_fields() {
        let metadata = CallerMetadata {
            redirect_uris: Field::Value(vec![" https://example.com/cb ".to_string()]),
            requested_client_id: Field::Value("pk_secret_do_not_copy".to_string()),
            earnings_enabled: Field::Value(true),
            ..Default::default()
        };
        let projected = pick_caller_metadata(Some(&metadata), true);
        assert_eq!(projected["redirectUris"][0], "https://example.com/cb");
        assert_eq!(projected["earningsEnabled"], true);
        assert!(projected.get("requestedClientId").is_none());
    }
}
