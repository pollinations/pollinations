use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::Value;

use crate::{
    adapters::{adapter_error, request_from_axum, AdapterRequest, AdapterResponse},
    auth::{require_api_key, strip_key_query},
    job_store::{owner_id, record_json, JobPersistenceAdapter, JobRecord, JobStatus, StoredResult},
    middleware::request_origin,
    text, AppState,
};

pub async fn status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    handle(state, id, request, false).await
}

pub async fn result(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    handle(state, id, request, true).await
}

async fn handle(state: AppState, id: String, request: Request, is_result: bool) -> Response {
    if !valid_job_id(&id) {
        return text::error_response(StatusCode::BAD_REQUEST, "Invalid job id");
    }
    let origin = request_origin(&state, &request);
    let mut request = match request_from_axum(request, 1024 * 1024).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    let api_key = match require_api_key(&request) {
        Ok(key) => key,
        Err(response) => return response.into_response(),
    };
    request.path = strip_key_query(&request.path);

    if let Some(store) = state.job_store.clone() {
        return handle_local(store, &origin, &id, &api_key, &request, is_result);
    }

    match state.gen_adapter.send(request).await {
        Ok(mut response) => {
            response.set_header("cache-control", "private, no-store");
            if is_result {
                response.set_header("vary", "Authorization");
            } else if response.status == 200 && pending(&response.body) {
                response.set_header("retry-after", "5");
            }
            response.into_response()
        }
        Err(error) => adapter_error(error).into_response(),
    }
}

fn handle_local(
    store: Arc<dyn JobPersistenceAdapter>,
    origin: &str,
    id: &str,
    api_key: &str,
    request: &AdapterRequest,
    is_result: bool,
) -> Response {
    let owner = owner_id(api_key);
    let record = match store.get(id, &owner) {
        Ok(Some(record)) => record,
        Ok(None) => return text::error_response(StatusCode::NOT_FOUND, "Job not found"),
        Err(error) => return adapter_error(error).into_response(),
    };
    if !is_result {
        return job_response(&record, origin, StatusCode::OK);
    }
    if record.status != JobStatus::Succeeded {
        return job_response(&record, origin, StatusCode::CONFLICT);
    }
    let result = match store.result(id, &owner) {
        Ok(Some(result)) => result,
        Ok(None) => {
            return text::error_response(StatusCode::NOT_FOUND, "Job result is no longer available")
        }
        Err(error) => return adapter_error(error).into_response(),
    };
    stored_result_response(result, &request.method, request.header("range"))
}

fn job_response(record: &JobRecord, origin: &str, status: StatusCode) -> Response {
    let mut response = AdapterResponse::json(status.as_u16(), record_json(record, origin));
    response.set_header("cache-control", "private, no-store");
    if record.status == JobStatus::Pending {
        response.set_header("retry-after", "5");
    }
    response.into_response()
}

pub(crate) fn stored_result_response(
    result: StoredResult,
    method: &str,
    range: Option<&str>,
) -> Response {
    let total = result.body.len() as u64;
    let mut response = result.into_adapter();
    response.set_header("cache-control", "private, no-store");
    response.set_header("vary", "Authorization");
    response.set_header("accept-ranges", "bytes");

    if method == "HEAD" {
        response.set_header("content-length", total.to_string());
        response.body.clear();
        return response.into_response();
    }
    if let Some(range) = range {
        match parse_range(range, total) {
            Ok(Some((start, end))) => {
                let body = response.body[start as usize..=end as usize].to_vec();
                response.status = StatusCode::PARTIAL_CONTENT.as_u16();
                response.body = body;
                response.set_header("content-range", format!("bytes {start}-{end}/{total}"));
                response.set_header("content-length", response.body.len().to_string());
            }
            Ok(None) => {
                response.set_header("content-length", total.to_string());
            }
            Err(()) => {
                let mut response =
                    AdapterResponse::new(StatusCode::RANGE_NOT_SATISFIABLE.as_u16(), []);
                response.set_header("content-range", format!("bytes */{total}"));
                response.set_header("cache-control", "private, no-store");
                return response.into_response();
            }
        }
    } else {
        response.set_header("content-length", total.to_string());
    }
    response.into_response()
}

fn parse_range(value: &str, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(spec) = value.strip_prefix("bytes=") else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Err(());
    }
    let (start, end) = spec.split_once('-').ok_or(())?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 || total == 0 {
            return Err(());
        }
        let length = suffix.min(total);
        return Ok(Some((total - length, total - 1)));
    }
    let start = start.parse::<u64>().map_err(|_| ())?;
    if start >= total {
        return Err(());
    }
    let end = if end.is_empty() {
        total - 1
    } else {
        end.parse::<u64>().map_err(|_| ())?.min(total - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn valid_job_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn pending(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("status")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .as_deref()
        == Some("pending")
}

#[cfg(test)]
mod tests {
    use super::{parse_range, valid_job_id};

    #[test]
    fn job_ids_are_lowercase_sha256_hex() {
        assert!(valid_job_id(&"a".repeat(64)));
        assert!(!valid_job_id("abc"));
        assert!(!valid_job_id(&"A".repeat(64)));
    }

    #[test]
    fn byte_ranges_are_bounded() {
        assert_eq!(parse_range("bytes=0-3", 10), Ok(Some((0, 3))));
        assert_eq!(parse_range("bytes=5-", 10), Ok(Some((5, 9))));
        assert_eq!(parse_range("bytes=-3", 10), Ok(Some((7, 9))));
        assert_eq!(parse_range("bytes=20-", 10), Err(()));
        assert_eq!(parse_range("bytes=0-1,4-5", 10), Err(()));
    }
}
