use std::collections::BTreeSet;

use reqwest::header::AUTHORIZATION;
use serde_json::Value;

use pollinations_types::sdk::{ModelInfo, DEFAULT_BASE_URL};

use super::{endpoint_on, make_error, normalize_base_url, transport_error, PollinationsClient};
use crate::Result;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FetchModelCatalogOptions {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModelCatalog {
    pub models: Vec<ModelInfo>,
    pub allowed_model_ids: BTreeSet<String>,
}

/// Fetch the public model catalog and, when a key is supplied, the key's
/// allowed catalog from the same endpoint. The two responses are intentionally
/// separate because the gateway returns different lists for the two calls.
pub async fn fetch_model_catalog(options: FetchModelCatalogOptions) -> Result<ModelCatalog> {
    let http = reqwest::Client::builder()
        .build()
        .map_err(transport_error)?;
    fetch_model_catalog_with_http(
        http,
        normalize_base_url(
            options
                .base_url
                .unwrap_or_else(|| DEFAULT_BASE_URL.to_string()),
        ),
        options.api_key,
    )
    .await
}

impl PollinationsClient {
    /// Fetch a catalog using this client's base URL and API key.
    pub async fn model_catalog(&self) -> Result<ModelCatalog> {
        fetch_model_catalog_with_http(
            self.http.clone(),
            self.base_url.clone(),
            Some(self.api_key.clone()),
        )
        .await
    }
}

async fn fetch_model_catalog_with_http(
    http: reqwest::Client,
    base_url: String,
    api_key: Option<String>,
) -> Result<ModelCatalog> {
    let models = fetch_catalog_models(&http, &base_url, None).await?;
    let allowed_models = match api_key.filter(|key| !key.is_empty()) {
        Some(api_key) => fetch_catalog_models(&http, &base_url, Some(&api_key)).await?,
        None => Vec::new(),
    };
    let allowed_model_ids = allowed_models
        .into_iter()
        .map(|model| model.id.unwrap_or(model.name))
        .collect();
    Ok(ModelCatalog {
        models,
        allowed_model_ids,
    })
}

async fn fetch_catalog_models(
    http: &reqwest::Client,
    base_url: &str,
    api_key: Option<&str>,
) -> Result<Vec<ModelInfo>> {
    let mut request = http.get(endpoint_on(base_url, "/models"));
    if let Some(api_key) = api_key {
        request = request.header(AUTHORIZATION, format!("Bearer {api_key}"));
    }
    let response = request
        .send()
        .await
        .map_err(|error| catalog_error(error.to_string(), 0))?;
    let status = response.status();
    if !status.is_success() {
        return Err(catalog_error(
            "Failed to fetch model catalog from /models",
            status.as_u16(),
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| catalog_error(error.to_string(), 0))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| catalog_error("Model catalog returned invalid JSON", 502))?;
    if !value.is_array() {
        return Err(catalog_error(
            "Model catalog endpoint /models returned a non-array response",
            502,
        ));
    }
    serde_json::from_value(value)
        .map_err(|_| catalog_error("Model catalog returned an invalid model", 502))
}

fn catalog_error(
    message: impl Into<String>,
    status: u16,
) -> pollinations_types::sdk::PollinationsError {
    make_error(message, "MODEL_CATALOG", status)
}
