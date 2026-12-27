use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{json, Value};

use crate::{
    adapters::{adapter_error, request_from_axum, AdapterRequest, AdapterResponse},
    auth::require_api_key,
    job_store::{owner_id, record_json, request_identity, JobError, JobRecord, StoredResult},
    middleware::request_origin,
    text, AppState,
};

const MAX_BODY_BYTES: usize = 100 * 1024 * 1024;

pub async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let origin = request_origin(&state, &request);
    let path = request.uri().path().to_owned();
    let mut request = match request_from_axum(request, MAX_BODY_BYTES).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    if let Err(response) = prepare_request(&state, &path, &mut request) {
        return response.into_response();
    }
    let asynchronous = request.header("prefer").is_some_and(|value| {
        value
            .split(',')
            .any(|preference| preference.trim().eq_ignore_ascii_case("respond-async"))
    });
    if asynchronous && state.job_store.is_some() {
        return submit_local_job(state, request, origin).await;
    }

    match state.gen_adapter.send(request).await {
        Ok(mut response) => {
            if asynchronous && response.status == StatusCode::ACCEPTED.as_u16() {
                normalize_async_response(&mut response, &origin);
            }
            response.into_response()
        }
        Err(error) => adapter_error(error).into_response(),
    }
}

async fn submit_local_job(state: AppState, request: AdapterRequest, origin: String) -> Response {
    let store = state.job_store.clone().expect("local job store");
    let api_key = match require_api_key(&request) {
        Ok(key) => key,
        Err(response) => return response.into_response(),
    };
    let owner = owner_id(&api_key);
    let (job_id, cache_key) = request_identity(&request, &owner);
    match store.cached(&cache_key) {
        Ok(Some(result)) => {
            let mut response = crate::jobs::stored_result_response(
                result,
                &request.method,
                request.header("range"),
            );
            response
                .headers_mut()
                .insert("x-cache", axum::http::HeaderValue::from_static("HIT"));
            return response;
        }
        Ok(None) => {}
        Err(error) => return adapter_error(error).into_response(),
    }

    let record = JobRecord::new(job_id.clone(), job_id, cache_key, owner);
    let submission = match store.submit(record) {
        Ok(submission) => submission,
        Err(error) => return adapter_error(error).into_response(),
    };
    let record = submission.record;
    if submission.created {
        let task_state = state.clone();
        let task_request = request.clone();
        let job_id = record.id.clone();
        let owner = record.owner.clone();
        tokio::spawn(async move {
            execute_local_job(task_state, task_request, job_id, owner).await;
        });
    }

    let status_url = format!("{origin}/v1/jobs/{}", record.id);
    let mut value = record_json(&record, &origin);
    value["status_url"] = json!(status_url);
    let mut response = AdapterResponse::json(202, value);
    response.set_header("location", status_url);
    response.set_header("retry-after", "5");
    response.set_header("preference-applied", "respond-async");
    response.set_header("cache-control", "private, no-store");
    response.into_response()
}

async fn execute_local_job(state: AppState, request: AdapterRequest, id: String, owner: String) {
    let outcome = match state.gen_adapter.send(request).await {
        Ok(response) if (200..300).contains(&response.status) && response.status != 202 => {
            Ok(StoredResult::from_adapter(response))
        }
        Ok(response) => Err(JobError {
            status: response.status,
            message: format!("Provider returned HTTP {}", response.status),
        }),
        Err(error) => Err(JobError {
            status: 502,
            message: error.message,
        }),
    };
    if let Some(store) = state.job_store.clone() {
        if let Err(error) = store.complete(&id, &owner, outcome) {
            tracing::warn!(%error, "failed to persist local generation job");
        }
    }
}

fn prepare_request(
    state: &AppState,
    path: &str,
    request: &mut AdapterRequest,
) -> Result<(), AdapterResponse> {
    prepare_query_model(state, path, request);
    let is_json = request
        .header("content-type")
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("application/json"));
    if !is_json || request.body.is_empty() {
        return Ok(());
    }
    let mut value: Value = serde_json::from_slice(&request.body).map_err(|error| {
        AdapterResponse::json(
            StatusCode::BAD_REQUEST.as_u16(),
            json!({"error": {"message": format!("Invalid JSON: {error}")}}),
        )
    })?;
    let Some(object) = value.as_object_mut() else {
        return Ok(());
    };
    let Some(model) = object
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return Ok(());
    };
    if let Ok(models) = resolve_models(state, path, &model) {
        object.insert("model".to_owned(), json!(models.join(",")));
        request.body = serde_json::to_vec(&value).unwrap_or_else(|_| request.body.clone());
    }
    Ok(())
}

fn prepare_query_model(state: &AppState, path: &str, request: &mut AdapterRequest) {
    let Some((base, query)) = request.path.split_once('?') else {
        return;
    };
    let pairs = url::form_urlencoded::parse(query.as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect::<Vec<_>>();
    let Some(model) = pairs
        .iter()
        .find(|(key, _)| key == "model")
        .map(|(_, value)| value.clone())
    else {
        return;
    };
    let Ok(models) = resolve_models(state, path, &model) else {
        return;
    };
    let replacement = models.join(",");
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    let mut replaced = false;
    for (key, value) in pairs {
        if key == "model" {
            if !replaced {
                serializer.append_pair(&key, &replacement);
                replaced = true;
            }
        } else {
            serializer.append_pair(&key, &value);
        }
    }
    request.path = format!("{base}?{}", serializer.finish());
}

fn resolve_models(state: &AppState, path: &str, model: &str) -> Result<Vec<String>, String> {
    let endpoints: &[&str] = if path.starts_with("/video/") {
        &["/video/{prompt}", "/v1/images/generations"]
    } else if path.starts_with("/3d/") {
        &["/3d/{prompt}"]
    } else if path.starts_with("/audio/") {
        &["/audio/{text}"]
    } else if path.starts_with("/v1/audio/") {
        &["/v1/audio/speech", "/audio/{text}"]
    } else if path.starts_with("/v1/images/edits") {
        &["/v1/images/edits", "/v1/images/generations"]
    } else {
        &["/v1/images/generations", "/image/{prompt}"]
    };
    endpoints
        .iter()
        .find_map(|endpoint| text::resolve_models(state, model, endpoint).ok())
        .ok_or_else(|| format!("Model '{model}' not found"))
}

fn normalize_async_response(response: &mut AdapterResponse, origin: &str) {
    response.set_header("preference-applied", "respond-async");
    if response.header("retry-after").is_none() {
        response.set_header("retry-after", "5");
    }
    let Ok(mut value) = serde_json::from_slice::<Value>(&response.body) else {
        return;
    };
    let Some(id) = value.get("id").and_then(Value::as_str).map(str::to_owned) else {
        return;
    };
    let status_url = format!("{origin}/v1/jobs/{id}");
    if value.get("status").is_none() {
        value["status"] = json!("pending");
    }
    if value.get("status_url").is_none() {
        value["status_url"] = json!(status_url);
    }
    if response.header("location").is_none() {
        response.set_header("location", &status_url);
    }
    response.body = serde_json::to_vec(&value).unwrap_or_else(|_| response.body.clone());
    response.set_header("content-length", response.body.len().to_string());
}

#[cfg(test)]
mod tests {
    use super::normalize_async_response;
    use crate::adapters::AdapterResponse;

    #[test]
    fn async_response_has_job_metadata() {
        let mut response = AdapterResponse::json(202, serde_json::json!({"id": "abc"}));
        normalize_async_response(&mut response, "https://gen.test");
        assert_eq!(
            response.header("location"),
            Some("https://gen.test/v1/jobs/abc")
        );
        assert_eq!(response.header("preference-applied"), Some("respond-async"));
        let body: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["status"], "pending");
    }
}
