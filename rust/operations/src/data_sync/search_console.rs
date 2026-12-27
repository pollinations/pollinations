//! Port of `operations/data-sync/google-search-console-to-tinybird.mjs`: stores
//! the Search Console performance responses for sc-domain:pollinations.ai in
//! Tinybird `search_console_raw`.

use super::{days_ago, parse_safe_count, product_pages::traffic_pages, to_datetime, SyncIo};
use serde_json::{Map, Value};

pub const SITE: &str = "sc-domain:pollinations.ai";
/// `encodeURIComponent("sc-domain:pollinations.ai")`.
pub const SITE_ENCODED: &str = "sc-domain%3Apollinations.ai";
pub const TINYBIRD_BASE: &str = "https://api.europe-west2.gcp.tinybird.co";
pub const DATASOURCE: &str = "search_console_raw";
pub const MAX_DAYS: u32 = 7;
pub const ROW_LIMIT: usize = 25000;
pub const ACCESS_TOKEN_ENV: &str = "GOOGLE_ACCESS_TOKEN";
pub const SYNC_TOKEN_ENV: &str = "TINYBIRD_SYNC_TOKEN";
pub const SEARCH_ANALYTICS_URL: &str = "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Apollinations.ai/searchAnalytics/query?prettyPrint=false";

/// Pure: `s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")`.
pub fn escape_regex(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        if matches!(
            character,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Pure: the regex matching only our own page routes, so Google-indexed image
/// URLs that contain prompts stay out of the `pages` dataset.
pub fn own_pages_regex() -> String {
    traffic_pages()
        .into_iter()
        .map(|(host, paths)| {
            let paths = paths
                .iter()
                .map(|path| escape_regex(path))
                .collect::<Vec<_>>()
                .join("|");
            format!("^https://{}({paths})/?$", escape_regex(host))
        })
        .collect::<Vec<_>>()
        .join("|")
}

/// Pure: the per-dataset Search Console requests, in insertion order.
pub fn dataset_requests() -> Vec<(&'static str, Value)> {
    let totals = serde_json::json!({ "dimensions": ["country", "device"] });
    let queries = serde_json::json!({ "dimensions": ["query", "country", "device"] });
    let pages = serde_json::json!({
        "dimensions": ["page", "country", "device"],
        "dimensionFilterGroups": [
            {
                "filters": [
                    {
                        "dimension": "page",
                        "operator": "includingRegex",
                        "expression": own_pages_regex()
                    }
                ]
            }
        ]
    });
    vec![("totals", totals), ("queries", queries), ("pages", pages)]
}

/// Pure: the request body shared by every Search Console call.
fn request_body(request: &Value) -> String {
    let mut body = Map::new();
    body.insert("type".into(), Value::from("web"));
    body.insert("dataState".into(), Value::from("final"));
    body.insert("rowLimit".into(), Value::from(ROW_LIMIT as u64));
    if let Some(object) = request.as_object() {
        for (key, value) in object {
            body.insert(key.clone(), value.clone());
        }
    }
    Value::Object(body).to_string()
}

struct SearchPage {
    body: String,
    rows: Vec<Value>,
}

fn search_analytics(io: &SyncIo, request: &Value) -> Result<SearchPage, String> {
    let token = io
        .tokens
        .token(ACCESS_TOKEN_ENV)
        .ok_or_else(|| format!("{ACCESS_TOKEN_ENV} env var is required"))?;
    let authorization = format!("Bearer {token}");
    let response = io.network.request(
        "POST",
        SEARCH_ANALYTICS_URL,
        &[
            ("Authorization", authorization.as_str()),
            ("Content-Type", "application/json"),
        ],
        Some(&request_body(request)),
    )?;
    if !response.is_ok() {
        return Err(format!(
            "Search Console HTTP {} {}",
            response.status, response.body
        ));
    }
    let parsed: Value = serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
    let rows = parsed
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(SearchPage {
        body: response.body,
        rows,
    })
}

/// Pure: the final days to sync — the sorted `date` keys of the last
/// `days` rows, latest last like the script's `.sort().slice(-days)`.
pub fn select_final_days(rows: &[Value], days: usize) -> Vec<String> {
    let mut dates: Vec<String> = rows
        .iter()
        .filter_map(|row| {
            row.get("keys")
                .and_then(Value::as_array)
                .and_then(|keys| keys.first())
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    dates.sort();
    let skip = dates.len().saturating_sub(days);
    dates.split_off(skip)
}

/// One report page: the request parameters plus the raw response body.
pub struct ReportPage {
    pub start_row: usize,
    pub body: String,
    pub row_count: usize,
}

/// Fetch every page of one report (a report over 25,000 rows spans several
/// responses, paged by `start_row`).
fn report(io: &SyncIo, date: &str, request: &Value) -> Result<Vec<ReportPage>, String> {
    let mut pages = Vec::new();
    let mut start_row = 0;
    loop {
        let mut paged = request.as_object().cloned().unwrap_or_default();
        paged.insert("startDate".into(), Value::from(date));
        paged.insert("endDate".into(), Value::from(date));
        paged.insert("startRow".into(), Value::from(start_row as u64));
        let page = search_analytics(io, &Value::Object(paged))?;
        let row_count = page.rows.len();
        pages.push(ReportPage {
            start_row,
            body: page.body,
            row_count,
        });
        if row_count < ROW_LIMIT {
            return Ok(pages);
        }
        start_row += ROW_LIMIT;
    }
}

#[derive(serde::Deserialize)]
struct IngestResult {
    successful_rows: u64,
    quarantined_rows: u64,
}

/// Append report rows as NDJSON and require a complete, unquarantined ingest.
fn append(io: &SyncIo, rows: &[Value]) -> Result<(), String> {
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
    if result.successful_rows != rows.len() as u64 || result.quarantined_rows > 0 {
        let first = &rows[0];
        return Err(format!(
            "{} {}: {}/{} rows ingested, {} quarantined",
            first.get("dataset").and_then(Value::as_str).unwrap_or(""),
            first.get("date").and_then(Value::as_str).unwrap_or(""),
            result.successful_rows,
            rows.len(),
            result.quarantined_rows
        ));
    }
    Ok(())
}

/// Pure: one appended row, shaped like the script's objects.
pub fn report_row(
    dataset: &str,
    date: &str,
    start_row: usize,
    fetched_at: &str,
    body: &str,
) -> Value {
    let mut row = Map::new();
    row.insert("dataset".into(), Value::from(dataset));
    row.insert("date".into(), Value::from(date));
    row.insert("start_row".into(), Value::from(start_row as u64));
    row.insert("fetched_at".into(), Value::from(fetched_at));
    row.insert("body".into(), Value::from(body));
    Value::Object(row)
}

/// Exporter: sync the latest final days unless `--dry-run`. `now_iso` is the
/// current ISO timestamp, injected for deterministic tests.
pub fn run(
    io: &SyncIo,
    days_raw: &str,
    dry_run: bool,
    now_iso: &str,
) -> Result<Vec<String>, String> {
    let today = super::iso_date(now_iso);
    let days = parse_safe_count(days_raw).filter(|days| (1..=MAX_DAYS as u64).contains(days));
    let Some(days) = days else {
        return Err(format!(
            "--days must be a whole number from 1 to {MAX_DAYS}, got {days_raw}"
        ));
    };
    if io.tokens.token(ACCESS_TOKEN_ENV).is_none() {
        return Err(format!("{ACCESS_TOKEN_ENV} env var is required"));
    }
    if !dry_run && io.tokens.token(SYNC_TOKEN_ENV).is_none() {
        return Err(format!("{SYNC_TOKEN_ENV} env var is required"));
    }

    let fetched_at = to_datetime(now_iso);
    // Final data usually lags two to three days; ask which days are final
    // instead of guessing the delay.
    let final_page = search_analytics(
        io,
        &serde_json::json!({
            "startDate": days_ago(today, days as u32 + 7),
            "endDate": days_ago(today, 0),
            "dimensions": ["date"]
        }),
    )?;
    let dates = select_final_days(&final_page.rows, days as usize);
    if dates.is_empty() {
        return Err("No final days returned".to_string());
    }

    let mut log = Vec::new();
    for date in &dates {
        for (dataset, request) in dataset_requests() {
            let pages = report(io, date, &request)?;
            for page in &pages {
                log.push(format!(
                    "{date} {dataset} from {}: {} rows, {} bytes",
                    page.start_row,
                    page.row_count,
                    crate::text::len(&page.body)
                ));
            }
            if !dry_run {
                let rows: Vec<Value> = pages
                    .iter()
                    .map(|page| report_row(dataset, date, page.start_row, &fetched_at, &page.body))
                    .collect();
                append(io, &rows)?;
            }
        }
    }
    log.push(format!(
        "{} days {}",
        dates.len(),
        if dry_run {
            "read".to_string()
        } else {
            format!("appended to {DATASOURCE}")
        }
    ));
    Ok(log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_sync::testing::{MockNetwork, MockSleeper, MockTokens};
    use crate::data_sync::LocalFilesystem;
    use serde_json::json;

    #[test]
    fn regex_escaping_matches_javascript() {
        assert_eq!(escape_regex("a.b*c"), r"a\.b\*c");
        // `^` is in the escaped set, wherever it appears.
        assert_eq!(
            escape_regex("^https://enter.pollinations.ai"),
            r"\^https://enter\.pollinations\.ai"
        );
        assert_eq!(escape_regex("[x](y)|{z}\\"), r"\[x\]\(y\)\|\{z\}\\");
    }

    #[test]
    fn own_pages_regex_covers_only_our_routes() {
        let regex = own_pages_regex();
        assert!(regex.starts_with("^https://pollinations\\.ai(/|/apps|/community"));
        assert!(regex.contains("^https://www\\.pollinations\\.ai("));
        assert!(regex.contains("^https://enter\\.pollinations\\.ai("));
        assert!(regex.contains("/docs"));
        assert!(regex.ends_with("/?$"));
        // The three host alternatives are joined with |.
        assert_eq!(regex.matches("^https://").count(), 3);
    }

    #[test]
    fn final_days_are_sorted_and_take_the_latest() {
        let rows = vec![
            json!({"keys": ["2026-12-20"]}),
            json!({"keys": ["2026-12-22"]}),
            json!({"keys": ["2026-12-21"]}),
            json!({"keys": ["2026-12-19"]}),
        ];
        assert_eq!(
            select_final_days(&rows, 2),
            vec!["2026-12-21", "2026-12-22"]
        );
        assert_eq!(select_final_days(&rows, 7).len(), 4);
        assert!(select_final_days(&[], 3).is_empty());
    }

    #[test]
    fn dataset_requests_match_the_script() {
        let requests = dataset_requests();
        assert_eq!(
            requests.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
            vec!["totals", "queries", "pages"]
        );
        assert_eq!(requests[0].1, json!({"dimensions": ["country", "device"]}));
        assert_eq!(
            requests[1].1,
            json!({"dimensions": ["query", "country", "device"]})
        );
        let pages = &requests[2].1;
        assert_eq!(pages["dimensions"], json!(["page", "country", "device"]));
        assert_eq!(
            pages["dimensionFilterGroups"][0]["filters"][0]["operator"],
            "includingRegex"
        );
        assert_eq!(
            pages["dimensionFilterGroups"][0]["filters"][0]["expression"],
            own_pages_regex()
        );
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

    /// A Search Console mock: the final-days probe returns three dates, every
    /// report returns one small page, and Tinybird accepts everything.
    fn full_mock() -> MockNetwork {
        MockNetwork::new(|request| {
            if request.url.contains("googleapis.com") {
                let body = request.body.as_deref().unwrap_or("");
                let payload: Value = serde_json::from_str(body).unwrap();
                if payload["dimensions"] == json!(["date"]) {
                    // The final-days probe.
                    return Ok(super::super::HttpResponse {
                        status: 200,
                        body: r#"{"rows":[{"keys":["2026-12-24"]},{"keys":["2026-12-25"]},{"keys":["2026-12-26"]}]}"#.to_string(),
                    });
                }
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"rows":[{"keys":["US","desktop"],"clicks":3}]}"#.to_string(),
                })
            } else {
                let rows = request.body.as_deref().unwrap_or("").lines().count();
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: format!(r#"{{"successful_rows":{rows},"quarantined_rows":0}}"#),
                })
            }
        })
    }

    #[test]
    fn run_validates_days_and_tokens_in_script_order() {
        let network = full_mock();
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::empty();
        let io = make_io(&network, &tokens, &sleeper, &fs);

        // Days are validated before any token.
        assert_eq!(
            run(&io, "0", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7, got 0"
        );
        assert_eq!(
            run(&io, "8", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7, got 8"
        );
        assert_eq!(
            run(&io, "2.5", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7, got 2.5"
        );
        assert_eq!(
            run(&io, "abc", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7, got abc"
        );

        let tokens = MockTokens::new(&[(ACCESS_TOKEN_ENV, "google-secret")]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "3", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "TINYBIRD_SYNC_TOKEN env var is required"
        );
        let tokens = MockTokens::empty();
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "3", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "GOOGLE_ACCESS_TOKEN env var is required"
        );
    }

    #[test]
    fn dry_run_reads_final_days_and_all_datasets() {
        let network = full_mock();
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::new(&[(ACCESS_TOKEN_ENV, "google-secret")]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "2", true, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(log.last().unwrap(), "2 days read");
        // Two days × three datasets, one report page each.
        assert_eq!(log.len(), 1 + 2 * 3);
        assert!(log[0].starts_with("2026-12-25 totals from 0: 1 rows, "));
        assert!(log[1].starts_with("2026-12-25 queries from 0: 1 rows, "));
        assert!(log[2].starts_with("2026-12-25 pages from 0: 1 rows, "));
        assert!(log[3].starts_with("2026-12-26 totals from 0: 1 rows, "));

        // Only Search Console calls happened; nothing was appended.
        assert!(network
            .recorded()
            .iter()
            .all(|request| request.url.contains("googleapis.com")));
        // The final-days probe asked for the right window: daysAgo(days + 7).
        let probe = &network.recorded()[0];
        let payload: Value = serde_json::from_str(probe.body.as_deref().unwrap()).unwrap();
        assert_eq!(payload["startDate"], "2026-12-18");
        assert_eq!(payload["endDate"], "2026-12-27");
        assert_eq!(payload["type"], "web");
        assert_eq!(payload["dataState"], "final");
        assert_eq!(payload["rowLimit"], 25000);
    }

    #[test]
    fn run_appends_each_report_page_with_its_start_row() {
        let network = MockNetwork::new(|request| {
            if request.url.contains("googleapis.com") {
                let payload: Value =
                    serde_json::from_str(request.body.as_deref().unwrap()).unwrap();
                if payload["dimensions"] == json!(["date"]) {
                    return Ok(super::super::HttpResponse {
                        status: 200,
                        body: r#"{"rows":[{"keys":["2026-12-26"]}]}"#.to_string(),
                    });
                }
                // One full page followed by a short page, to exercise paging.
                let start_row = payload["startRow"].as_u64().unwrap_or(0) as usize;
                if start_row == 0 {
                    let row = r#"{"keys":["k"],"row":0}"#;
                    let rows = vec![row; ROW_LIMIT].join(",");
                    return Ok(super::super::HttpResponse {
                        status: 200,
                        body: format!(r#"{{"rows":[{rows}]}}"#),
                    });
                }
                return Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"rows":[{"keys":["last"]}]}"#.to_string(),
                });
            }
            let rows = request.body.as_deref().unwrap_or("").lines().count();
            Ok(super::super::HttpResponse {
                status: 200,
                body: format!(r#"{{"successful_rows":{rows},"quarantined_rows":0}}"#),
            })
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::new(&[
            (ACCESS_TOKEN_ENV, "google-secret"),
            (SYNC_TOKEN_ENV, "sync-secret"),
        ]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "1", false, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(log.last().unwrap(), "1 days appended to search_console_raw");
        // The totals report has two pages: from 0 and from 25000.
        assert!(log[0].starts_with("2026-12-26 totals from 0: 25000 rows, "));
        assert!(log[1].starts_with("2026-12-26 totals from 25000: 1 rows, "));

        let requests = network.recorded();
        let appends: Vec<_> = requests
            .iter()
            .filter(|request| request.url.contains("tinybird"))
            .collect();
        // One append per dataset (totals has two pages in a single append).
        assert_eq!(appends.len(), 3);
        let first_rows: Vec<Value> = appends[0]
            .body
            .as_deref()
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(first_rows.len(), 2);
        assert_eq!(first_rows[0]["dataset"], "totals");
        assert_eq!(first_rows[0]["date"], "2026-12-26");
        assert_eq!(first_rows[0]["start_row"], 0);
        assert_eq!(first_rows[1]["start_row"], 25000);
        assert_eq!(first_rows[0]["fetched_at"], "2026-12-27 10:00:00");
        assert!(first_rows[0]["body"].as_str().unwrap().contains("\"rows\""));
    }

    #[test]
    fn run_fails_when_no_final_days_are_returned() {
        let network = MockNetwork::new(|request| {
            if request.url.contains("googleapis.com") {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"rows":[]}"#.to_string(),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"successful_rows":0,"quarantined_rows":0}"#.to_string(),
                })
            }
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = MockTokens::new(&[(ACCESS_TOKEN_ENV, "google-secret")]);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "3", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "No final days returned"
        );
    }

    #[test]
    fn report_row_keeps_the_script_field_order() {
        let row = report_row("totals", "2026-12-26", 25000, "2026-12-27 10:00:00", "{}");
        assert_eq!(
            row.to_string(),
            r#"{"dataset":"totals","date":"2026-12-26","start_row":25000,"fetched_at":"2026-12-27 10:00:00","body":"{}"}"#
        );
    }
}
