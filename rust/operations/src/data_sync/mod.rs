//! Ports of the `operations/data-sync` scripts.
//!
//! Every script keeps its pure validation and row shaping as plain functions,
//! while all external effects — HTTP, environment tokens, the local snapshot
//! files and retry sleeps — go through adapter traits. Tests drive the exporters
//! with mocks and temporary fixtures; no real network or tokens are ever used.

pub mod catalog;
pub mod cloudflare;
pub mod d1;
pub mod github;
pub mod product_pages;
pub mod search_console;

#[cfg(test)]
pub mod testing;

/// A minimal HTTP response as seen by the sync exporters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

impl HttpResponse {
    /// Matches `fetch`'s `res.ok`: any 2xx status.
    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Outbound HTTP. Tests implement this with a mock; no real client is provided
/// here because performing real requests is outside the safe local scope.
pub trait NetworkAdapter {
    fn request(
        &self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> Result<HttpResponse, String>;
}

/// Secret lookup by environment variable name. Tests implement this with a
/// mock map; reading the real environment is outside the safe local scope.
pub trait TokenAdapter {
    fn token(&self, name: &str) -> Option<String>;
}

/// Local snapshot file access. [`LocalFilesystem`] backs temporary fixtures
/// in tests; other implementations can serve in-memory maps.
pub trait FilesystemAdapter {
    fn read_to_string(&self, path: &str) -> Result<String, String>;
    fn write(&self, path: &str, contents: &str) -> Result<(), String>;
    fn append(&self, path: &str, contents: &str) -> Result<(), String>;
}

/// The real local filesystem, used with temporary fixture directories.
pub struct LocalFilesystem;

impl FilesystemAdapter for LocalFilesystem {
    fn read_to_string(&self, path: &str) -> Result<String, String> {
        std::fs::read_to_string(path).map_err(|error| format!("{path}: {error}"))
    }

    fn write(&self, path: &str, contents: &str) -> Result<(), String> {
        std::fs::write(path, contents).map_err(|error| format!("{path}: {error}"))
    }

    fn append(&self, path: &str, contents: &str) -> Result<(), String> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .map_err(|error| format!("{path}: {error}"))?;
        file.write_all(contents.as_bytes())
            .map_err(|error| format!("{path}: {error}"))
    }
}

/// Retry and pacing sleeps. Tests record the requested delays instead of
/// waiting in real time.
pub trait Sleeper {
    fn sleep(&self, millis: u64);
}

/// The adapters one sync exporter needs, bundled so call sites stay short.
pub struct SyncIo<'a> {
    pub network: &'a dyn NetworkAdapter,
    pub tokens: &'a dyn TokenAdapter,
    pub fs: &'a dyn FilesystemAdapter,
    pub sleeper: &'a dyn Sleeper,
}

/// `d.toISOString().slice(0, 19).replace("T", " ")` for an ISO timestamp.
pub fn to_datetime(iso: &str) -> String {
    iso.chars().take(19).collect::<String>().replace('T', " ")
}

/// The UTC calendar date (`YYYY-MM-DD`) of an ISO timestamp.
pub fn iso_date(iso: &str) -> &str {
    iso.get(..10).unwrap_or(iso)
}

// Howard Hinnant's civil calendar algorithms, so date shifts need no
// dependency beyond the standard library.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month as i64 + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day as i64 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146097 + day_of_era - 719468
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let days = days + 719468;
    let era = if days >= 0 { days } else { days - 146096 } / 146097;
    let day_of_era = days - era * 146097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36524 - day_of_era / 146096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_prime + 2) / 5 + 1) as u32;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// Shift a `YYYY-MM-DD` date by `days` (negative allowed).
pub fn shift_date(date: &str, days: i64) -> String {
    let (year, month, day) = parse_date(date).unwrap_or((1970, 1, 1));
    let (year, month, day) = civil_from_days(days_from_civil(year, month, day) + days);
    format!("{year:04}-{month:02}-{day:02}")
}

fn parse_date(date: &str) -> Option<(i64, u32, u32)> {
    let mut parts = date.split('-');
    let year = parts.next()?.parse().ok()?;
    let month = parts.next()?.parse().ok()?;
    let day = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some((year, month, day))
}

/// Complete UTC days, newest first: yesterday back to `days` days ago.
pub fn last_days(today: &str, days: usize) -> Vec<String> {
    (1..=days)
        .map(|offset| shift_date(today, -(offset as i64)))
        .collect()
}

/// `daysAgo(n)`: the date `n` days before `today`.
pub fn days_ago(today: &str, n: u32) -> String {
    shift_date(today, -(n as i64))
}

/// JavaScript `Number.isInteger` for a parsed JSON value.
pub fn is_json_integer(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::Number(number) => {
            if number.as_i64().is_some() || number.as_u64().is_some() {
                return true;
            }
            number
                .as_f64()
                .is_some_and(|number| number.is_finite() && number.fract() == 0.0)
        }
        _ => false,
    }
}

/// JavaScript `String(number)` for the integer values the sync scripts emit.
pub fn js_number_to_string(value: &serde_json::Value) -> String {
    use serde_json::Value;
    match value {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else if let Some(integer) = number.as_u64() {
                integer.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.is_finite() && float.fract() == 0.0 {
                    format!("{float:.0}")
                } else {
                    float.to_string()
                }
            } else {
                number.to_string()
            }
        }
        _ => value.to_string(),
    }
}

/// Parse a CLI count the way `Number(count)` + `Number.isSafeInteger` do.
pub fn parse_safe_count(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let number = if trimmed.is_empty() {
        0.0
    } else {
        trimmed.parse::<f64>().ok()?
    };
    if !number.is_finite()
        || number.fract() != 0.0
        || number < 0.0
        || number > 9_007_199_254_740_991.0
    {
        return None;
    }
    Some(number as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_iso_datetimes_like_to_iso_string() {
        assert_eq!(
            to_datetime("2026-12-27T19:21:00.123Z"),
            "2026-12-27 19:21:00"
        );
        assert_eq!(
            to_datetime("2026-01-01T00:00:00.000Z"),
            "2026-01-01 00:00:00"
        );
        assert_eq!(iso_date("2026-12-27T19:21:00.123Z"), "2026-12-27");
    }

    #[test]
    fn shifts_dates_across_month_and_year_boundaries() {
        assert_eq!(shift_date("2026-12-27", -1), "2026-12-26");
        assert_eq!(shift_date("2026-01-01", -1), "2025-12-31");
        assert_eq!(shift_date("2026-03-01", -1), "2026-02-28");
        assert_eq!(shift_date("2024-03-01", -1), "2024-02-29");
        assert_eq!(shift_date("2026-12-31", 1), "2027-01-01");
        assert_eq!(days_ago("2026-12-27", 0), "2026-12-27");
        assert_eq!(days_ago("2026-12-27", 7), "2026-12-20");
    }

    #[test]
    fn lists_complete_days_newest_first() {
        assert_eq!(
            last_days("2026-12-27", 3),
            vec!["2026-12-26", "2026-12-25", "2026-12-24"]
        );
        assert!(last_days("2026-12-27", 0).is_empty());
    }

    #[test]
    fn parses_safe_counts_like_javascript() {
        assert_eq!(parse_safe_count("5"), Some(5));
        assert_eq!(parse_safe_count(" 12 "), Some(12));
        assert_eq!(parse_safe_count(""), Some(0));
        assert_eq!(parse_safe_count("abc"), None);
        assert_eq!(parse_safe_count("5.5"), None);
        assert_eq!(parse_safe_count("-3"), None);
        assert_eq!(parse_safe_count("9007199254740992"), None);
    }

    #[test]
    fn recognizes_json_integers_and_formats_them_like_javascript() {
        assert!(is_json_integer(&serde_json::json!(42)));
        assert!(is_json_integer(&serde_json::json!(1.0)));
        assert!(!is_json_integer(&serde_json::json!(1.5)));
        assert!(!is_json_integer(&serde_json::json!("42")));
        assert_eq!(js_number_to_string(&serde_json::json!(42)), "42");
        assert_eq!(js_number_to_string(&serde_json::json!(1.0)), "1");
    }
}
