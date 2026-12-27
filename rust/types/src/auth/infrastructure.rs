use std::cell::RefCell;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    redirect_uri_matches_allowlist, ApiKeyCreationPlan, ApiKeyCreationPlanInput, ApiKeyType,
    CallerMetadata,
};
use crate::{Field, JsonObject, ValidationError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientKeyAttribution {
    pub client_id: String,
    pub redirect_uris: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceCodeStatus {
    Pending,
    Consumed,
    Revoked,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeviceCode {
    pub client_id: String,
    pub status: DeviceCodeStatus,
    pub expires_at_ms: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiKeyCreateRequest {
    pub name: String,
    pub user_id: String,
    pub plan: ApiKeyCreationPlan,
}

/// The plaintext key is returned only to the caller of the credential adapter.
/// It is intentionally not serializable or logged by this crate.
#[derive(Clone, PartialEq, Eq)]
pub struct CreatedApiKey {
    pub id: String,
    pub key: String,
}

/// Explicit boundary for the infrastructure operations in createApiKeyForUser.
/// Implementations can be local mocks or separately authorized service adapters.
pub trait ApiKeyInfrastructure {
    fn find_client_key(
        &self,
        client_id: &str,
    ) -> Result<Option<ClientKeyAttribution>, ValidationError>;

    fn find_device_code(&self, user_code: &str) -> Result<Option<DeviceCode>, ValidationError>;

    fn create_api_key(
        &self,
        request: ApiKeyCreateRequest,
    ) -> Result<CreatedApiKey, ValidationError>;

    fn update_api_key_metadata(
        &self,
        key_id: &str,
        metadata: JsonObject,
    ) -> Result<(), ValidationError>;
}

/// Single-threaded, in-memory infrastructure for local tests and examples.
/// It never generates real credentials or contacts D1/device services.
#[derive(Default)]
pub struct InMemoryApiKeyInfrastructure {
    pub clients: BTreeMap<String, ClientKeyAttribution>,
    pub devices: BTreeMap<String, DeviceCode>,
    requests: RefCell<Vec<ApiKeyCreateRequest>>,
    metadata: RefCell<BTreeMap<String, JsonObject>>,
}

impl InMemoryApiKeyInfrastructure {
    pub fn new(
        clients: BTreeMap<String, ClientKeyAttribution>,
        devices: BTreeMap<String, DeviceCode>,
    ) -> Self {
        Self {
            clients,
            devices,
            ..Default::default()
        }
    }

    pub fn requests(&self) -> Vec<ApiKeyCreateRequest> {
        self.requests.borrow().clone()
    }

    pub fn metadata(&self, key_id: &str) -> Option<JsonObject> {
        self.metadata.borrow().get(key_id).cloned()
    }
}

impl ApiKeyInfrastructure for InMemoryApiKeyInfrastructure {
    fn find_client_key(
        &self,
        client_id: &str,
    ) -> Result<Option<ClientKeyAttribution>, ValidationError> {
        Ok(self.clients.get(client_id).cloned())
    }

    fn find_device_code(&self, user_code: &str) -> Result<Option<DeviceCode>, ValidationError> {
        Ok(self.devices.get(user_code).cloned())
    }

    fn create_api_key(
        &self,
        request: ApiKeyCreateRequest,
    ) -> Result<CreatedApiKey, ValidationError> {
        let sequence = self.requests.borrow().len() + 1;
        let id = format!("mock-key-{sequence}");
        let key = format!("mock-key-not-a-credential-{sequence}");
        self.requests.borrow_mut().push(request);
        Ok(CreatedApiKey { id, key })
    }

    fn update_api_key_metadata(
        &self,
        key_id: &str,
        metadata: JsonObject,
    ) -> Result<(), ValidationError> {
        self.metadata
            .borrow_mut()
            .insert(key_id.to_string(), metadata);
        Ok(())
    }
}

pub struct CreateApiKeyInput {
    pub name: String,
    pub user_id: String,
    pub key: ApiKeyCreationPlanInput,
}

fn resolve_client_attribution(
    metadata: Option<&CallerMetadata>,
    infrastructure: &dyn ApiKeyInfrastructure,
    now_ms: f64,
) -> Result<Option<String>, ValidationError> {
    let Some(metadata) = metadata else {
        return Ok(None);
    };
    let Field::Value(requested_client_id) = &metadata.requested_client_id else {
        return Ok(None);
    };
    let client = infrastructure
        .find_client_key(requested_client_id)?
        .ok_or_else(|| ValidationError::new("Invalid client_id"))?;
    if let Field::Value(user_code) = &metadata.device_user_code {
        let device = infrastructure
            .find_device_code(&user_code.to_uppercase())?
            .ok_or_else(|| ValidationError::new("client_id mismatch"))?;
        if device.client_id != *requested_client_id
            || device.status != DeviceCodeStatus::Pending
            || !device.expires_at_ms.is_finite()
            || device.expires_at_ms < now_ms
        {
            return Err(ValidationError::new("client_id mismatch"));
        }
        return Ok(Some(client.client_id));
    }
    let Field::Value(redirect_uri) = &metadata.redirect_uri else {
        return Err(ValidationError::new(
            "redirect_uri is required when client_id is provided",
        ));
    };
    if !redirect_uri_matches_allowlist(redirect_uri, Some(client.redirect_uris.as_slice()), false) {
        return Err(ValidationError::new(
            "redirect_uri not in allowlist for this client_id",
        ));
    }
    Ok(Some(client.client_id))
}

/// Run the pure planning and validation flow with injected infrastructure.
/// No D1, auth-client, device service, or credential generator is embedded here.
pub fn create_api_key_for_user(
    input: CreateApiKeyInput,
    infrastructure: &dyn ApiKeyInfrastructure,
    now_ms: f64,
) -> Result<CreatedApiKey, ValidationError> {
    let CreateApiKeyInput {
        name,
        user_id,
        mut key,
    } = input;
    let is_publishable = key.key_type == ApiKeyType::Publishable;
    key.verified_client_id =
        resolve_client_attribution(key.metadata.as_ref(), infrastructure, now_ms)?;
    let plan = key.plan(now_ms)?;
    let created = infrastructure.create_api_key(ApiKeyCreateRequest {
        name,
        user_id,
        plan: plan.clone(),
    })?;
    if created.id.is_empty() || created.key.is_empty() {
        return Err(ValidationError::new("Failed to create API key"));
    }
    let mut final_metadata = plan.base_metadata;
    if is_publishable {
        final_metadata.insert(
            "plaintextKey".to_string(),
            Value::String(created.key.clone()),
        );
    }
    infrastructure.update_api_key_metadata(&created.id, final_metadata)?;
    Ok(created)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mock_infrastructure(
        client: Option<ClientKeyAttribution>,
        device: Option<DeviceCode>,
    ) -> InMemoryApiKeyInfrastructure {
        let clients = client
            .into_iter()
            .map(|client| (client.client_id.clone(), client))
            .collect();
        let devices = device
            .into_iter()
            .map(|device| ("ABC".to_string(), device))
            .collect();
        InMemoryApiKeyInfrastructure::new(clients, devices)
    }

    fn input(key_type: ApiKeyType, metadata: CallerMetadata) -> CreateApiKeyInput {
        CreateApiKeyInput {
            name: "mock key".to_string(),
            user_id: "user-1".to_string(),
            key: ApiKeyCreationPlanInput {
                key_type,
                requested_expires_in: Some(60.0),
                requested_expires_at_ms: None,
                pollen_budget: Some(if key_type == ApiKeyType::Publishable {
                    0.0
                } else {
                    1.0
                }),
                quest_pollen_only: false,
                account_permissions: None,
                metadata: Some(metadata),
                default_created_via: "mock".to_string(),
                created_by_api_key_id: None,
                origin_app_key_id: None,
                sign_in_app: None,
                resolved_model_permissions: Some(Vec::new()),
                verified_client_id: None,
            },
        }
    }

    #[test]
    fn publishable_flow_uses_mock_client_and_credential_adapters() {
        let metadata = CallerMetadata {
            redirect_uris: Field::Value(vec!["https://app.example/cb".to_string()]),
            redirect_uri: Field::Value("https://app.example/cb?state=1".to_string()),
            requested_client_id: Field::Value("pk_client".to_string()),
            ..Default::default()
        };
        let infrastructure = mock_infrastructure(
            Some(ClientKeyAttribution {
                client_id: "pk_client".to_string(),
                redirect_uris: vec!["https://app.example/cb".to_string()],
            }),
            None,
        );
        let created = create_api_key_for_user(
            input(ApiKeyType::Publishable, metadata),
            &infrastructure,
            0.0,
        )
        .unwrap();
        assert_eq!(created.id, "mock-key-1");
        let request = infrastructure.requests().pop().unwrap();
        assert_eq!(request.plan.byop_client_key_id, None);
        let metadata = infrastructure.metadata("mock-key-1").unwrap();
        assert_eq!(metadata["plaintextKey"], "mock-key-not-a-credential-1");
    }

    #[test]
    fn device_flow_checks_pending_attribution_before_creation() {
        let metadata = CallerMetadata {
            requested_client_id: Field::Value("pk_client".to_string()),
            device_user_code: Field::Value("abc".to_string()),
            ..Default::default()
        };
        let infrastructure = mock_infrastructure(
            Some(ClientKeyAttribution {
                client_id: "pk_client".to_string(),
                redirect_uris: vec![],
            }),
            Some(DeviceCode {
                client_id: "pk_client".to_string(),
                status: DeviceCodeStatus::Pending,
                expires_at_ms: 1_000.0,
            }),
        );
        create_api_key_for_user(input(ApiKeyType::Secret, metadata), &infrastructure, 0.0).unwrap();
        let request = infrastructure.requests().pop().unwrap();
        assert_eq!(
            request.plan.byop_client_key_id.as_deref(),
            Some("pk_client")
        );
        let metadata = infrastructure.metadata("mock-key-1").unwrap();
        assert!(metadata.get("plaintextKey").is_none());
    }

    #[test]
    fn device_mismatch_prevents_credential_creation() {
        let metadata = CallerMetadata {
            requested_client_id: Field::Value("pk_client".to_string()),
            device_user_code: Field::Value("abc".to_string()),
            ..Default::default()
        };
        let infrastructure = mock_infrastructure(
            Some(ClientKeyAttribution {
                client_id: "pk_client".to_string(),
                redirect_uris: vec![],
            }),
            Some(DeviceCode {
                client_id: "other-client".to_string(),
                status: DeviceCodeStatus::Pending,
                expires_at_ms: 1_000.0,
            }),
        );
        let error =
            create_api_key_for_user(input(ApiKeyType::Secret, metadata), &infrastructure, 0.0)
                .err()
                .unwrap();
        assert_eq!(error.message(), "client_id mismatch");
        assert!(infrastructure.requests().is_empty());
    }
}
