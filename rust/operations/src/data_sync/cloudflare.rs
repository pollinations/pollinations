//! Port of `operations/data-sync/cloudflare-traffic-to-tinybird.mjs`: stores
//! raw Cloudflare GraphQL responses for every *.pollinations.ai host in
//! Tinybird `cloudflare_traffic_raw`, per UTC day.
//!
//! Paths are kept only for our own page routes; referrer hosts are filtered to
//! bare hosts so malformed Referer query text never lands in the snapshot.

use super::{
    iso_date, last_days, parse_safe_count, product_pages::traffic_pages, to_datetime, SyncIo,
};
use serde_json::{Map, Value};

pub const ZONE_ID: &str = "1815735e6400a65d924e0e9f9eb6e18a";
pub const TINYBIRD_BASE: &str = "https://api.europe-west2.gcp.tinybird.co";
pub const DATASOURCE: &str = "cloudflare_traffic_raw";
pub const GRAPHQL_URL: &str = "https://api.cloudflare.com/client/v4/graphql";
pub const LIMIT: usize = 10000;
pub const MAX_RETRIES: u32 = 3;
/// Cloudflare allows 300 GraphQL queries per 5 minutes; a day takes ~60.
pub const QUERY_INTERVAL_MS: u64 = 1100;
pub const CLASSIC_HOSTS: &[&str] = &["text.pollinations.ai", "image.pollinations.ai"];
pub const DATASETS: &[&str] = &[
    "page_views",
    "page_referrers",
    "host_views",
    "api_referrers",
];
pub const CLOUDFLARE_TOKEN_ENV: &str = "CLOUDFLARE_API_TOKEN";
pub const SYNC_TOKEN_ENV: &str = "TINYBIRD_SYNC_TOKEN";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dataset {
    All,
    PageViews,
    PageReferrers,
    HostViews,
    ApiReferrers,
}

impl Dataset {
    pub fn name(self) -> Option<&'static str> {
        match self {
            Dataset::All => None,
            Dataset::PageViews => Some("page_views"),
            Dataset::PageReferrers => Some("page_referrers"),
            Dataset::HostViews => Some("host_views"),
            Dataset::ApiReferrers => Some("api_referrers"),
        }
    }

    /// The maximum `--days` for this dataset (a day of everything takes ~2 min).
    pub fn max_days(self) -> u32 {
        match self {
            Dataset::All | Dataset::HostViews => 7,
            Dataset::PageViews => 30,
            Dataset::PageReferrers | Dataset::ApiReferrers => 89,
        }
    }

    fn wanted(self, name: &str) -> bool {
        self == Dataset::All || self.name() == Some(name)
    }
}

/// Pure: parse `--dataset`, matching the script's error message.
pub fn parse_dataset(raw: &str) -> Result<Dataset, String> {
    match raw {
        "all" => Ok(Dataset::All),
        "page_views" => Ok(Dataset::PageViews),
        "page_referrers" => Ok(Dataset::PageReferrers),
        "host_views" => Ok(Dataset::HostViews),
        "api_referrers" => Ok(Dataset::ApiReferrers),
        _ => Err(format!(
            "--dataset must be all or one of {}, got {raw}",
            DATASETS.join(", ")
        )),
    }
}

/// Pure: the adaptive-groups GraphQL query builder.
pub fn groups_query(dimensions: &str, order_by: &str) -> String {
    format!(
        "query ($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {{\n  viewer {{ zones(filter: {{ zoneTag: $zone }}) {{\n    httpRequestsAdaptiveGroups(limit: {LIMIT}, filter: $filter{order_by}) {{\n      count\n      avg {{ sampleInterval }}\n      sum {{ visits }}\n      dimensions {{ {dimensions} }}\n    }}\n  }} }}\n}}"
    )
}

pub fn page_views_query() -> String {
    groups_query(
        "date clientRequestHTTPHost clientRequestPath edgeResponseStatus clientCountryName clientDeviceType userAgentBrowser verifiedBotCategory",
        "",
    )
}

pub fn page_referrers_query() -> String {
    groups_query(
        "date clientRequestHTTPHost clientRequestPath clientRefererHost edgeResponseStatus userAgentBrowser verifiedBotCategory",
        "",
    )
}

pub fn host_views_query() -> String {
    groups_query(
        "date clientRequestHTTPHost edgeResponseStatus edgeResponseContentTypeName clientCountryName clientDeviceType userAgentBrowser verifiedBotCategory",
        "",
    )
}

pub fn api_referrers_query() -> String {
    groups_query(
        "date clientRequestHTTPHost clientRefererHost edgeResponseStatus",
        ", orderBy: [count_DESC]",
    )
}

pub fn hosts_query() -> String {
    groups_query("clientRequestHTTPHost", "")
}

/// Pure: referrer hosts are filtered to bare hosts (with port); a malformed
/// Referer can leave query text in the host, and those rows are left out.
pub fn bare_referrer_host() -> Value {
    Value::Array(
        ["?", "#", "@", "/", "=", "&", " "]
            .iter()
            .map(|character| {
                serde_json::json!({ "clientRefererHost_notlike": format!("%{character}%") })
            })
            .collect(),
    )
}

/// Pure: our own HTML page loads on one UTC day, from real visitors.
pub fn page_loads(date: &str) -> Value {
    let or: Vec<Value> = traffic_pages()
        .into_iter()
        .map(|(host, paths)| {
            serde_json::json!({
                "clientRequestHTTPHost": host,
                "clientRequestPath_in": paths,
            })
        })
        .collect();
    serde_json::json!({
        "date": date,
        "requestSource": "eyeball",
        "edgeResponseContentTypeName": "html",
        "OR": or,
    })
}

/// Pure: the adaptive groups of a GraphQL response body.
pub fn groups_of(body: &str) -> Result<Vec<Value>, String> {
    let parsed: Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
    parsed
        .pointer("/data/viewer/zones/0/httpRequestsAdaptiveGroups")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "response has no httpRequestsAdaptiveGroups".to_string())
}

/// Pure: merge the two country halves of a split host_views response into one
/// response body, as the script stores them together.
pub fn merge_host_views(first_body: &str, second_body: &str) -> Result<String, String> {
    let mut groups = groups_of(first_body)?;
    groups.extend(groups_of(second_body)?);
    let mut zone = Map::new();
    zone.insert("httpRequestsAdaptiveGroups".into(), Value::Array(groups));
    let mut viewer = Map::new();
    viewer.insert("zones".into(), Value::Array(vec![Value::Object(zone)]));
    let mut data = Map::new();
    data.insert("viewer".into(), Value::Object(viewer));
    let mut root = Map::new();
    root.insert("data".into(), Value::Object(data));
    Ok(Value::Object(root).to_string())
}

/// JavaScript truthiness for a parsed JSON value (`if (errors)`).
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(boolean) => *boolean,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(string) => !string.is_empty(),
        // Arrays and objects are always truthy in JavaScript.
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// fetchWithRetry: retry transient (5xx/429) failures with backoff.
fn fetch_with_retry(
    io: &SyncIo,
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Result<super::HttpResponse, String> {
    for attempt in 1..=MAX_RETRIES {
        let response = io.network.request(method, url, headers, body)?;
        if response.is_ok() {
            return Ok(response);
        }
        let retryable = response.status >= 500 || response.status == 429;
        if !retryable || attempt == MAX_RETRIES {
            return Err(format!("HTTP {} {url}: {}", response.status, response.body));
        }
        io.sleeper.sleep(500 * 2u64.pow(attempt - 1));
    }
    unreachable!("the retry loop always returns")
}

/// One paced GraphQL query; GraphQL errors fail the sync.
fn graphql(io: &SyncIo, token: &str, query: &str, filter: &Value) -> Result<String, String> {
    io.sleeper.sleep(QUERY_INTERVAL_MS);
    let authorization = format!("Bearer {token}");
    let payload = serde_json::json!({
        "query": query,
        "variables": { "zone": ZONE_ID, "filter": filter },
    });
    let response = fetch_with_retry(
        io,
        "POST",
        GRAPHQL_URL,
        &[
            ("Authorization", authorization.as_str()),
            ("Content-Type", "application/json"),
        ],
        Some(&payload.to_string()),
    )?;
    let parsed: Value = serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
    if let Some(errors) = parsed.get("errors").filter(|errors| js_truthy(errors)) {
        return Err(errors.to_string());
    }
    Ok(response.body)
}

/// A full page means Cloudflare cut rows off: fail rather than store a
/// partial day.
fn complete(io: &SyncIo, token: &str, query: &str, filter: &Value) -> Result<String, String> {
    let body = graphql(io, token, query, filter)?;
    if groups_of(&body)?.len() >= LIMIT {
        return Err(format!("{filter} hit the {LIMIT} row limit"));
    }
    Ok(body)
}

/// host_views: a host with more groups than one query returns is fetched as
/// two halves by country code (A–L, M–Z), stored together in one response.
fn host_views(io: &SyncIo, token: &str, filter: &Value) -> Result<String, String> {
    let body = graphql(io, token, &host_views_query(), filter)?;
    if groups_of(&body)?.len() < LIMIT {
        return Ok(body);
    }
    let mut first_filter = filter.as_object().cloned().unwrap_or_default();
    first_filter.insert("clientCountryName_lt".into(), Value::from("M"));
    let first_half = complete(io, token, &host_views_query(), &Value::Object(first_filter))?;
    let mut second_filter = filter.as_object().cloned().unwrap_or_default();
    second_filter.insert("clientCountryName_geq".into(), Value::from("M"));
    let second_half = complete(
        io,
        token,
        &host_views_query(),
        &Value::Object(second_filter),
    )?;
    merge_host_views(&first_half, &second_half)
}

#[derive(serde::Deserialize)]
struct IngestResult {
    successful_rows: u64,
    quarantined_rows: u64,
}

/// One request per response: a body can be over two megabytes.
fn append(
    io: &SyncIo,
    token: &str,
    row: &Value,
    date: &str,
    dataset: &str,
    host: &str,
) -> Result<(), String> {
    let url = format!("{TINYBIRD_BASE}/v0/events?name={DATASOURCE}&wait=true");
    let authorization = format!("Bearer {token}");
    let response = fetch_with_retry(
        io,
        "POST",
        &url,
        &[("Authorization", authorization.as_str())],
        Some(&row.to_string()),
    )?;
    let result: IngestResult =
        serde_json::from_str(&response.body).map_err(|error| error.to_string())?;
    if result.successful_rows != 1 || result.quarantined_rows > 0 {
        return Err(format!(
            "{date} {dataset} {host}: {} rows quarantined",
            result.quarantined_rows
        ));
    }
    Ok(())
}

/// Log one fetched row and append it unless this is a dry run.
#[allow(clippy::too_many_arguments)]
fn emit(
    io: &SyncIo,
    sync_token: Option<&str>,
    fetched_at: &str,
    dataset: &str,
    date: &str,
    host: &str,
    body: String,
    count: &mut usize,
    log: &mut Vec<String>,
) -> Result<(), String> {
    let groups = groups_of(&body)?.len();
    log.push(format!(
        "{date} {dataset} {host}: {groups} groups, {} bytes",
        crate::text::len(&body)
    ));
    *count += 1;
    if let Some(token) = sync_token {
        let mut row = Map::new();
        row.insert("dataset".into(), Value::from(dataset));
        row.insert("date".into(), Value::from(date));
        row.insert("host".into(), Value::from(host));
        row.insert("body".into(), Value::from(body));
        row.insert("fetched_at".into(), Value::from(fetched_at));
        append(io, token, &Value::Object(row), date, dataset, host)?;
    }
    Ok(())
}

/// Exporter: fetch the requested days and datasets and append each response.
/// `now_iso` is the current ISO timestamp, injected for deterministic tests.
pub fn run(
    io: &SyncIo,
    days_raw: &str,
    dataset_raw: &str,
    dry_run: bool,
    now_iso: &str,
) -> Result<Vec<String>, String> {
    let cloudflare_token = io
        .tokens
        .token(CLOUDFLARE_TOKEN_ENV)
        .ok_or_else(|| format!("{CLOUDFLARE_TOKEN_ENV} env var is required"))?;
    if !dry_run && io.tokens.token(SYNC_TOKEN_ENV).is_none() {
        return Err(format!("{SYNC_TOKEN_ENV} env var is required"));
    }

    let dataset = parse_dataset(dataset_raw)?;
    let max_days = dataset.max_days();
    let days = parse_safe_count(days_raw).filter(|days| (1..=max_days as u64).contains(days));
    let Some(days) = days else {
        return Err(format!(
            "--days must be a whole number from 1 to {max_days} for {dataset_raw}, got {days_raw}"
        ));
    };

    let today = iso_date(now_iso);
    let fetched_at = to_datetime(now_iso);
    let sync_token = if dry_run {
        None
    } else {
        Some(io.tokens.token(SYNC_TOKEN_ENV).expect("checked above"))
    };

    let mut log = Vec::new();
    let mut count = 0usize;

    for date in last_days(today, days as usize) {
        if dataset.wanted("page_views") {
            let body = complete(
                io,
                &cloudflare_token,
                &page_views_query(),
                &page_loads(&date),
            )?;
            emit(
                io,
                sync_token.as_deref(),
                &fetched_at,
                "page_views",
                &date,
                "",
                body,
                &mut count,
                &mut log,
            )?;
        }
        if dataset.wanted("host_views") {
            let real = serde_json::json!({ "date": date, "requestSource": "eyeball" });
            let mut hosts_filter = real.as_object().cloned().unwrap_or_default();
            hosts_filter.insert(
                "clientRequestHTTPHost_like".into(),
                Value::from("%pollinations.ai"),
            );
            let hosts_body = complete(
                io,
                &cloudflare_token,
                &hosts_query(),
                &Value::Object(hosts_filter),
            )?;
            let hosts: Vec<String> = groups_of(&hosts_body)?
                .iter()
                .filter_map(|group| {
                    group
                        .pointer("/dimensions/clientRequestHTTPHost")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect();
            for host in hosts {
                let mut filter = real.as_object().cloned().unwrap_or_default();
                filter.insert("clientRequestHTTPHost".into(), Value::from(host.as_str()));
                let body = host_views(io, &cloudflare_token, &Value::Object(filter))?;
                emit(
                    io,
                    sync_token.as_deref(),
                    &fetched_at,
                    "host_views",
                    &date,
                    &host,
                    body,
                    &mut count,
                    &mut log,
                )?;
            }
        }
    }
    // After every day of the established datasets, so a failure in a newer
    // one cannot cost any of their days.
    if dataset.wanted("page_referrers") {
        for date in last_days(today, days as usize) {
            let mut filter = page_loads(&date).as_object().cloned().unwrap_or_default();
            filter.insert("AND".into(), bare_referrer_host());
            let body = complete(
                io,
                &cloudflare_token,
                &page_referrers_query(),
                &Value::Object(filter),
            )?;
            emit(
                io,
                sync_token.as_deref(),
                &fetched_at,
                "page_referrers",
                &date,
                "",
                body,
                &mut count,
                &mut log,
            )?;
        }
    }
    if dataset.wanted("api_referrers") {
        for date in last_days(today, days as usize) {
            for host in CLASSIC_HOSTS {
                // A full page is expected here: the largest groups, by count.
                let filter = serde_json::json!({
                    "date": date,
                    "requestSource": "eyeball",
                    "clientRequestHTTPHost": host,
                    "AND": bare_referrer_host(),
                });
                let body = graphql(io, &cloudflare_token, &api_referrers_query(), &filter)?;
                emit(
                    io,
                    sync_token.as_deref(),
                    &fetched_at,
                    "api_referrers",
                    &date,
                    host,
                    body,
                    &mut count,
                    &mut log,
                )?;
            }
        }
    }

    log.push(format!(
        "{count} responses {}",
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

    fn groups_body(groups: &[Value]) -> String {
        serde_json::json!({
            "data": { "viewer": { "zones": [ { "httpRequestsAdaptiveGroups": groups } ] } }
        })
        .to_string()
    }

    fn group(host: &str) -> Value {
        json!({ "count": 1, "dimensions": { "clientRequestHTTPHost": host } })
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

    fn tokens(dry_run: bool) -> MockTokens {
        let mut pairs = vec![(CLOUDFLARE_TOKEN_ENV, "cf-secret")];
        if !dry_run {
            pairs.push((SYNC_TOKEN_ENV, "sync-secret"));
        }
        MockTokens::new(&pairs)
    }

    /// Route GraphQL calls by query and filter; Tinybird accepts one row.
    fn graphql_mock(
        handler: impl Fn(&Value, &Value) -> Result<String, String> + 'static,
    ) -> MockNetwork {
        MockNetwork::new(move |request| {
            if request.url == GRAPHQL_URL {
                let payload: Value =
                    serde_json::from_str(request.body.as_deref().unwrap()).unwrap();
                let query = payload["query"].as_str().unwrap().to_string();
                let filter = payload["variables"]["filter"].clone();
                match handler(&Value::String(query), &filter) {
                    Ok(body) => Ok(super::super::HttpResponse { status: 200, body }),
                    Err(error) => Err(error),
                }
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"successful_rows":1,"quarantined_rows":0}"#.to_string(),
                })
            }
        })
    }

    #[test]
    fn query_builders_match_the_script() {
        let query = groups_query("date clientRequestHTTPHost", ", orderBy: [count_DESC]");
        assert!(query.starts_with(
            "query ($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {\n  viewer { zones(filter: { zoneTag: $zone }) {"
        ));
        assert!(query.contains(
            "httpRequestsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [count_DESC]) {"
        ));
        assert!(query.contains("dimensions { date clientRequestHTTPHost }"));
        assert!(query.ends_with("  } }\n}"));
        assert!(api_referrers_query().contains("orderBy: [count_DESC]"));
        assert!(!hosts_query().contains("orderBy"));
    }

    #[test]
    fn page_loads_and_bare_referrer_host_match_the_script() {
        let loads = page_loads("2026-12-26");
        assert_eq!(loads["date"], "2026-12-26");
        assert_eq!(loads["requestSource"], "eyeball");
        assert_eq!(loads["edgeResponseContentTypeName"], "html");
        let or = loads["OR"].as_array().unwrap();
        assert_eq!(or.len(), 3);
        assert_eq!(or[0]["clientRequestHTTPHost"], "pollinations.ai");
        assert!(or[0]["clientRequestPath_in"]
            .as_array()
            .unwrap()
            .contains(&json!("/docs")));
        assert_eq!(or[2]["clientRequestHTTPHost"], "enter.pollinations.ai");

        let bare = bare_referrer_host();
        let filters = bare.as_array().unwrap();
        assert_eq!(filters.len(), 7);
        assert_eq!(filters[0]["clientRefererHost_notlike"], "%?%");
        assert_eq!(filters[6]["clientRefererHost_notlike"], "% %");
    }

    #[test]
    fn merge_host_views_combines_both_halves() {
        let first = groups_body(&[group("a.pollinations.ai")]);
        let second = groups_body(&[group("b.pollinations.ai"), group("c.pollinations.ai")]);
        let merged = merge_host_views(&first, &second).unwrap();
        let groups = groups_of(&merged).unwrap();
        assert_eq!(groups.len(), 3);
        assert_eq!(
            groups[0].pointer("/dimensions/clientRequestHTTPHost"),
            Some(&json!("a.pollinations.ai"))
        );
        assert_eq!(
            groups[2].pointer("/dimensions/clientRequestHTTPHost"),
            Some(&json!("c.pollinations.ai"))
        );
        // The merged body keeps the script's response envelope.
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert!(parsed
            .pointer("/data/viewer/zones/0/httpRequestsAdaptiveGroups")
            .is_some());
    }

    #[test]
    fn run_validates_tokens_dataset_and_days_in_script_order() {
        let network = graphql_mock(|_, _| Ok(groups_body(&[])));
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;

        let empty = MockTokens::empty();
        let io = make_io(&network, &empty, &sleeper, &fs);
        assert_eq!(
            run(&io, "1", "all", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "CLOUDFLARE_API_TOKEN env var is required"
        );

        let cf_only = MockTokens::new(&[(CLOUDFLARE_TOKEN_ENV, "cf-secret")]);
        let io = make_io(&network, &cf_only, &sleeper, &fs);
        assert_eq!(
            run(&io, "1", "all", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "TINYBIRD_SYNC_TOKEN env var is required"
        );
        // A dry run needs no Tinybird token, and dataset validation comes next.
        assert_eq!(
            run(&io, "1", "bogus", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--dataset must be all or one of page_views, page_referrers, host_views, api_referrers, got bogus"
        );
        assert_eq!(
            run(&io, "8", "all", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7 for all, got 8"
        );
        assert_eq!(
            run(&io, "31", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 30 for page_views, got 31"
        );
        assert_eq!(
            run(&io, "90", "api_referrers", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 89 for api_referrers, got 90"
        );
        assert_eq!(
            run(&io, "2.5", "all", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "--days must be a whole number from 1 to 7 for all, got 2.5"
        );
    }

    #[test]
    fn dry_run_page_views_reads_yesterday_only() {
        let network = graphql_mock(|query, filter| {
            assert_eq!(query, &Value::String(page_views_query()));
            assert_eq!(filter["date"], "2026-12-26");
            assert_eq!(filter["requestSource"], "eyeball");
            assert_eq!(filter["edgeResponseContentTypeName"], "html");
            assert_eq!(filter["OR"].as_array().unwrap().len(), 3);
            Ok(groups_body(&[group("pollinations.ai")]))
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(true);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "1", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(log.len(), 2);
        assert!(log[0].starts_with("2026-12-26 page_views : 1 groups, "));
        assert_eq!(log[1], "1 responses read");

        // One paced GraphQL query, and no Tinybird appends.
        assert_eq!(*sleeper.slept.borrow(), vec![QUERY_INTERVAL_MS]);
        assert!(network
            .recorded()
            .iter()
            .all(|request| request.url == GRAPHQL_URL));
        let request = &network.recorded()[0];
        assert_eq!(request.headers[0].1, "Bearer cf-secret");
        let payload: Value = serde_json::from_str(request.body.as_deref().unwrap()).unwrap();
        assert_eq!(payload["variables"]["zone"], ZONE_ID);
    }

    #[test]
    fn full_run_fetches_every_dataset_in_script_order() {
        let network = graphql_mock(|query, filter| {
            let query = query.as_str().unwrap();
            if query == hosts_query() {
                assert_eq!(filter["clientRequestHTTPHost_like"], "%pollinations.ai");
                return Ok(groups_body(&[
                    group("text.pollinations.ai"),
                    group("image.pollinations.ai"),
                ]));
            }
            if query == host_views_query() {
                return Ok(groups_body(&[group(
                    filter["clientRequestHTTPHost"].as_str().unwrap(),
                )]));
            }
            if query == page_views_query() {
                return Ok(groups_body(&[group("pollinations.ai")]));
            }
            if query == page_referrers_query() {
                assert!(filter["AND"].is_array());
                return Ok(groups_body(&[group("pollinations.ai")]));
            }
            if query == api_referrers_query() {
                assert!(filter["AND"].is_array());
                return Ok(groups_body(&[group("ref.example.com")]));
            }
            Err(format!("unexpected query {query}"))
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(false);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "1", "all", false, "2026-12-27T10:00:00.000Z").unwrap();

        // page_views, host_views × 2 hosts, page_referrers, api_referrers × 2.
        assert_eq!(log.len(), 1 + 6);
        assert!(log[0].starts_with("2026-12-26 page_views : 1 groups, "));
        assert!(log[1].starts_with("2026-12-26 host_views text.pollinations.ai: 1 groups, "));
        assert!(log[2].starts_with("2026-12-26 host_views image.pollinations.ai: 1 groups, "));
        assert!(log[3].starts_with("2026-12-26 page_referrers : 1 groups, "));
        assert!(log[4].starts_with("2026-12-26 api_referrers text.pollinations.ai: 1 groups, "));
        assert!(log[5].starts_with("2026-12-26 api_referrers image.pollinations.ai: 1 groups, "));
        assert_eq!(log[6], "6 responses appended to cloudflare_traffic_raw");

        // Every row was appended with its fetched_at, one request per row.
        let requests = network.recorded();
        let appends: Vec<_> = requests
            .iter()
            .filter(|request| request.url.contains("tinybird"))
            .collect();
        assert_eq!(appends.len(), 6);
        let first: Value = serde_json::from_str(appends[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(first["dataset"], "page_views");
        assert_eq!(first["date"], "2026-12-26");
        assert_eq!(first["host"], "");
        assert_eq!(first["fetched_at"], "2026-12-27 10:00:00");
        assert_eq!(appends[0].headers[0].1, "Bearer sync-secret");
        let host_row: Value = serde_json::from_str(appends[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(host_row["dataset"], "host_views");
        assert_eq!(host_row["host"], "text.pollinations.ai");
    }

    #[test]
    fn host_views_splits_full_pages_by_country_half() {
        // The first host_views response hits the row limit, so the sync fetches
        // the A–L and M–Z halves and stores them merged.
        let full_page = {
            let group = json!({ "count": 1, "dimensions": { "clientRequestHTTPHost": "text.pollinations.ai" } });
            groups_body(&vec![group; LIMIT])
        };
        let network = graphql_mock(move |query, filter| {
            let query = query.as_str().unwrap();
            if query == hosts_query() {
                return Ok(groups_body(&[group("text.pollinations.ai")]));
            }
            if query == host_views_query() {
                if filter.get("clientCountryName_lt").is_some() {
                    assert_eq!(filter["clientCountryName_lt"], "M");
                    return Ok(groups_body(&[group("a.pollinations.ai")]));
                }
                if filter.get("clientCountryName_geq").is_some() {
                    assert_eq!(filter["clientCountryName_geq"], "M");
                    return Ok(groups_body(&[group("z.pollinations.ai")]));
                }
                return Ok(full_page.clone());
            }
            Err(format!("unexpected query {query}"))
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(true);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "1", "host_views", true, "2026-12-27T10:00:00.000Z").unwrap();
        assert!(log[0].starts_with("2026-12-26 host_views text.pollinations.ai: 2 groups, "));

        // The stored body is the merged halves, not the full page.
        let requests = network.recorded();
        let host_calls: Vec<_> = requests
            .iter()
            .filter(|request| {
                request.url == GRAPHQL_URL
                    && request
                        .body
                        .as_deref()
                        .is_some_and(|body| body.contains("edgeResponseContentTypeName"))
            })
            .collect();
        assert_eq!(host_calls.len(), 3);
    }

    #[test]
    fn full_group_pages_fail_instead_of_storing_partial_days() {
        let full_page = {
            let group = json!({ "count": 1 });
            groups_body(&vec![group; LIMIT])
        };
        let network = graphql_mock(move |_, _| Ok(full_page.clone()));
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(true);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let error = run(&io, "1", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap_err();
        assert!(error.contains("hit the 10000 row limit"), "{error}");
        assert!(error.contains("\"date\":\"2026-12-26\""), "{error}");
    }

    #[test]
    fn graphql_errors_and_http_failures_abort_the_sync() {
        let fs = LocalFilesystem;
        let tokens = tokens(true);

        // GraphQL errors are surfaced as their JSON.
        let sleeper = MockSleeper::default();
        let network =
            graphql_mock(|_, _| Ok(r#"{"errors":[{"message":"bad query"}]}"#.to_string()));
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "1", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            r#"[{"message":"bad query"}]"#
        );

        // A non-retryable HTTP failure reports status, url and body, without
        // any retry sleep (the pacing sleep still happened).
        let sleeper = MockSleeper::default();
        let network = MockNetwork::responding(400, "bad request");
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "1", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap_err(),
            format!("HTTP 400 {GRAPHQL_URL}: bad request")
        );
        assert_eq!(*sleeper.slept.borrow(), vec![QUERY_INTERVAL_MS]);

        // Transient failures are retried with backoff, then succeed.
        let sleeper = MockSleeper::default();
        let calls = std::cell::Cell::new(0);
        let network = MockNetwork::new(move |_| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                Ok(super::super::HttpResponse {
                    status: 503,
                    body: "unavailable".to_string(),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: groups_body(&[group("pollinations.ai")]),
                })
            }
        });
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "1", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(log.last().unwrap(), "1 responses read");
        assert_eq!(*sleeper.slept.borrow(), vec![QUERY_INTERVAL_MS, 500]);
    }

    #[test]
    fn quarantined_appends_fail_the_sync() {
        let network = MockNetwork::new(|request| {
            if request.url == GRAPHQL_URL {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: groups_body(&[group("pollinations.ai")]),
                })
            } else {
                Ok(super::super::HttpResponse {
                    status: 200,
                    body: r#"{"successful_rows":0,"quarantined_rows":1}"#.to_string(),
                })
            }
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(false);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        assert_eq!(
            run(&io, "1", "page_views", false, "2026-12-27T10:00:00.000Z").unwrap_err(),
            "2026-12-26 page_views : 1 rows quarantined"
        );
    }

    #[test]
    fn multiple_days_fetch_newest_first() {
        use std::rc::Rc;
        let dates = Rc::new(std::cell::RefCell::new(Vec::new()));
        let recorded = Rc::clone(&dates);
        let network = graphql_mock(move |_, filter| {
            recorded
                .borrow_mut()
                .push(filter["date"].as_str().unwrap().to_string());
            Ok(groups_body(&[group("pollinations.ai")]))
        });
        let sleeper = MockSleeper::default();
        let fs = LocalFilesystem;
        let tokens = tokens(true);
        let io = make_io(&network, &tokens, &sleeper, &fs);
        let log = run(&io, "3", "page_views", true, "2026-12-27T10:00:00.000Z").unwrap();
        assert_eq!(
            *dates.borrow(),
            vec!["2026-12-26", "2026-12-25", "2026-12-24"]
        );
        assert_eq!(log.last().unwrap(), "3 responses read");
    }
}
