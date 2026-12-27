//! Ports of `operations/data-sync/append-d1-snapshot.mjs` and
//! `operations/data-sync/d1-to-tinybird.sh`: collect every D1 page into one
//! NDJSON snapshot, then append it to the Tinybird datasource of the same
//! name in batches below the Events API limit.

use super::{parse_safe_count, NetworkAdapter, SyncIo};
use serde_json::{Map, Value};

pub const TINYBIRD_BASE: &str = "https://api.europe-west2.gcp.tinybird.co";
pub const ENTER_SYNC_URL: &str = "https://enter.pollinations.ai/api/admin/trigger-d1-sync";
pub const APPEND_TOKEN_ENV: &str = "TINYBIRD_D1_APPEND_TOKEN";
pub const EXPORT_TOKEN_ENV: &str = "EXPORT_TOKEN";
pub const DATASOURCE_ENV: &str = "DATASOURCE";
/// Keep requests below the Events API limit.
pub const MAX_BATCH_BYTES: usize = 8_000_000;
pub const MAX_PAGES: u32 = 1000;
pub const PAGE_PAUSE_MS: u64 = 10_000;

/// Pure: inject the expected row count as the first field of a jq-emitted
/// snapshot row, preserving its field values.
pub fn snapshot_row(line: &str, expected: u64) -> Result<String, String> {
    if !line.starts_with('{') || !line.ends_with('}') {
        return Err("Invalid snapshot row".to_string());
    }
    Ok(format!("{{\"snapshot_rows\":{expected},{}", &line[1..]))
}

/// Batches snapshot rows below the Events API body limit.
#[derive(Default)]
pub struct Batcher {
    batch: Vec<String>,
    bytes: usize,
    rows: usize,
}

impl Batcher {
    pub fn rows(&self) -> usize {
        self.rows
    }

    pub fn is_empty(&self) -> bool {
        self.batch.is_empty()
    }

    pub fn take_batch(&mut self) -> Vec<String> {
        self.bytes = 0;
        std::mem::take(&mut self.batch)
    }

    /// Push a row; returns the previous batch when adding this row would
    /// exceed the batch byte limit.
    pub fn push(&mut self, row: String) -> Option<Vec<String>> {
        // `Buffer.byteLength(row) + 1`: UTF-8 bytes plus the newline.
        let size = row.len() + 1;
        let flushed = if !self.batch.is_empty() && self.bytes + size > MAX_BATCH_BYTES {
            Some(self.take_batch())
        } else {
            None
        };
        self.batch.push(row);
        self.bytes += size;
        self.rows += 1;
        flushed
    }
}

#[derive(serde::Deserialize)]
struct IngestResult {
    successful_rows: u64,
    quarantined_rows: u64,
}

/// POST one batch and require a complete, unquarantined ingest.
fn append_batch(
    network: &dyn NetworkAdapter,
    token: &str,
    url: &str,
    lines: &[String],
) -> Result<(), String> {
    let body = lines.join("\n");
    let authorization = format!("Bearer {token}");
    let response = network.request(
        "POST",
        url,
        &[("Authorization", authorization.as_str())],
        Some(&body),
    )?;
    if response.status != 200 {
        return Err(format!("Tinybird HTTP {}", response.status));
    }
    let result: IngestResult =
        serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
    if result.successful_rows != lines.len() as u64 || result.quarantined_rows != 0 {
        return Err("Incomplete or quarantined Tinybird batch".to_string());
    }
    Ok(())
}

/// Port of `append-d1-snapshot.mjs`: read a local NDJSON snapshot and append
/// it in batches. Returns the log lines (none in the script itself).
pub fn append_d1_snapshot(
    io: &SyncIo,
    file: &str,
    count: &str,
    datasource: &str,
) -> Result<Vec<String>, String> {
    let expected = parse_safe_count(count).filter(|expected| *expected > 0);
    let token = io.tokens.token(APPEND_TOKEN_ENV);
    if expected.is_none() || datasource.is_empty() || token.is_none() {
        return Err("Missing snapshot size, datasource or append token".to_string());
    }
    let expected = expected.expect("checked above");
    let token = token.expect("checked above");

    let url = format!("{TINYBIRD_BASE}/v0/events?name={datasource}&wait=true");
    let contents = io.fs.read_to_string(file)?;
    let mut batcher = Batcher::default();
    for line in contents.lines() {
        // jq emits one compact JSON object per line. Preserve its field values.
        let row = snapshot_row(line, expected)?;
        if let Some(batch) = batcher.push(row) {
            append_batch(io.network, &token, &url, &batch)?;
        }
    }
    if batcher.rows() as u64 != expected {
        return Err("Incomplete local snapshot".to_string());
    }
    // Like the script, the final (possibly empty) batch is always appended.
    append_batch(io.network, &token, &url, &batcher.take_batch())?;
    Ok(Vec::new())
}

/// One validated D1 export page.
pub struct Page {
    pub rows: Vec<Value>,
    pub done: bool,
    pub next_cursor: Option<String>,
}

/// Pure: validate a trigger-d1-sync response the way the jq filter does:
/// `success == true`, `rows` an array and `done` a boolean.
pub fn parse_page(body: &str) -> Result<Page, String> {
    let page: Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
    let valid = page.get("success").and_then(Value::as_bool) == Some(true)
        && page.get("rows").is_some_and(Value::is_array)
        && page.get("done").is_some_and(Value::is_boolean);
    if !valid {
        return Err("invalid page response".to_string());
    }
    Ok(Page {
        rows: page
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        done: page.get("done").and_then(Value::as_bool).unwrap_or(false),
        next_cursor: page
            .get("next_cursor")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Pure: the request payload for one page; the cursor is omitted on page one.
pub fn page_payload(datasource: &str, cursor: &str) -> String {
    let mut payload = Map::new();
    payload.insert("datasource".into(), Value::from(datasource));
    if !cursor.is_empty() {
        payload.insert("cursor".into(), Value::from(cursor));
    }
    Value::Object(payload).to_string()
}

/// Pure: append `synced_at` to one snapshot row (jq `row + {synced_at}`).
pub fn snapshot_line(row: &Value, synced_at: &str) -> String {
    let mut object = row.as_object().cloned().unwrap_or_default();
    object.insert("synced_at".into(), Value::from(synced_at));
    Value::Object(object).to_string()
}

/// Port of `d1-to-tinybird.sh`: page the Enter D1 export into one local NDJSON
/// snapshot, then append it through [`append_d1_snapshot`]. `work_dir` is the
/// RUNNER_TEMP folder (a fresh temporary directory for local runs) and
/// `synced_at` is the current UTC time formatted `YYYY-MM-DD HH:MM:SS`.
pub fn d1_to_tinybird(
    io: &SyncIo,
    datasource: &str,
    work_dir: &str,
    synced_at: &str,
) -> Result<Vec<String>, String> {
    if io.tokens.token(APPEND_TOKEN_ENV).is_none() {
        return Err("Missing Tinybird append token".to_string());
    }
    // Like the script, EXPORT_TOKEN is sent as-is; a missing one yields an
    // empty bearer, exactly what curl would send.
    let export_token = io.tokens.token(EXPORT_TOKEN_ENV).unwrap_or_default();

    let snapshot = format!("{work_dir}/{datasource}.ndjson");
    io.fs.write(&snapshot, "")?;

    let mut log = Vec::new();
    let mut cursor = String::new();
    let mut total_rows = 0u64;
    let mut pages = 0u32;
    loop {
        pages += 1;
        if pages > MAX_PAGES {
            return Err(format!("::error::{datasource} exceeded {MAX_PAGES} pages"));
        }

        let payload = page_payload(datasource, &cursor);
        // Space out all reads, including retries and the first page.
        io.sleeper.sleep(PAGE_PAUSE_MS);
        let authorization = format!("Bearer {export_token}");
        let mut response = io.network.request(
            "POST",
            ENTER_SYNC_URL,
            &[
                ("Authorization", authorization.as_str()),
                ("Content-Type", "application/json"),
            ],
            Some(&payload),
        )?;
        // curl --retry 2 --retry-delay 10: retry transient (5xx) failures.
        for _ in 0..2 {
            if response.status < 500 {
                break;
            }
            io.sleeper.sleep(PAGE_PAUSE_MS);
            response = io.network.request(
                "POST",
                ENTER_SYNC_URL,
                &[
                    ("Authorization", authorization.as_str()),
                    ("Content-Type", "application/json"),
                ],
                Some(&payload),
            )?;
        }

        if response.status != 200 {
            return Err(format!(
                "::error::{datasource} page {pages} failed with HTTP {}",
                response.status
            ));
        }
        let page = parse_page(&response.body).map_err(|_| {
            format!("::error::{datasource} page {pages} returned an invalid response")
        })?;

        total_rows += page.rows.len() as u64;
        for row in &page.rows {
            io.fs
                .append(&snapshot, &format!("{}\n", snapshot_line(row, synced_at)))?;
        }
        log.push(format!(
            "{datasource} page {pages}: {} rows",
            page.rows.len()
        ));

        if page.done {
            break;
        }
        cursor = page.next_cursor.unwrap_or_default();
        if cursor.is_empty() {
            return Err(format!(
                "::error::{datasource} page {pages} did not return next_cursor"
            ));
        }
    }

    if total_rows == 0 {
        return Err(format!(
            "::error::{datasource} export was empty; keeping the existing Tinybird snapshot"
        ));
    }

    append_d1_snapshot(io, &snapshot, &total_rows.to_string(), datasource)?;
    log.push(format!(
        "::notice::{datasource} appended {total_rows} rows across {pages} pages"
    ));
    Ok(log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_sync::testing::{local_fs, MockNetwork, MockSleeper, MockTokens, TempDir};
    use serde_json::json;

    #[test]
    fn snapshot_rows_are_validated_and_tagged() {
        assert_eq!(
            snapshot_row(r#"{"a":1,"b":2}"#, 5).unwrap(),
            r#"{"snapshot_rows":5,"a":1,"b":2}"#
        );
        assert_eq!(
            snapshot_row("not json", 5).unwrap_err(),
            "Invalid snapshot row"
        );
        assert_eq!(
            snapshot_row(r#"{"a":1"#, 5).unwrap_err(),
            "Invalid snapshot row"
        );
        assert_eq!(
            snapshot_row(r#"[1,2]"#, 5).unwrap_err(),
            "Invalid snapshot row"
        );
    }

    #[test]
    fn batcher_flushes_before_exceeding_the_byte_limit() {
        let mut batcher = Batcher::default();
        let row = "x".repeat(MAX_BATCH_BYTES / 2);
        assert!(batcher.push(row.clone()).is_none());
        // Adding one more half-sized row would exceed the limit: flush first.
        let flushed = batcher.push(row).expect("first batch flushed");
        assert_eq!(flushed.len(), 1);
        assert_eq!(batcher.rows(), 2);
        assert!(!batcher.is_empty());
        let last = batcher.take_batch();
        assert_eq!(last.len(), 1);
        assert!(batcher.is_empty());
    }

    #[test]
    fn pages_are_validated_like_the_jq_filter() {
        let page =
            parse_page(r#"{"success":true,"rows":[{"a":1}],"done":false,"next_cursor":"abc"}"#)
                .unwrap();
        assert_eq!(page.rows.len(), 1);
        assert!(!page.done);
        assert_eq!(page.next_cursor.as_deref(), Some("abc"));

        for invalid in [
            r#"{"success":false,"rows":[],"done":true}"#,
            r#"{"success":true,"rows":{},"done":true}"#,
            r#"{"success":true,"rows":[],"done":"yes"}"#,
            "not json",
        ] {
            assert!(parse_page(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn payloads_and_snapshot_lines_match_the_script() {
        assert_eq!(page_payload("d1_user", ""), r#"{"datasource":"d1_user"}"#);
        assert_eq!(
            page_payload("d1_user", "abc"),
            r#"{"datasource":"d1_user","cursor":"abc"}"#
        );
        assert_eq!(
            snapshot_line(&json!({"a": 1}), "2026-12-27 10:00:00"),
            r#"{"a":1,"synced_at":"2026-12-27 10:00:00"}"#
        );
        // An existing synced_at is overwritten, as with jq's `+`.
        assert_eq!(
            snapshot_line(&json!({"synced_at": "old", "a": 1}), "new"),
            r#"{"synced_at":"new","a":1}"#
        );
    }

    fn tinybird_ok(rows: usize) -> String {
        format!(r#"{{"successful_rows":{rows},"quarantined_rows":0}}"#)
    }

    #[test]
    fn append_d1_snapshot_validates_args_and_appends_batches() {
        let temp = TempDir::new("append");
        let file = temp.write_fixture("snapshot.ndjson", "{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n");
        let fs = local_fs();
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(APPEND_TOKEN_ENV, "append-secret")]);

        // Missing token, datasource or a bad count all share one error.
        let network = MockNetwork::responding(200, &tinybird_ok(3));
        let io = SyncIo {
            network: &network,
            tokens: &MockTokens::empty(),
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            append_d1_snapshot(&io, &file, "3", "d1_user").unwrap_err(),
            "Missing snapshot size, datasource or append token"
        );
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            append_d1_snapshot(&io, &file, "abc", "d1_user").unwrap_err(),
            "Missing snapshot size, datasource or append token"
        );
        assert_eq!(
            append_d1_snapshot(&io, &file, "3", "").unwrap_err(),
            "Missing snapshot size, datasource or append token"
        );

        // A count that does not match the file is an incomplete snapshot.
        assert_eq!(
            append_d1_snapshot(&io, &file, "4", "d1_user").unwrap_err(),
            "Incomplete local snapshot"
        );

        // A valid run posts one batch with snapshot_rows injected.
        let network = MockNetwork::new(|request| {
            assert_eq!(
                request.url,
                "https://api.europe-west2.gcp.tinybird.co/v0/events?name=d1_user&wait=true"
            );
            assert_eq!(
                request.headers,
                vec![(
                    "Authorization".to_string(),
                    "Bearer append-secret".to_string()
                )]
            );
            let body = request.body.as_deref().unwrap();
            let lines: Vec<&str> = body.lines().collect();
            Ok(super::super::HttpResponse {
                status: 200,
                body: tinybird_ok(lines.len()),
            })
        });
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        append_d1_snapshot(&io, &file, "3", "d1_user").unwrap();
        let requests = network.recorded();
        assert_eq!(requests.len(), 1);
        let body: Vec<Value> = requests[0]
            .body
            .as_deref()
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(body.len(), 3);
        for (index, row) in body.iter().enumerate() {
            assert_eq!(row["snapshot_rows"], 3);
            assert_eq!(row["a"], (index + 1) as i64);
        }
    }

    #[test]
    fn append_d1_snapshot_rejects_invalid_rows_and_bad_ingest() {
        let temp = TempDir::new("append-bad");
        let fs = local_fs();
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(APPEND_TOKEN_ENV, "append-secret")]);

        let bad = temp.write_fixture("bad.ndjson", "{\"a\":1}\nnot json\n");
        let network = MockNetwork::responding(200, &tinybird_ok(1));
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            append_d1_snapshot(&io, &bad, "2", "d1_user").unwrap_err(),
            "Invalid snapshot row"
        );

        let good = temp.write_fixture("good.ndjson", "{\"a\":1}\n");
        let network = MockNetwork::responding(200, r#"{"successful_rows":0,"quarantined_rows":1}"#);
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            append_d1_snapshot(&io, &good, "1", "d1_user").unwrap_err(),
            "Incomplete or quarantined Tinybird batch"
        );

        let network = MockNetwork::responding(500, "oops");
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            append_d1_snapshot(&io, &good, "1", "d1_user").unwrap_err(),
            "Tinybird HTTP 500"
        );
    }

    #[test]
    fn d1_to_tinybird_pages_then_appends_the_snapshot() {
        let temp = TempDir::new("d1");
        let fs = local_fs();
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[
            (APPEND_TOKEN_ENV, "append-secret"),
            (EXPORT_TOKEN_ENV, "export-secret"),
        ]);

        let pages = [
            r#"{"success":true,"rows":[{"a":1},{"a":2}],"done":false,"next_cursor":"page2"}"#,
            r#"{"success":true,"rows":[{"a":3}],"done":true}"#,
        ];
        let network = MockNetwork::new(move |request| {
            if request.url == ENTER_SYNC_URL {
                let index = request
                    .body
                    .as_deref()
                    .and_then(|body| {
                        let payload: Value = serde_json::from_str(body).ok()?;
                        payload
                            .get("cursor")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .map(|cursor| if cursor == "page2" { 1 } else { 0 })
                    .unwrap_or(0);
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: pages[index].to_string(),
                })
            } else {
                // The Tinybird append: count the posted rows.
                let rows = request.body.as_deref().unwrap_or("").lines().count();
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: tinybird_ok(rows),
                })
            }
        });
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        let work_dir = temp.path.to_string_lossy().into_owned();
        let log = d1_to_tinybird(&io, "d1_user", &work_dir, "2026-12-27 10:00:00").unwrap();
        assert_eq!(
            log,
            vec![
                "d1_user page 1: 2 rows",
                "d1_user page 2: 1 rows",
                "::notice::d1_user appended 3 rows across 2 pages"
            ]
        );

        // One pause before each page read, and the snapshot file was written.
        assert_eq!(*sleeper.slept.borrow(), vec![PAGE_PAUSE_MS, PAGE_PAUSE_MS]);
        let snapshot = std::fs::read_to_string(temp.join("d1_user.ndjson")).unwrap();
        let rows: Vec<Value> = snapshot
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["synced_at"], "2026-12-27 10:00:00");

        // The Enter calls carried the export token and the paged payloads.
        let requests = network.recorded();
        let enter_calls: Vec<_> = requests
            .iter()
            .filter(|request| request.url == ENTER_SYNC_URL)
            .collect();
        assert_eq!(enter_calls.len(), 2);
        assert_eq!(enter_calls[0].headers[0].1, "Bearer export-secret");
        let first: Value = serde_json::from_str(enter_calls[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(first, json!({"datasource": "d1_user"}));
        let second: Value = serde_json::from_str(enter_calls[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(second, json!({"datasource": "d1_user", "cursor": "page2"}));

        // The Tinybird append carried all three rows with snapshot_rows.
        let append = requests
            .iter()
            .find(|request| request.url.contains("tinybird"))
            .unwrap();
        let appended: Vec<Value> = append
            .body
            .as_deref()
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(appended.len(), 3);
        assert!(appended.iter().all(|row| row["snapshot_rows"] == 3));
    }

    #[test]
    fn d1_to_tinybird_fails_on_bad_pages_and_empty_exports() {
        let temp = TempDir::new("d1-bad");
        let fs = local_fs();
        let sleeper = MockSleeper::default();
        let tokens = MockTokens::new(&[(APPEND_TOKEN_ENV, "append-secret")]);
        let work_dir = temp.path.to_string_lossy().into_owned();

        // Missing append token.
        let network = MockNetwork::responding(200, "{}");
        let io = SyncIo {
            network: &network,
            tokens: &MockTokens::empty(),
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            d1_to_tinybird(&io, "d1_user", &work_dir, "now").unwrap_err(),
            "Missing Tinybird append token"
        );

        // A non-200 page fails with its HTTP status.
        let network = MockNetwork::responding(500, "overloaded");
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            d1_to_tinybird(&io, "d1_user", &work_dir, "now").unwrap_err(),
            "::error::d1_user page 1 failed with HTTP 500"
        );
        // curl's two retries happened first, each preceded by a pause.
        assert_eq!(
            *sleeper.slept.borrow(),
            vec![PAGE_PAUSE_MS, PAGE_PAUSE_MS, PAGE_PAUSE_MS]
        );

        // An invalid page response is rejected.
        let network = MockNetwork::responding(200, r#"{"success":true,"rows":"no"}"#);
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            d1_to_tinybird(&io, "d1_user", &work_dir, "now").unwrap_err(),
            "::error::d1_user page 1 returned an invalid response"
        );

        // A page without done=true and without next_cursor stops the pagination.
        let network =
            MockNetwork::responding(200, r#"{"success":true,"rows":[{"a":1}],"done":false}"#);
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            d1_to_tinybird(&io, "d1_user", &work_dir, "now").unwrap_err(),
            "::error::d1_user page 1 did not return next_cursor"
        );

        // An empty export keeps the existing Tinybird snapshot.
        let network = MockNetwork::responding(200, r#"{"success":true,"rows":[],"done":true}"#);
        let io = SyncIo {
            network: &network,
            tokens: &tokens,
            fs: &fs,
            sleeper: &sleeper,
        };
        assert_eq!(
            d1_to_tinybird(&io, "d1_user", &work_dir, "now").unwrap_err(),
            "::error::d1_user export was empty; keeping the existing Tinybird snapshot"
        );
    }
}
