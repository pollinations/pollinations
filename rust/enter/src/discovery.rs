use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::HeaderMap,
    response::Response,
    Json,
};
use serde_json::{json, Value};

use crate::{
    model::{CreatePromptAgentInput, UpdatePromptAgentPatch},
    operations,
    routes::{authenticate, json_response, require_permission},
    shared::sdk::account::AccountPermission,
    AppState, Error,
};

pub async fn apps(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    let apps = match principal.account.github_id {
        Some(github_id) => state.persistence.list_apps(github_id)?,
        None => Vec::new(),
    };
    Ok(json_response(json!({ "apps": apps })))
}

pub async fn sites(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Machines)?;
    let response = state.persistence.list_sites(&principal.account.id)?;
    Ok(json_response(response))
}

pub async fn agents(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let agents = state.persistence.list_agents(&principal.account.id)?;
    Ok(json_response(json!({ "data": agents })))
}

pub async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Value>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let Json(value) = payload.map_err(|_| Error::bad_request("invalid agent create"))?;
    if value.get("type").and_then(Value::as_str) == Some("code_agent") {
        return operations::create_code_agent(&state, &principal, value);
    }
    let input: CreatePromptAgentInput =
        serde_json::from_value(value).map_err(|_| Error::bad_request("invalid agent create"))?;
    input.validate().map_err(Error::bad_request)?;
    if principal.account.github_username.is_none() {
        return Err(Error::bad_request(
            "Connect GitHub on your account page to create or publish an agent.",
        ));
    }
    if input.visibility == "public" && !principal.account.community_endpoints_allowed {
        return Err(Error::forbidden(
            "Only public agents need publisher approval.",
        ));
    }
    if !state
        .model_registry
        .is_model_allowed(&input.base_model, &principal.account.id)?
    {
        return Err(Error::bad_request("model is not available"));
    }
    operations::enforce_rate_limit(
        &state,
        &format!("community-create:{}", principal.account.id),
        60,
        60,
    )?;
    let name = input.name.trim().to_owned();
    if let Some(existing) = state
        .persistence
        .list_agents(&principal.account.id)?
        .into_iter()
        .find(|agent| agent.name.as_str() == name.as_str())
    {
        return Err(Error::conflict(format!(
            "Community model name is already registered (id: {})",
            existing.id
        )));
    }
    let agent = state
        .persistence
        .create_agent(&principal.account.id, input)?;
    Ok(json_response(agent))
}

pub async fn agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let agent = state
        .persistence
        .get_agent(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("Agent not found"))?;
    Ok(json_response(agent))
}

pub async fn delete_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let existing = state
        .persistence
        .get_agent(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("Agent not found"))?;
    if existing.r#type == "code_agent" {
        return operations::delete_code_agent_record(&state, &principal, &id, existing);
    }
    if existing.r#type != "prompt_agent" {
        return Err(Error::not_found("Agent not found"));
    }
    operations::enforce_rate_limit(
        &state,
        &format!("deployment-delete:{}", principal.account.id),
        60,
        60,
    )?;
    if !state.persistence.delete_agent(&principal.account.id, &id)? {
        return Err(Error::not_found("Agent not found"));
    }
    Ok(json_response(json!({ "id": id })))
}

pub async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let Json(value) = payload.map_err(|_| Error::bad_request("invalid agent patch"))?;
    // Parse and validate the prompt shape before looking up the record, matching
    // the original route's validation order. Code-agent patches are parsed again
    // by their own strict schema after the record type is known.
    let patch: UpdatePromptAgentPatch = serde_json::from_value(value.clone())
        .map_err(|_| Error::bad_request("invalid agent patch"))?;
    patch.validate().map_err(Error::bad_request)?;
    let existing = state
        .persistence
        .get_agent(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("Agent not found"))?;
    if existing.r#type == "code_agent" {
        return operations::update_code_agent(&state, &principal, &id, value, existing);
    }
    if existing.r#type != "prompt_agent" {
        return Err(Error::not_found("Agent not found"));
    }
    operations::enforce_rate_limit(
        &state,
        &format!("agent-update:{}", principal.account.id),
        60,
        60,
    )?;
    if let crate::shared::Field::Value(model) = &patch.base_model {
        if !state
            .model_registry
            .is_model_allowed(model, &principal.account.id)?
        {
            return Err(Error::bad_request("model is not available"));
        }
    }
    let has_identity_patch = matches!(&patch.name, crate::shared::Field::Value(_))
        || matches!(&patch.visibility, crate::shared::Field::Value(_));
    if has_identity_patch {
        let name = match &patch.name {
            crate::shared::Field::Value(value) => value.trim().to_owned(),
            _ => existing.name.clone(),
        };
        let visibility = match &patch.visibility {
            crate::shared::Field::Value(value) => value.clone(),
            _ => existing.visibility.clone(),
        };
        if principal.account.github_username.is_none() && visibility != "private" {
            return Err(Error::bad_request(
                "Connect GitHub on your account page to create or publish an agent.",
            ));
        }
        if visibility == "public" && !principal.account.community_endpoints_allowed {
            return Err(Error::forbidden(
                "Only public agents need publisher approval.",
            ));
        }
        if let Some(conflict) = state
            .persistence
            .list_agents(&principal.account.id)?
            .into_iter()
            .find(|agent| agent.id.as_str() != id.as_str() && agent.name.as_str() == name.as_str())
        {
            return Err(Error::conflict(format!(
                "Community model name is already registered (id: {})",
                conflict.id
            )));
        }
    }
    let agent = state
        .persistence
        .update_agent(&principal.account.id, &id, patch)?
        .ok_or_else(|| Error::not_found("Agent not found"))?;
    Ok(json_response(agent))
}
