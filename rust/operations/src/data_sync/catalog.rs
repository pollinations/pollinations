//! Port of `operations/data-sync/app-catalog-to-tinybird.js`: appends a full
//! app.json snapshot to the Tinybird `app_directory` datasource.

use super::{js_number_to_string, NetworkAdapter, Sleeper, TokenAdapter};
use serde_json::{Map, Value};

pub const TINYBIRD_BASE: &str = "https://api.europe-west2.gcp.tinybird.co";
pub const DATASOURCE: &str = "app_directory";
pub const MAX_RETRIES: u32 = 3;
pub const TOKEN_ENV: &str = "TINYBIRD_CATALOG_APPEND_TOKEN";

/// JavaScript `String(value)` for template literals and `String(...)`.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(_) => js_number_to_string(value),
        Value::String(string) => string.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                _ => js_string(item),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// Raw field (`key: app.field`): an absent field is `undefined`, which
/// `JSON.stringify` omits entirely; null and other values are kept as-is.
fn insert_raw(row: &mut Map<String, Value>, app: &Value, key: &str, field: &str) {
    if let Some(value) = app.get(field) {
        row.insert(key.to_string(), value.clone());
    }
}

/// `key: app.field || ""`: falsy (including an absent field) becomes "",
/// while truthy values are kept as-is.
fn insert_or_empty(row: &mut Map<String, Value>, app: &Value, key: &str, field: &str) {
    let value = match app.get(field) {
        Some(value) if is_non_zero(value) => value.clone(),
        _ => Value::String(String::new()),
    };
    row.insert(key.to_string(), value);
}

/// Pure: map each catalog app to its Tinybird row.
///
/// Rows with neither a category nor a GitHub user id are skipped, matching the
/// script. Field order matches the script's `JSON.stringify` insertion order.
pub fn catalog_rows(apps: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    for app in apps.as_array().into_iter().flatten() {
        let mut row = Map::new();
        insert_raw(&mut row, app, "emoji", "emoji");
        insert_raw(&mut row, app, "name", "name");
        insert_or_empty(&mut row, app, "web_url", "url");
        insert_or_empty(&mut row, app, "screenshot_url", "screenshotUrl");
        insert_raw(&mut row, app, "description", "description");
        insert_or_empty(&mut row, app, "language", "language");
        insert_raw(&mut row, app, "category", "category");
        insert_raw(&mut row, app, "platform", "platform");
        insert_or_empty(&mut row, app, "github_username", "githubUsername");
        insert_or_empty(&mut row, app, "github_user_id", "githubUserId");
        insert_or_empty(&mut row, app, "github_repository_url", "repositoryUrl");
        // `repositoryStars === null ? "" : `⭐${repositoryStars}``: the
        // comparison is strict, so an absent field is `undefined` and takes
        // the template branch.
        let stars = match app.get("repositoryStars") {
            Some(Value::Null) => String::new(),
            Some(value) => format!("⭐{}", js_string(value)),
            None => "⭐undefined".to_string(),
        };
        row.insert("github_repository_stars".into(), Value::String(stars));
        insert_or_empty(&mut row, app, "discord_username", "discordUsername");
        insert_or_empty(&mut row, app, "other", "other");
        insert_or_empty(&mut row, app, "submitted_date", "submittedDate");
        insert_or_empty(&mut row, app, "issue_url", "issueUrl");
        insert_or_empty(&mut row, app, "approved_date", "approvedDate");
        let byop = if app.get("byop").is_some_and(is_non_zero) {
            "true"
        } else {
            ""
        };
        row.insert("byop".into(), Value::String(byop.to_string()));
        // `requests24h ? String(requests24h) : ""`: zero is falsy in JS.
        let requests_24h = match app.get("requests24h") {
            Some(value) if is_non_zero(value) => js_string(value),
            _ => String::new(),
        };
        row.insert("requests_24h".into(), Value::String(requests_24h));

        // Skip rows with no category and no github_user_id. JavaScript
        // truthiness on the source fields (`|| ""` preserves truthiness);
        // `is_non_zero` mirrors it, and a missing field is falsy.
        let skip = !app.get("category").is_some_and(is_non_zero)
            && !app.get("githubUserId").is_some_and(is_non_zero);
        if !skip {
            rows.push(Value::Object(row));
        }
    }
    rows
}

fn is_non_zero(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::Bool(boolean) => *boolean,
        Value::String(string) => !string.is_empty(),
        Value::Null => false,
        _ => true,
    }
}

/// Pure: the NDJSON snapshot. Every row carries `snapshot_id` and the total
/// `snapshot_rows`, so readers can select the latest complete snapshot.
pub fn catalog_snapshot(rows: &[Value], snapshot_id: i64) -> String {
    rows.iter()
        .map(|row| {
            let mut object = row.as_object().cloned().unwrap_or_default();
            object.insert("snapshot_id".into(), Value::from(snapshot_id));
            object.insert("snapshot_rows".into(), Value::from(rows.len() as u64));
            Value::Object(object).to_string()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(serde::Deserialize)]
struct IngestResult {
    successful_rows: u64,
    quarantined_rows: u64,
}

/// Exporter: POST the snapshot to Tinybird with bearer auth, retrying
/// transient failures with fresh snapshot ids so a retry never completes an
/// earlier partial batch with duplicate rows. Returns the log lines.
pub fn append_catalog(
    rows: &[Value],
    tokens: &dyn TokenAdapter,
    network: &dyn NetworkAdapter,
    sleeper: &dyn Sleeper,
    now_millis: &dyn Fn() -> i64,
) -> Result<Vec<String>, String> {
    let token = tokens
        .token(TOKEN_ENV)
        .ok_or_else(|| format!("{TOKEN_ENV} is required"))?;
    if rows.is_empty() {
        return Err("Refusing to sync an empty catalog".to_string());
    }

    let url = format!("{TINYBIRD_BASE}/v0/events?name={DATASOURCE}&wait=true");
    let authorization = format!("Bearer {token}");
    let mut log = Vec::new();
    for attempt in 1..=MAX_RETRIES {
        let body = catalog_snapshot(rows, now_millis());
        let response = network.request(
            "POST",
            &url,
            &[("Authorization", authorization.as_str())],
            Some(&body),
        )?;
        if response.is_ok() {
            let result: IngestResult =
                serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
            if result.successful_rows != rows.len() as u64 || result.quarantined_rows != 0 {
                return Err(format!(
                    "{}/{} rows ingested, {} quarantined",
                    result.successful_rows,
                    rows.len(),
                    result.quarantined_rows
                ));
            }
            log.push(format!(
                "Synced {} apps to Tinybird {DATASOURCE}",
                result.successful_rows
            ));
            return Ok(log);
        }

        let retryable = response.status >= 500 || response.status == 429;
        if !retryable || attempt == MAX_RETRIES {
            return Err(format!("Tinybird HTTP {}", response.status));
        }
        let delay = 200 * 2u64.pow(attempt - 1);
        log.push(format!("Retry {attempt}/{MAX_RETRIES} after {delay}ms"));
        sleeper.sleep(delay);
    }
    unreachable!("the retry loop always returns")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_sync::testing::{MockNetwork, MockSleeper, MockTokens};
    use serde_json::json;

    fn app(overrides: &[(&str, Value)]) -> Value {
        let mut app = json!({
            "emoji": "💬",
            "name": "Example",
            "url": "https://example.com",
            "screenshotUrl": "https://media.pollinations.ai/abc",
            "description": "An example app.",
            "language": "en",
            "category": "chat",
            "platform": "web",
            "githubUsername": "octocat",
            "githubUserId": "42",
            "repositoryUrl": "https://github.com/octocat/example",
            "repositoryStars": 7,
            "discordUsername": null,
            "other": null,
            "submittedDate": "2026-01-01",
            "issueUrl": "https://github.com/pollinations/pollinations/issues/1",
            "approvedDate": "2026-01-02",
            "byop": false,
            "requests24h": 0
        });
        for (field, value) in overrides {
            app.as_object_mut()
                .unwrap()
                .insert(field.to_string(), value.clone());
        }
        app
    }

    #[test]
    fn maps_apps_to_rows_and_skips_categoryless_githubless_rows() {
        let rows = catalog_rows(&json!([
            app(&[]),
            app(&[("category", json!("")), ("githubUserId", json!(""))]),
            app(&[
                ("repositoryStars", Value::Null),
                ("byop", json!(true)),
                ("requests24h", json!(12))
            ])
        ]));
        assert_eq!(rows.len(), 2);

        let first = &rows[0];
        assert_eq!(first["web_url"], "https://example.com");
        assert_eq!(first["github_repository_stars"], "⭐7");
        assert_eq!(first["byop"], "");
        // Zero requests is falsy in JavaScript and exports as an empty cell.
        assert_eq!(first["requests_24h"], "");
        assert_eq!(first["discord_username"], "");

        let second = &rows[1];
        assert_eq!(second["github_repository_stars"], "");
        assert_eq!(second["byop"], "true");
        assert_eq!(second["requests_24h"], "12");
    }

    #[test]
    fn skip_uses_javascript_truthiness_not_empty_strings() {
        // `[]` and non-zero numbers are truthy in JavaScript, so these rows
        // are kept; null category and githubUserId are both falsy and skipped.
        let rows = catalog_rows(&json!([
            app(&[("category", json!([])), ("githubUserId", json!(""))]),
            app(&[("category", json!("")), ("githubUserId", json!(123))]),
            app(&[("category", Value::Null), ("githubUserId", Value::Null)]),
        ]));
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn raw_fields_are_omitted_when_absent_and_kept_when_null() {
        // `emoji`, `name`, `description`, `category` and `platform` are raw in
        // the script: an absent field is `undefined`, which JSON.stringify
        // omits instead of exporting an empty string.
        let mut bare = app(&[]);
        let object = bare.as_object_mut().unwrap();
        for field in ["emoji", "name", "description", "category", "platform"] {
            object.remove(field);
        }
        // githubUserId stays, so the row is not skipped.
        let rows = catalog_rows(&json!([bare]));
        assert_eq!(rows.len(), 1);
        for key in ["emoji", "name", "description", "category", "platform"] {
            assert!(rows[0].get(key).is_none(), "key {key} should be omitted");
        }
        // An explicit null is kept as null, not dropped or empty-stringed.
        let rows = catalog_rows(&json!([app(&[("category", Value::Null)])]));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["category"], Value::Null);
    }

    #[test]
    fn strict_null_and_truthy_fields_match_the_script() {
        // `repositoryStars === null` is strict: an absent field is `undefined`
        // and takes the template branch.
        let mut bare = app(&[]);
        bare.as_object_mut().unwrap().remove("repositoryStars");
        let rows = catalog_rows(&json!([bare]));
        assert_eq!(rows[0]["github_repository_stars"], "⭐undefined");
        let rows = catalog_rows(&json!([app(&[("repositoryStars", Value::Null)])]));
        assert_eq!(rows[0]["github_repository_stars"], "");
        // `|| ""` keeps truthy non-string values as-is.
        let rows = catalog_rows(&json!([app(&[("url", json!(123))])]));
        assert_eq!(rows[0]["web_url"], json!(123));
        // `byop ? "true" : ""` uses truthiness, not a boolean check.
        let rows = catalog_rows(&json!([app(&[("byop", json!("yes"))])]));
        assert_eq!(rows[0]["byop"], "true");
        // `String(requests24h)` does not quote strings.
        let rows = catalog_rows(&json!([app(&[("requests24h", json!("12"))])]));
        assert_eq!(rows[0]["requests_24h"], "12");
    }

    #[test]
    fn js_string_arrays_use_array_join_semantics() {
        let rows = catalog_rows(&json!([app(&[("requests24h", json!([null, "x"]))])]));
        assert_eq!(rows[0]["requests_24h"], ",x");
        let rows = catalog_rows(&json!([app(&[("repositoryStars", json!([null]))])]));
        assert_eq!(rows[0]["github_repository_stars"], "⭐");
    }

    #[test]
    fn snapshot_marks_every_row_with_id_and_total() {
        let rows = catalog_rows(&json!([app(&[]), app(&[("name", json!("Second"))])]));
        let snapshot = catalog_snapshot(&rows, 1_767_000_000_000);
        let lines: Vec<Value> = snapshot
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        for line in &lines {
            assert_eq!(line["snapshot_id"], 1_767_000_000_000i64);
            assert_eq!(line["snapshot_rows"], 2);
        }
        // Field order follows the script: row fields first, snapshot fields last.
        let first_line = snapshot.lines().next().unwrap();
        assert!(first_line.find("snapshot_id").unwrap() > first_line.find("emoji").unwrap());
    }

    #[test]
    fn append_requires_a_token_and_a_non_empty_catalog() {
        let network = MockNetwork::responding(200, r#"{"successful_rows":1,"quarantined_rows":0}"#);
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::empty();
        let rows = catalog_rows(&json!([app(&[])]));
        let error = append_catalog(&rows, &tokens, &network, &sleeper, &|| 1).unwrap_err();
        assert_eq!(error, "TINYBIRD_CATALOG_APPEND_TOKEN is required");

        let tokens = MockTokens::new(&[(TOKEN_ENV, "secret")]);
        let error = append_catalog(&[], &tokens, &network, &sleeper, &|| 1).unwrap_err();
        assert_eq!(error, "Refusing to sync an empty catalog");
        assert!(network.recorded().is_empty());
    }

    #[test]
    fn append_posts_the_snapshot_with_bearer_auth() {
        let network = MockNetwork::responding(200, r#"{"successful_rows":1,"quarantined_rows":0}"#);
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(TOKEN_ENV, "secret")]);
        let rows = catalog_rows(&json!([app(&[])]));
        let log =
            append_catalog(&rows, &tokens, &network, &sleeper, &|| 1_767_000_000_000).unwrap();
        assert_eq!(log, vec!["Synced 1 apps to Tinybird app_directory"]);

        let requests = network.recorded();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert_eq!(request.method, "POST");
        assert_eq!(
            request.url,
            "https://api.europe-west2.gcp.tinybird.co/v0/events?name=app_directory&wait=true"
        );
        assert_eq!(
            request.headers,
            vec![("Authorization".to_string(), "Bearer secret".to_string())]
        );
        let body: Value = serde_json::from_str(request.body.as_deref().unwrap()).unwrap();
        assert_eq!(body["snapshot_id"], 1_767_000_000_000i64);
        assert_eq!(body["snapshot_rows"], 1);
        assert_eq!(body["name"], "Example");
    }

    #[test]
    fn append_retries_transient_failures_with_fresh_snapshot_ids() {
        let calls = std::cell::Cell::new(0);
        let network = MockNetwork::new(move |_| {
            calls.set(calls.get() + 1);
            if calls.get() < 3 {
                Ok(super::super::HttpResponse {
                    status: 503,
                    body: "unavailable".to_string(),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"successful_rows":1,"quarantined_rows":0}"#.to_string(),
                })
            }
        });
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(TOKEN_ENV, "secret")]);
        let rows = catalog_rows(&json!([app(&[])]));
        let snapshot_ids = std::cell::RefCell::new(vec![100, 200, 300]);
        let log = append_catalog(&rows, &tokens, &network, &sleeper, &|| {
            snapshot_ids.borrow_mut().remove(0)
        })
        .unwrap();
        assert_eq!(
            log,
            vec![
                "Retry 1/3 after 200ms",
                "Retry 2/3 after 400ms",
                "Synced 1 apps to Tinybird app_directory"
            ]
        );
        assert_eq!(*sleeper.slept.borrow(), vec![200, 400]);

        let requests = network.recorded();
        assert_eq!(requests.len(), 3);
        let ids: Vec<i64> = requests
            .iter()
            .map(|request| {
                let body: Value = serde_json::from_str(request.body.as_deref().unwrap()).unwrap();
                body["snapshot_id"].as_i64().unwrap()
            })
            .collect();
        assert_eq!(ids, vec![100, 200, 300]);
    }

    #[test]
    fn append_rejects_non_retryable_and_incomplete_responses() {
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(TOKEN_ENV, "secret")]);
        let rows = catalog_rows(&json!([app(&[])]));

        let network = MockNetwork::responding(400, "bad request");
        assert_eq!(
            append_catalog(&rows, &tokens, &network, &sleeper, &|| 1).unwrap_err(),
            "Tinybird HTTP 400"
        );
        assert!(sleeper.slept.borrow().is_empty());

        let network = MockNetwork::responding(200, r#"{"successful_rows":0,"quarantined_rows":1}"#);
        assert_eq!(
            append_catalog(&rows, &tokens, &network, &sleeper, &|| 1).unwrap_err(),
            "0/1 rows ingested, 1 quarantined"
        );
    }
}
