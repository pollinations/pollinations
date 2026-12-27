use std::collections::HashMap;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

use crate::{
    proxy::{forward, with_query},
    AppState,
};

#[derive(Clone, Copy)]
enum ParamValidator {
    Integer { min: u64, max: u64 },
    Date,
    ShortText,
}

pub async fn model_status(State(state): State<AppState>, request: Request) -> Response {
    let query = query_map(&request);
    let traffic = query.get("traffic").map(String::as_str).unwrap_or("all");
    if traffic != "all" && traffic != "regular" {
        return error_response("traffic must be all or regular");
    }
    let mut params = vec![("traffic".to_owned(), traffic.to_owned())];
    if let Some(minutes) = query.get("minutes") {
        let Some(minutes) = parse_integer_in_range(minutes, 1, 10_080, false) else {
            return error_response("minutes must be an integer between 1 and 10080");
        };
        params.push(("minutes".to_owned(), minutes.to_string()));
    }
    forward_normalized(&state, request, "/models/status".to_owned(), params).await
}

pub async fn model_stats(State(state): State<AppState>, request: Request) -> Response {
    forward_normalized(&state, request, "/models/stats".to_owned(), Vec::new()).await
}

pub async fn public_stats(
    State(state): State<AppState>,
    Path(pipe): Path<String>,
    request: Request,
) -> Response {
    let validators: &[(&str, ParamValidator)] = match pipe.as_str() {
        "weekly_health_stats" => &[
            ("weeks_back", ParamValidator::Integer { min: 1, max: 12 }),
            ("start_date", ParamValidator::Date),
        ],
        "app_top_weekly" => &[("limit", ParamValidator::Integer { min: 1, max: 255 })],
        "app_directory_public" => &[
            ("category", ParamValidator::ShortText),
            ("platform", ParamValidator::ShortText),
            ("limit", ParamValidator::Integer { min: 1, max: 5000 }),
        ],
        _ => return error_response_with_status(StatusCode::NOT_FOUND, "Unknown pipe"),
    };
    let query = query_map(&request);
    let mut params = Vec::new();
    for (name, validator) in validators {
        let Some(value) = query.get(*name) else {
            continue;
        };
        let valid = match validator {
            ParamValidator::Integer { min, max } => {
                parse_integer_in_range(value, *min, *max, true).is_some()
            }
            ParamValidator::Date => is_date(value),
            ParamValidator::ShortText => !value.is_empty() && value.encode_utf16().count() <= 64,
        };
        if !valid {
            return error_response(&format!("{name} is invalid"));
        }
        params.push(((*name).to_owned(), value.clone()));
    }
    forward_normalized(&state, request, format!("/stats/{pipe}"), params).await
}

async fn forward_normalized(
    state: &AppState,
    request: Request,
    path: String,
    params: Vec<(String, String)>,
) -> Response {
    let query = encode_query(&params);
    let path = with_query(
        &path,
        if query.is_empty() {
            None
        } else {
            Some(query.as_str())
        },
    );
    let target = state.gen_upstream.url(&path);
    forward(state, request, target).await
}

fn query_map(request: &Request) -> HashMap<String, String> {
    let mut result = HashMap::new();
    if let Some(query) = request.uri().query() {
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            result
                .entry(key.into_owned())
                .or_insert_with(|| value.into_owned());
        }
    }
    result
}

fn encode_query(params: &[(String, String)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in params {
        serializer.append_pair(name, value);
    }
    serializer.finish()
}

fn parse_integer_in_range(value: &str, min: u64, max: u64, digits_only: bool) -> Option<u64> {
    if digits_only && (!value.bytes().all(|byte| byte.is_ascii_digit()) || value.is_empty()) {
        return None;
    }
    let number = if digits_only {
        value.parse::<u64>().ok()?
    } else {
        let number = value.trim().parse::<f64>().ok()?;
        if !number.is_finite() || number.fract() != 0.0 || number < 0.0 {
            return None;
        }
        number as u64
    };
    (number >= min && number <= max).then_some(number)
}

fn is_date(value: &str) -> bool {
    if value.len() != 10
        || value.as_bytes()[4] != b'-'
        || value.as_bytes()[7] != b'-'
        || !value
            .bytes()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
    {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        value[0..4].parse::<u32>(),
        value[5..7].parse::<u32>(),
        value[8..10].parse::<u32>(),
    ) else {
        return false;
    };
    if !(1..=12).contains(&month) {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

fn error_response(message: &str) -> Response {
    error_response_with_status(StatusCode::BAD_REQUEST, message)
}

fn error_response_with_status(status: StatusCode, message: &str) -> Response {
    let mut response = Json(json!({ "error": message })).into_response();
    *response.status_mut() = status;
    response
}
