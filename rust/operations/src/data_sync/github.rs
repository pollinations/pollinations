//! Port of `operations/data-sync/github-traffic-to-tinybird.mjs`: stores the
//! raw GitHub traffic responses for pollinations/pollinations in Tinybird
//! `github_traffic_raw`.

use super::{is_json_integer, to_datetime, SyncIo};
use serde_json::Value;

pub const REPO: &str = "pollinations/pollinations";
pub const TINYBIRD_BASE: &str = "https://api.europe-west2.gcp.tinybird.co";
pub const DATASOURCE: &str = "github_traffic_raw";
pub const ENDPOINTS: &[&str] = &["views", "clones", "popular/paths", "popular/referrers"];
pub const GITHUB_TOKEN_ENV: &str = "GITHUB_TOKEN";
pub const SYNC_TOKEN_ENV: &str = "TINYBIRD_SYNC_TOKEN";

/// Pure: views and clones answer with `{count, uniques, <endpoint>: [...]}`,
/// the popular endpoints with an array. Anything else is an error, even with
/// a 200 status.
pub fn assert_traffic(endpoint: &str, body: &str) -> Result<(), String> {
    let data: Value = match serde_json::from_str(body) {
        Ok(data) => data,
        Err(_) => {
            return Err(format!(
                "{endpoint}: unexpected response {}",
                body.chars().take(200).collect::<String>()
            ))
        }
    };
    let ok = if endpoint.starts_with("popular/") {
        data.is_array()
    } else {
        data.get(endpoint).is_some_and(Value::is_array)
            && data.get("count").is_some_and(is_json_integer)
    };
    if !ok {
        return Err(format!(
            "{endpoint}: unexpected response {}",
            body.chars().take(200).collect::<String>()
        ));
    }
    Ok(())
}

/// One fetched traffic response, shaped like the script's row objects.
pub fn traffic_row(endpoint: &str, fetched_at: &str, body: &str) -> Value {
    let mut row = serde_json::Map::new();
    row.insert("endpoint".into(), Value::from(endpoint));
    row.insert("fetched_at".into(), Value::from(fetched_at));
    row.insert("body".into(), Value::from(body));
    Value::Object(row)
}

/// Fetch every traffic endpoint. The script fans out with `Promise.all`; the
/// port requests them sequentially — the stored responses are identical.
fn fetch_traffic(io: &SyncIo, fetched_at: &str) -> Result<Vec<Value>, String> {
    let token = io
        .tokens
        .token(GITHUB_TOKEN_ENV)
        .ok_or_else(|| format!("{GITHUB_TOKEN_ENV} env var is required"))?;
    let authorization = format!("Bearer {token}");
    let mut rows = Vec::new();
    for endpoint in ENDPOINTS {
        let url = format!("https://api.github.com/repos/{REPO}/traffic/{endpoint}");
        let response = io.network.request(
            "GET",
            &url,
            &[
                ("Authorization", authorization.as_str()),
                ("Accept", "application/vnd.github+json"),
                ("X-GitHub-Api-Version", "2022-11-28"),
            ],
            None,
        )?;
        if !response.is_ok() {
            return Err(format!(
                "{endpoint}: HTTP {} {}",
                response.status, response.body
            ));
        }
        assert_traffic(endpoint, &response.body)?;
        rows.push(traffic_row(endpoint, fetched_at, &response.body));
    }
    Ok(rows)
}

#[derive(serde::Deserialize)]
struct IngestResult {
    successful_rows: u64,
    quarantined_rows: u64,
}

/// Append the rows as NDJSON and require a complete, unquarantined ingest.
fn append(io: &SyncIo, rows: &[Value]) -> Result<String, String> {
    let token = io
        .tokens
        .token(SYNC_TOKEN_ENV)
        .ok_or_else(|| format!("{SYNC_TOKEN_ENV} env var is required"))?;
    let url = format!("{TINYBIRD_BASE}/v0/events?name={DATASOURCE}&wait=true");
    let authorization = format!("Bearer {token}");
    let body = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let response = io.network.request(
        "POST",
        &url,
        &[("Authorization", authorization.as_str())],
        Some(&body),
    )?;
    if !response.is_ok() {
        return Err(format!(
            "Tinybird HTTP {} {}",
            response.status, response.body
        ));
    }
    let result: IngestResult =
        serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
    if result.quarantined_rows > 0 || result.successful_rows != rows.len() as u64 {
        return Err(format!(
            "{}/{} rows ingested, {} quarantined",
            result.successful_rows,
            rows.len(),
            result.quarantined_rows
        ));
    }
    Ok(format!(
        "{DATASOURCE}: appended {} rows",
        result.successful_rows
    ))
}

/// Exporter: fetch the 14-day traffic window and append it unless `--dry-run`.
/// `now_iso` is the current ISO timestamp, injected for deterministic tests.
pub fn run(io: &SyncIo, dry_run: bool, now_iso: &str) -> Result<Vec<String>, String> {
    if io.tokens.token(GITHUB_TOKEN_ENV).is_none() {
        return Err(format!("{GITHUB_TOKEN_ENV} env var is required"));
    }
    if !dry_run && io.tokens.token(SYNC_TOKEN_ENV).is_none() {
        return Err(format!("{SYNC_TOKEN_ENV} env var is required"));
    }

    let fetched_at = to_datetime(now_iso);
    let rows = fetch_traffic(io, &fetched_at)?;
    let mut log = vec![format!("{REPO}: {} responses read", rows.len())];
    if dry_run {
        return Ok(log);
    }
    log.push(append(io, &rows)?);
    Ok(log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_sync::testing::{MockNetwork, MockSleeper, MockTokens};
    use crate::data_sync::LocalFilesystem;

    const VIEWS: &str =
        r#"{"count":10,"uniques":3,"views":[{"timestamp":"2026-12-20T00:00:00Z","count":4}]}"#;
    const CLONES: &str =
        r#"{"count":2,"uniques":2,"clones":[{"timestamp":"2026-12-20T00:00:00Z","count":2}]}"#;
    const PATHS: &str = r#"[{"path":"/","count":8}]"#;
    const REFERRERS: &str = r#"[{"referrer":"https://github.com/","count":5}]"#;

    /// A valid response body for whatever endpoint the URL names.
    fn endpoint_body(url: &str) -> &'static str {
        if url.ends_with("/views") {
            VIEWS
        } else if url.ends_with("/clones") {
            CLONES
        } else if url.ends_with("/popular/paths") {
            PATHS
        } else {
            REFERRERS
        }
    }

    fn github_mock() -> MockNetwork {
        MockNetwork::new(|request| {
            let url = &request.url;
            if !url.contains("api.github.com") {
                return Ok(super::super::HttpResponse {
                    status: 404,
                    body: "not found".to_string(),
                });
            }
            Ok(super::super::HttpResponse {
                status: 200,
                body: endpoint_body(url).to_string(),
            })
        })
    }

    fn make_io<'a>(
        network: &'a MockNetwork,
        tokens: &'a MockTokens,
        sleeper: &'a MockSleeper,
        fs: &'a LocalFilesystem,
    ) -> SyncIo<'a> {
        SyncIo {
            network,
            tokens,
            fs,
            sleeper,
        }
    }

    #[test]
    fn traffic_responses_are_validated_by_shape() {
        assert!(assert_traffic("views", VIEWS).is_ok());
        assert!(assert_traffic("clones", CLONES).is_ok());
        assert!(assert_traffic("popular/paths", PATHS).is_ok());
        assert!(assert_traffic("popular/referrers", REFERRERS).is_ok());

        // A popular endpoint must answer with a bare array.
        assert_eq!(
            assert_traffic("popular/paths", r#"{"count":1}"#).unwrap_err(),
            r#"popular/paths: unexpected response {"count":1}"#
        );
        // Views and clones need an array at the endpoint and an integer count.
        assert!(assert_traffic("views", r#"{"count":1.5,"views":[]}"#).is_err());
        assert!(assert_traffic("views", r#"{"count":1,"views":{}}"#).is_err());
        assert!(assert_traffic("views", "not json").is_err());
        assert!(assert_traffic("views", r#"{"count":1}"#).is_err());
    }

    #[test]
    fn run_requires_tokens_unless_dry_run() {
        let network = github_mock();
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::empty();
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "GITHUB_TOKEN env var is required"
        );

        let tokens = MockTokens::new(&[(GITHUB_TOKEN_ENV, "gh-secret")]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "TINYBIRD_SYNC_TOKEN env var is required"
        );

        // A dry run needs only the GitHub token and performs no appends.
        let log = run(&io, true, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(log, vec!["pollinations/pollinations: 4 responses read"]);
        assert!(network
            .recorded()
            .iter()
            .all(|request| request.method == "GET"));
    }

    #[test]
    fn run_fetches_all_endpoints_and_appends_ndjson() {
        let network = MockNetwork::new(|request| {
            if request.url.contains("api.github.com") {
                let body = if request.url.ends_with("/views") {
                    VIEWS
                } else if request.url.ends_with("/clones") {
                    CLONES
                } else if request.url.ends_with("/popular/paths") {
                    PATHS
                } else {
                    REFERRERS
                };
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: body.to_string(),
                })
            } else {
                let rows = request.body.as_deref().unwrap().lines().count();
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: format!(r#"{{"successful_rows":{rows},"quarantined_rows":0}}"#),
                })
            }
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::new(&[
            (GITHUB_TOKEN_ENV, "gh-secret"),
            (SYNC_TOKEN_ENV, "sync-secret"),
        ]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, false, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(
            log,
            vec![
                "pollinations/pollinations: 4 responses read",
                "github_traffic_raw: appended 4 rows"
            ]
        );

        let requests = network.recorded();
        assert_eq!(requests.len(), 5);
        let first = &requests[0];
        assert_eq!(
            first.url,
            "https://api.github.com/repos/pollinations/pollinations/traffic/views"
        );
        assert_eq!(
            first.headers,
            vec![
                ("Authorization".to_string(), "Bearer gh-secret".to_string()),
                (
                    "Accept".to_string(),
                    "application/vnd.github+json".to_string()
                ),
                ("X-GitHub-Api-Version".to_string(), "2022-11-28".to_string()),
            ]
        );

        let append = &requests[4];
        assert_eq!(
            append.url,
            "https://api.europe-west2.gcp.tinybird.co/v0/events?name=github_traffic_raw&wait=true"
        );
        assert_eq!(append.headers[0].1, "Bearer sync-secret");
        let rows: Vec<Value> = append
            .body
            .as_deref()
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["endpoint"], "views");
        assert_eq!(rows[0]["fetched_at"], "2026-12-27 10:00:00");
        assert_eq!(rows[0]["body"], VIEWS);
        assert_eq!(rows[3]["endpoint"], "popular/referrers");
    }

    #[test]
    fn run_reports_http_and_shape_failures() {
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::new(&[
            (GITHUB_TOKEN_ENV, "gh-secret"),
            (SYNC_TOKEN_ENV, "sync-secret"),
        ]);

        let network = MockNetwork::responding(403, "rate limited");
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "views: HTTP 403 rate limited"
        );

        let network = MockNetwork::responding(200, r#"{"unexpected":true}"#);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert!(run(&io, false, "2026-12-27T10:00:00.000Z")
            .unwrap_err()
            .starts_with("views: unexpected response"));

        // A quarantined append is an error even with a 200 status.
        let network = MockNetwork::new(|request| {
            if request.url.contains("api.github.com") {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: endpoint_body(&request.url).to_string(),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"successful_rows":3,"quarantined_rows":1}"#.to_string(),
                })
            }
        });
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "3/4 rows ingested, 1 quarantined"
        );

        // A non-2xx append reports the status and body.
        let network = MockNetwork::new(|request| {
            if request.url.contains("api.github.com") {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: endpoint_body(&request.url).to_string(),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 503,
                    body: "tinybird down".to_string(),
                })
            }
        });
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "Tinybird HTTP 503 tinybird down"
        );
    }

    #[test]
    fn traffic_rows_keep_the_script_field_order() {
        let row = traffic_row("views", "2026-12-27 10:00:00", "{}");
        assert_eq!(
            row.to_string(),
            r#"{"endpoint":"views","fetched_at":"2026-12-27 10:00:00","body":"{}"}"#
        );
    }
}
