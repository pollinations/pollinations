use std::cmp::Ordering;

/// JSON-shaped input for usage field traversal. Object entries retain their
/// input order, matching the order used by the reference tests.
pub type UsageObject = Vec<(String, UsageValue)>;

#[derive(Debug, Clone, PartialEq)]
pub enum UsageValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<UsageValue>),
    Object(UsageObject),
}

const A_200: &str = concat!(
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
    "aaaaaaaaaa",
);

pub const CORPUS_VERSION: u32 = 1;
pub const CORPUS: &[&str] = &[
    "Hello, world!",
    "The quick brown fox jumps over the lazy dog.",
    "1234567890123456789012345678901234567890",
    "안녕하세요. 폴리네이션 핑거프린트 테스트입니다.",
    "こんにちは、世界。これはテストです。",
    "你好，世界。这是一个测试。",
    "🚀🧪🔬✨🎯🧩🔥💡",
    "def compute(x):\n    return x ** 2 if x else None",
    "https://gen.pollinations.ai/v1/chat/completions?model=x&seed=42#frag",
    "SELECT id, name FROM users WHERE created_at > '2026-01-01' ORDER BY name;",
    "   multiple    spaces     and\ttabs\n\nnewlines   ",
    "CamelCaseIdentifierWithLongName123",
    "\u{dc}n\u{ef}c\u{f6}d\u{e9} \u{e1}\u{e7}cents \u{e8}\u{f1}\u{e7}\u{f6}d\u{e9}",
    "0123456789",
    A_200,
    "MiXeD cAsE sEnTeNcEs AnD nUmBeRs 42",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pair {
    pub candidate: String,
    pub reference: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProbeItem {
    pub chars: usize,
    pub usage: Option<UsageObject>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PerItem {
    pub preview: String,
    pub chars: usize,
    pub candidate: Option<f64>,
    pub reference: Option<f64>,
    pub delta: Option<f64>,
    pub candidate_error: Option<String>,
    pub reference_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageFieldsSummary {
    pub candidate: Vec<String>,
    pub reference: Vec<String>,
    pub extra: Vec<String>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorCounts {
    pub candidate: usize,
    pub reference: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageComparison {
    pub review: String,
    pub flags: Vec<String>,
    pub compared_items: usize,
    pub median_delta: Option<f64>,
    pub delta_range: Option<(f64, f64)>,
    pub usage_fields: UsageFieldsSummary,
    pub errors: ErrorCounts,
    pub per_item: Vec<PerItem>,
}

/// Return the median without mutating the input, or `None` for an empty list.
pub fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }

    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let middle = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        Some(sorted[middle])
    } else {
        Some((sorted[middle - 1] + sorted[middle]) / 2.0)
    }
}

/// Count Unicode code points, matching JavaScript's `[...text].length` for
/// valid Rust UTF-8 strings.
pub fn chars(text: &str) -> usize {
    text.chars().count()
}

/// Return dotted field paths, with an empty prefix by default.
pub fn usage_fields(usage: Option<&UsageObject>) -> Vec<String> {
    usage_fields_with_prefix(usage, "")
}

/// Return dotted field paths using an explicit prefix.
pub fn usage_fields_with_prefix(usage: Option<&UsageObject>, prefix: &str) -> Vec<String> {
    let mut fields = Vec::new();
    if let Some(entries) = usage {
        collect_usage_fields(entries, prefix, &mut fields);
    }
    fields
}

fn collect_usage_fields(entries: &UsageObject, prefix: &str, fields: &mut Vec<String>) {
    for (key, value) in entries {
        let path = format!("{prefix}{key}");
        match value {
            UsageValue::Object(nested) => {
                collect_usage_fields(nested, &format!("{path}."), fields);
            }
            // Arrays, null, and scalar values are leaves in the reference.
            _ => fields.push(path),
        }
    }
}

/// Parse comma-separated `candidate=reference` pairs. `None` represents an
/// undefined JavaScript input and produces an empty list.
pub fn parse_pairs(text: Option<&str>) -> Result<Vec<Pair>, String> {
    let mut pairs = Vec::new();
    for raw_pair in text.unwrap_or("").split(',') {
        let pair = raw_pair.trim();
        if pair.is_empty() {
            continue;
        }

        let mut names = pair.split('=').map(str::trim);
        let candidate = names.next().unwrap_or("");
        let reference = names.next().unwrap_or("");
        if candidate.is_empty() || reference.is_empty() || names.next().is_some() {
            return Err(format!("Bad pair \"{pair}\", expected candidate=reference"));
        }
        pairs.push(Pair {
            candidate: candidate.to_string(),
            reference: reference.to_string(),
        });
    }
    Ok(pairs)
}

/// Return sorted, unique dotted usage paths across probe items.
pub fn fields_of(items: &[ProbeItem]) -> Vec<String> {
    let mut fields: Vec<String> = Vec::new();
    for item in items {
        for field in usage_fields(item.usage.as_ref()) {
            if !fields.contains(&field) {
                fields.push(field);
            }
        }
    }
    // JavaScript's default sort compares UTF-16 code units.
    fields.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    fields
}

fn preview(text: &str) -> String {
    // JavaScript slice(0, 32) counts UTF-16 code units. The fixed corpus does
    // not cut a surrogate pair; lossy conversion only handles that invalid
    // Rust-string edge case.
    let units: Vec<u16> = text.encode_utf16().take(32).collect();
    String::from_utf16_lossy(&units)
}

fn prompt_tokens(item: &ProbeItem) -> Option<f64> {
    let usage = item.usage.as_ref()?;
    match usage
        .iter()
        .find(|(key, _)| key == "prompt_tokens")
        .map(|(_, value)| value)
    {
        Some(UsageValue::Number(value)) if value.is_finite() => Some(*value),
        _ => None,
    }
}

fn has_error(item: &ProbeItem) -> bool {
    item.error.as_ref().is_some_and(|error| !error.is_empty())
}

fn js_truthy_number(value: f64) -> bool {
    value != 0.0 && !value.is_nan()
}

fn js_min(values: &[f64]) -> f64 {
    if values.is_empty() {
        return f64::INFINITY;
    }
    let mut result = values[0];
    for &value in &values[1..] {
        if result.is_nan() || value.is_nan() {
            return f64::NAN;
        }
        if value < result || (value == 0.0 && result == 0.0 && value.is_sign_negative()) {
            result = value;
        }
    }
    result
}

fn js_max(values: &[f64]) -> f64 {
    if values.is_empty() {
        return f64::NEG_INFINITY;
    }
    let mut result = values[0];
    for &value in &values[1..] {
        if result.is_nan() || value.is_nan() {
            return f64::NAN;
        }
        if value > result || (value == 0.0 && result == 0.0 && value.is_sign_positive()) {
            result = value;
        }
    }
    result
}

/// Compare two probe result lists in corpus order. Each list must contain an
/// entry for every corpus item, as required by the reference implementation.
pub fn compare_usage(candidate: &[ProbeItem], reference: &[ProbeItem]) -> UsageComparison {
    let mut per_item = Vec::with_capacity(CORPUS.len());
    for (index, &text) in CORPUS.iter().enumerate() {
        let candidate_tokens = prompt_tokens(&candidate[index]);
        let reference_tokens = prompt_tokens(&reference[index]);
        per_item.push(PerItem {
            preview: preview(text),
            chars: chars(text),
            candidate: candidate_tokens,
            reference: reference_tokens,
            delta: match (candidate_tokens, reference_tokens) {
                (Some(candidate), Some(reference)) => Some(candidate - reference),
                _ => None,
            },
            candidate_error: candidate[index].error.clone(),
            reference_error: reference[index].error.clone(),
        });
    }

    let deltas: Vec<f64> = per_item.iter().filter_map(|item| item.delta).collect();
    let candidate_fields = fields_of(candidate);
    let reference_fields = fields_of(reference);
    let extra_fields = candidate_fields
        .iter()
        .filter(|field| !reference_fields.contains(*field))
        .cloned()
        .collect();
    let missing_fields = reference_fields
        .iter()
        .filter(|field| !candidate_fields.contains(*field))
        .cloned()
        .collect();
    let median_delta = median(&deltas);

    let mut flags = Vec::new();
    if deltas.is_empty() {
        flags.push("no_comparable_usage".to_string());
    } else if deltas.len() < CORPUS.len() {
        flags.push("incomplete".to_string());
    }
    if deltas.iter().copied().any(js_truthy_number) {
        flags.push("input_delta".to_string());
    }

    let delta_range = if deltas.is_empty() {
        None
    } else {
        Some((js_min(&deltas), js_max(&deltas)))
    };

    UsageComparison {
        review: "human".to_string(),
        flags,
        compared_items: deltas.len(),
        median_delta,
        delta_range,
        usage_fields: UsageFieldsSummary {
            candidate: candidate_fields,
            reference: reference_fields,
            extra: extra_fields,
            missing: missing_fields,
        },
        errors: ErrorCounts {
            candidate: candidate.iter().filter(|item| has_error(item)).count(),
            reference: reference.iter().filter(|item| has_error(item)).count(),
        },
        per_item,
    }
}

fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == f64::INFINITY {
        return "Infinity".to_string();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }

    // Rust and JavaScript both choose a shortest round-tripping decimal.
    // Normalize Rust's scientific form using ECMAScript's fixed/exponential
    // notation thresholds instead of rounding the value.
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').expect("scientific float format");
    let exponent: i32 = exponent.parse().expect("float exponent");
    let mut digits = mantissa.replace('.', "");
    while digits.len() > 1 && digits.ends_with('0') {
        digits.pop();
    }
    let n = exponent + 1;
    let mut output = if value.is_sign_negative() {
        "-".to_string()
    } else {
        String::new()
    };

    if n > 21 || n <= -6 {
        output.push(digits.as_bytes()[0] as char);
        if digits.len() > 1 {
            output.push('.');
            output.push_str(&digits[1..]);
        }
        output.push('e');
        let exponential = n - 1;
        if exponential >= 0 {
            output.push('+');
        }
        output.push_str(&exponential.to_string());
    } else if n <= 0 {
        output.push_str("0.");
        output.push_str(&"0".repeat((-n) as usize));
        output.push_str(&digits);
    } else if digits.len() as i32 <= n {
        output.push_str(&digits);
        output.push_str(&"0".repeat((n - digits.len() as i32) as usize));
    } else {
        let split = n as usize;
        output.push_str(&digits[..split]);
        output.push('.');
        output.push_str(&digits[split..]);
    }
    output
}

fn signed(value: f64) -> String {
    let formatted = js_number_to_string(value);
    if value > 0.0 {
        format!("+{formatted}")
    } else {
        formatted
    }
}

/// Format a usage comparison with candidate and reference labels. A nonzero
/// compared-item count requires the range and median produced by compare_usage.
pub fn format_result(candidate: &str, reference: &str, result: &UsageComparison) -> String {
    let head = format!(
        "{}  {} vs {}",
        if result.flags.is_empty() {
            "ok"
        } else {
            "REVIEW"
        },
        candidate,
        reference
    );
    let errors = format!(
        "errors: candidate {}, reference {}",
        result.errors.candidate, result.errors.reference
    );
    if result.compared_items == 0 {
        return format!("{head}: no comparable usage ({errors})");
    }

    let (low, high) = result
        .delta_range
        .expect("delta range required for compared items");
    let median = result
        .median_delta
        .expect("median delta required for compared items");
    let delta = format!(
        "prompt-token delta median {}, range {}..{} over {} items",
        signed(median),
        signed(low),
        signed(high),
        result.compared_items
    );
    if result.compared_items < CORPUS.len() {
        format!("{head}: {delta} ({errors})")
    } else {
        format!("{head}: {delta}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage_object(entries: Vec<(&str, UsageValue)>) -> UsageObject {
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect()
    }

    fn usage_for(text: &str, extra: f64, fields: UsageObject) -> UsageObject {
        let prompt_tokens = 8.0 + (chars(text) as f64 * 0.25).round() + extra;
        let mut usage = vec![
            (
                "prompt_tokens".to_string(),
                UsageValue::Number(prompt_tokens),
            ),
            ("completion_tokens".to_string(), UsageValue::Number(4.0)),
            ("total_tokens".to_string(), UsageValue::Number(12.0)),
        ];
        for (key, value) in fields {
            if let Some((_, existing)) = usage
                .iter_mut()
                .find(|(existing_key, _)| existing_key == &key)
            {
                *existing = value;
            } else {
                usage.push((key, value));
            }
        }
        usage
    }

    fn items(extra: f64, fields: UsageObject) -> Vec<ProbeItem> {
        CORPUS
            .iter()
            .map(|&text| ProbeItem {
                chars: chars(text),
                usage: Some(usage_for(text, extra, fields.clone())),
                error: None,
            })
            .collect()
    }

    fn add_prompt_tokens(item: &mut ProbeItem, amount: f64) {
        let usage = item.usage.as_mut().unwrap();
        let (_, value) = usage
            .iter_mut()
            .find(|(key, _)| key == "prompt_tokens")
            .unwrap();
        if let UsageValue::Number(number) = value {
            *number += amount;
        }
    }

    #[test]
    fn median_matches_reference_cases() {
        let values = [3.0, 1.0, 2.0];
        assert_eq!(median(&values), Some(2.0));
        assert_eq!(values, [3.0, 1.0, 2.0]);
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), Some(2.5));
        assert_eq!(median(&[]), None);
    }

    #[test]
    fn usage_fields_matches_dotted_path_reference_cases() {
        let usage = usage_object(vec![
            ("prompt_tokens", UsageValue::Number(1.0)),
            (
                "completion_tokens_details",
                UsageValue::Object(usage_object(vec![(
                    "reasoning_tokens",
                    UsageValue::Number(0.0),
                )])),
            ),
            ("cost_usd", UsageValue::Number(0.1)),
        ]);
        let expected = vec![
            "prompt_tokens".to_string(),
            "completion_tokens_details.reasoning_tokens".to_string(),
            "cost_usd".to_string(),
        ];
        assert_eq!(usage_fields(Some(&usage)), expected);
        assert!(usage_fields(None).is_empty());

        let nested_null = usage_object(vec![("details", UsageValue::Null)]);
        assert_eq!(
            usage_fields(Some(&nested_null)),
            vec!["details".to_string()]
        );

        let array = usage_object(vec![(
            "items",
            UsageValue::Array(vec![UsageValue::Object(usage_object(vec![(
                "ignored",
                UsageValue::Number(1.0),
            )]))]),
        )]);
        assert_eq!(usage_fields(Some(&array)), vec!["items".to_string()]);
        assert_eq!(
            usage_fields_with_prefix(Some(&usage), "usage."),
            vec![
                "usage.prompt_tokens".to_string(),
                "usage.completion_tokens_details.reasoning_tokens".to_string(),
                "usage.cost_usd".to_string(),
            ]
        );
    }

    #[test]
    fn parse_pairs_matches_valid_and_undefined_reference_cases() {
        assert_eq!(
            parse_pairs(Some(" a/b=openai , c=d ")).unwrap(),
            vec![
                Pair {
                    candidate: "a/b".to_string(),
                    reference: "openai".to_string(),
                },
                Pair {
                    candidate: "c".to_string(),
                    reference: "d".to_string(),
                },
            ]
        );
        assert!(parse_pairs(None).unwrap().is_empty());
        assert!(parse_pairs(Some(" , ")).unwrap().is_empty());
    }

    #[test]
    fn parse_pairs_rejects_malformed_and_extra_equals() {
        for text in ["a", "a=b=c"] {
            assert_eq!(
                parse_pairs(Some(text)).unwrap_err(),
                format!("Bad pair \"{text}\", expected candidate=reference")
            );
        }
        assert!(parse_pairs(Some("a=b=")).is_err());
    }

    #[test]
    fn compare_usage_self_comparison_has_no_review_flags() {
        let items = items(0.0, Vec::new());
        let result = compare_usage(&items, &items);
        assert!(result.flags.is_empty());
        assert_eq!(result.median_delta, Some(0.0));
        assert_eq!(result.compared_items, CORPUS.len());
        assert_eq!(result.review, "human");
        assert_eq!(result.per_item.len(), CORPUS.len());
        assert_eq!(result.per_item[6].chars, 8);
        assert_eq!(result.per_item[6].preview, "🚀🧪🔬✨🎯🧩🔥💡");
        assert_eq!(result.per_item[14].chars, 200);
        assert_eq!(result.per_item[14].preview, "a".repeat(32));
    }

    #[test]
    fn compare_usage_constant_overhead_shows_delta() {
        let result = compare_usage(&items(11.0, Vec::new()), &items(0.0, Vec::new()));
        assert_eq!(result.flags, vec!["input_delta".to_string()]);
        assert_eq!(result.median_delta, Some(11.0));
        assert_eq!(result.delta_range, Some((11.0, 11.0)));
        assert!(result.per_item.iter().all(|item| item.delta == Some(11.0)));
    }

    #[test]
    fn compare_usage_sparse_overhead_shows_range() {
        let mut once = items(0.0, Vec::new());
        add_prompt_tokens(&mut once[0], 4380.0);
        let result = compare_usage(&once, &items(0.0, Vec::new()));
        assert_eq!(result.flags, vec!["input_delta".to_string()]);
        assert_eq!(result.median_delta, Some(0.0));
        assert_eq!(result.delta_range, Some((0.0, 4380.0)));
    }

    #[test]
    fn compare_usage_incomplete_items_are_not_a_pass() {
        let mut mostly_broken = items(0.0, Vec::new());
        for item in mostly_broken.iter_mut().skip(1) {
            item.usage = None;
            item.error = Some("http_500".to_string());
        }
        let result = compare_usage(&mostly_broken, &items(0.0, Vec::new()));
        assert_eq!(result.flags, vec!["incomplete".to_string()]);
        assert_eq!(result.compared_items, 1);
        assert_eq!(
            result.per_item[1].candidate_error,
            Some("http_500".to_string())
        );
        assert_eq!(result.errors.candidate, 15);
        assert_eq!(result.errors.reference, 0);
    }

    #[test]
    fn compare_usage_saves_extra_and_missing_fields_without_flag() {
        let candidate = items(
            0.0,
            usage_object(vec![("cost_usd", UsageValue::Number(0.001))]),
        );
        let reference = items(
            0.0,
            usage_object(vec![(
                "completion_tokens_details",
                UsageValue::Object(usage_object(vec![(
                    "reasoning_tokens",
                    UsageValue::Number(0.0),
                )])),
            )]),
        );
        let result = compare_usage(&candidate, &reference);
        assert!(result.flags.is_empty());
        assert_eq!(result.usage_fields.extra, vec!["cost_usd".to_string()]);
        assert_eq!(
            result.usage_fields.missing,
            vec!["completion_tokens_details.reasoning_tokens".to_string()]
        );
    }

    #[test]
    fn compare_usage_failed_requests_are_counted_not_compared() {
        let broken: Vec<ProbeItem> = CORPUS
            .iter()
            .map(|&text| ProbeItem {
                chars: chars(text),
                usage: None,
                error: Some("http_500".to_string()),
            })
            .collect();
        let result = compare_usage(&broken, &items(0.0, Vec::new()));
        assert_eq!(result.flags, vec!["no_comparable_usage".to_string()]);
        assert_eq!(result.compared_items, 0);
        assert_eq!(result.median_delta, None);
        assert_eq!(result.delta_range, None);
        assert_eq!(result.errors.candidate, CORPUS.len());
        assert_eq!(result.errors.reference, 0);
    }

    #[test]
    fn format_result_matches_literal_reference_cases() {
        let base_items = items(0.0, Vec::new());
        let self_result = compare_usage(&base_items, &base_items);
        assert_eq!(
            format_result("a", "b", &self_result),
            "ok  a vs b: prompt-token delta median 0, range 0..0 over 16 items"
        );

        let constant = compare_usage(&items(11.0, Vec::new()), &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &constant),
            "REVIEW  a vs b: prompt-token delta median +11, range +11..+11 over 16 items"
        );

        let mut once = items(0.0, Vec::new());
        add_prompt_tokens(&mut once[0], 4380.0);
        let sparse = compare_usage(&once, &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &sparse),
            "REVIEW  a vs b: prompt-token delta median 0, range 0..+4380 over 16 items"
        );

        let mut mostly_broken = items(0.0, Vec::new());
        for item in mostly_broken.iter_mut().skip(1) {
            item.usage = None;
            item.error = Some("http_500".to_string());
        }
        let incomplete = compare_usage(&mostly_broken, &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &incomplete),
            "REVIEW  a vs b: prompt-token delta median 0, range 0..0 over 1 items (errors: candidate 15, reference 0)"
        );

        let broken: Vec<ProbeItem> = CORPUS
            .iter()
            .map(|&text| ProbeItem {
                chars: chars(text),
                usage: None,
                error: Some("http_500".to_string()),
            })
            .collect();
        let failed = compare_usage(&broken, &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &failed),
            "REVIEW  a vs b: no comparable usage (errors: candidate 16, reference 0)"
        );
    }

    #[test]
    fn format_result_preserves_signed_fractional_numbers() {
        let positive = compare_usage(&items(2.5, Vec::new()), &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &positive),
            "REVIEW  a vs b: prompt-token delta median +2.5, range +2.5..+2.5 over 16 items"
        );

        let negative = compare_usage(&items(-1.5, Vec::new()), &items(0.0, Vec::new()));
        assert_eq!(
            format_result("a", "b", &negative),
            "REVIEW  a vs b: prompt-token delta median -1.5, range -1.5..-1.5 over 16 items"
        );
    }

    #[test]
    fn javascript_number_formatting_matches_literal_cases() {
        let cases = [
            (0.0, "0"),
            (-0.0, "0"),
            (2.5, "2.5"),
            (-1.5, "-1.5"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1.23e20, "123000000000000000000"),
            (1.23e21, "1.23e+21"),
            (1.2345678901234567, "1.2345678901234567"),
            (0.30000000000000004, "0.30000000000000004"),
            (1000000000000000100.0, "1000000000000000100"),
            (5e-324, "5e-324"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
        ];
        for (value, expected) in cases {
            assert_eq!(js_number_to_string(value), expected, "value: {value}");
        }
        assert_eq!(js_number_to_string(f64::NAN), "NaN");
        assert_eq!(signed(f64::INFINITY), "+Infinity");
    }
}
