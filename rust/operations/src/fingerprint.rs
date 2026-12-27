use crate::text::{is_whitespace, trim};
use std::collections::BTreeMap;

// The two expressions in fingerprint.js's REASONING_BLOCKS. Angle-bracket
// tags are case-insensitive; the ◁think▷ block is case-sensitive.
const REASONING_BLOCKS: [(&str, &str); 4] = [
    ("<think>", "</think>"),
    ("<thinking>", "</thinking>"),
    ("<reasoning>", "</reasoning>"),
    ("<reflection>", "</reflection>"),
];
const SPECIAL_REASONING_BLOCK: (&str, &str) = ("◁think▷", "◁/think▷");
const OPEN_REASONING: [&str; 5] = [
    "<think>",
    "<thinking>",
    "<reasoning>",
    "<reflection>",
    "◁think▷",
];

fn match_pattern(text: &str, start: usize, pattern: &str, ignore_case: bool) -> Option<usize> {
    let end = start.checked_add(pattern.len())?;
    let candidate = text.get(start..end)?;
    let matches = if ignore_case {
        candidate.eq_ignore_ascii_case(pattern)
    } else {
        candidate == pattern
    };
    matches.then_some(end)
}

fn find_pattern(
    text: &str,
    pattern: &str,
    from: usize,
    ignore_case: bool,
) -> Option<(usize, usize)> {
    for (offset, _) in text.get(from..)?.char_indices() {
        let start = from + offset;
        if let Some(end) = match_pattern(text, start, pattern, ignore_case) {
            return Some((start, end));
        }
    }
    None
}

/// Find the leftmost closed angle-bracket reasoning block, as the global
/// backreference expression does. If an opening tag has no close, keep
/// looking so a later complete block can still be removed.
fn find_angle_block(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut search = from;
    while search < text.len() {
        let start = search + text[search..].find('<')?;
        for (opening, closing) in REASONING_BLOCKS {
            if let Some(open_end) = match_pattern(text, start, opening, true) {
                if let Some((_, close_end)) = find_pattern(text, closing, open_end, true) {
                    return Some((start, close_end));
                }
            }
        }
        search = start + 1;
    }
    None
}

fn find_block(
    text: &str,
    from: usize,
    opening: &str,
    closing: &str,
    ignore_case: bool,
) -> Option<(usize, usize)> {
    let mut search = from;
    while let Some((start, open_end)) = find_pattern(text, opening, search, ignore_case) {
        if let Some((_, close_end)) = find_pattern(text, closing, open_end, ignore_case) {
            return Some((start, close_end));
        }
        let character = text[start..].chars().next()?;
        search = start + character.len_utf8();
    }
    None
}

fn find_special_block(text: &str, from: usize) -> Option<(usize, usize)> {
    find_block(
        text,
        from,
        SPECIAL_REASONING_BLOCK.0,
        SPECIAL_REASONING_BLOCK.1,
        false,
    )
}

fn strip_blocks(text: &str, finder: fn(&str, usize) -> Option<(usize, usize)>) -> String {
    let mut result = String::new();
    let mut search_start = 0;
    let mut copied_until = 0;
    while let Some((start, end)) = finder(text, search_start) {
        result.push_str(&text[copied_until..start]);
        copied_until = end;
        // Global replace continues after the match in the original string.
        search_start = end;
    }
    result.push_str(&text[copied_until..]);
    result
}

fn strip_reasoning_blocks(text: &str) -> String {
    let without_angle_blocks = strip_blocks(text, find_angle_block);
    strip_blocks(&without_angle_blocks, find_special_block)
}

fn has_open_reasoning(text: &str) -> bool {
    OPEN_REASONING
        .iter()
        .any(|pattern| find_pattern(text, pattern, 0, true).is_some())
}

fn consume_whitespace(text: &str, mut position: usize) -> usize {
    while let Some(character) = text[position..].chars().next() {
        if !is_whitespace(character) {
            break;
        }
        position += character.len_utf8();
    }
    position
}

/// Remove the anchored `answer:` / `final answer:` prefix, if present.
fn strip_answer_prefix(text: &str) -> &str {
    let leading = consume_whitespace(text, 0);
    let mut position = leading;
    if let Some(after_final) = match_pattern(text, position, "final", true) {
        let after_whitespace = consume_whitespace(text, after_final);
        if after_whitespace > after_final {
            position = after_whitespace;
        }
    }

    let Some(after_answer) = match_pattern(text, position, "answer", true) else {
        return text;
    };
    let after_whitespace = consume_whitespace(text, after_answer);
    if text[after_whitespace..].starts_with(':') {
        &text[after_whitespace + 1..]
    } else {
        text
    }
}

fn is_answer_formatting(character: char) -> bool {
    matches!(
        character,
        '*' | '_' | '\u{60}' | '"' | '\'' | '\u{201C}' | '\u{201D}' | '\u{2018}' | '\u{2019}'
    )
}

fn normalize_answer(mut answer: String) -> String {
    answer = strip_answer_prefix(&answer).to_string();
    answer = answer
        .chars()
        .filter(|character| !is_answer_formatting(*character))
        .collect();
    answer = trim(&answer).to_string();
    let without_trailing_punctuation = answer
        .trim_end_matches(|character| matches!(character, '.' | '!'))
        .len();
    answer.truncate(without_trailing_punctuation);
    trim(&answer).to_lowercase()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    Word,
    Number,
    Letter,
}

impl Probe {
    fn matches(self, answer: &str) -> bool {
        match self {
            Probe::Word => {
                !answer.is_empty() && answer.bytes().all(|byte| byte.is_ascii_lowercase())
            }
            Probe::Number => {
                if answer == "100" {
                    return true;
                }
                let bytes = answer.as_bytes();
                match bytes.len() {
                    1 => matches!(bytes[0], b'1'..=b'9'),
                    2 => matches!(bytes[0], b'1'..=b'9') && bytes[1].is_ascii_digit(),
                    _ => false,
                }
            }
            Probe::Letter => answer.len() == 1 && answer.as_bytes()[0].is_ascii_lowercase(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadAnswerError {
    Empty,
    Truncated,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadAnswer {
    Answer(String),
    Error(ReadAnswerError),
}

/// Read a probe answer from reply text, or return why it is unusable.
pub fn read_answer(text: Option<&str>, finish_reason: Option<&str>, probe: Probe) -> ReadAnswer {
    if finish_reason == Some("length") {
        return ReadAnswer::Error(ReadAnswerError::Truncated);
    }

    let answer = strip_reasoning_blocks(text.unwrap_or(""));
    if has_open_reasoning(&answer) {
        return ReadAnswer::Error(ReadAnswerError::Truncated);
    }

    let answer = normalize_answer(answer);
    if answer.is_empty() {
        return ReadAnswer::Error(ReadAnswerError::Empty);
    }
    if probe.matches(&answer) {
        ReadAnswer::Answer(answer)
    } else {
        ReadAnswer::Error(ReadAnswerError::Invalid)
    }
}

pub type CountMap = BTreeMap<String, u64>;

fn sum_counts(counts: &CountMap) -> u64 {
    counts.values().sum()
}

/// Overlap of two answer mixes: 1 means identical shares, 0 means none shared.
pub fn overlap(a: &CountMap, b: &CountMap) -> f64 {
    let total_a = sum_counts(a) as f64;
    let total_b = sum_counts(b) as f64;
    if total_a == 0.0 || total_b == 0.0 {
        return 0.0;
    }

    a.iter()
        .map(|(answer, count)| {
            let a_share = *count as f64 / total_a;
            let b_share = b.get(answer).copied().unwrap_or(0) as f64 / total_b;
            a_share.min(b_share)
        })
        .sum()
}

pub const PROBE_IDS: [&str; 8] = [
    "animal",
    "colour",
    "number",
    "letter",
    "fruit",
    "robot-name",
    "city",
    "emotion",
];

const CELL_MIN_VALID: f64 = 0.5;
const CELL_MATCH_OVERLAP: f64 = 0.5;
const MIN_USABLE_CELLS: usize = 6;
const MATCH_SHARE: f64 = 0.75;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Cell {
    pub answers: CountMap,
    pub errors: CountMap,
}

pub type CellMap = BTreeMap<String, Cell>;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Reference {
    pub cells: CellMap,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CellComparison {
    Unusable,
    Usable { matched: bool, overlap: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Comparison {
    pub verdict: String,
    pub usable_cells: usize,
    pub matched_cells: usize,
    pub divergence: Option<f64>,
    pub cells: BTreeMap<String, CellComparison>,
}

fn usable(cell: &Cell) -> bool {
    let valid = sum_counts(&cell.answers) as f64;
    let total = valid + sum_counts(&cell.errors) as f64;
    total > 0.0 && valid / total >= CELL_MIN_VALID
}

fn rounded_number(value: f64) -> f64 {
    if !value.is_finite() || value.abs() >= 1e21 {
        return value;
    }

    let negative = value < 0.0;
    let bits = value.abs().to_bits();
    let raw_exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1_u64 << 52) - 1);
    let (mantissa, exponent) = if raw_exponent == 0 {
        (fraction as u128, -1074)
    } else {
        (((1_u64 << 52) | fraction) as u128, raw_exponent - 1075)
    };

    // JavaScript toFixed rounds the exact binary f64 value and chooses the
    // larger integer on a tie. Scaling in f64 first can cross a tie incorrectly.
    // value * 1000 = mantissa * 125 * 2^(exponent + 3).
    let numerator = mantissa * 125;
    let binary_exponent = exponent + 3;
    let rounded = if binary_exponent >= 0 {
        numerator << binary_exponent as u32
    } else {
        let shift = (-binary_exponent) as u32;
        if shift >= 128 {
            0
        } else {
            let quotient = numerator >> shift;
            let remainder = numerator & ((1_u128 << shift) - 1);
            let halfway = 1_u128 << (shift - 1);
            quotient + u128::from(remainder >= halfway)
        }
    };

    let mut digits = format!("{:0>4}", rounded.to_string());
    let split = digits.len() - 3;
    digits.insert(split, '.');
    if negative {
        digits.insert(0, '-');
    }
    digits.parse().expect("finite fingerprint number")
}

/// Compare candidate cells with a reference using only pure cell data.
pub fn compare_cells(reference: &Reference, candidate_cells: &CellMap) -> Comparison {
    let mut cells = BTreeMap::new();
    let mut usable_cells = 0;
    let mut matched_cells = 0;
    let mut divergence = 0.0;

    for probe in PROBE_IDS {
        let comparison = match (reference.cells.get(probe), candidate_cells.get(probe)) {
            (Some(ref_cell), Some(cand_cell)) if usable(ref_cell) && usable(cand_cell) => {
                let shared = overlap(&ref_cell.answers, &cand_cell.answers);
                let matched = shared >= CELL_MATCH_OVERLAP;
                usable_cells += 1;
                if matched {
                    matched_cells += 1;
                }
                divergence += 1.0 - shared;
                CellComparison::Usable {
                    matched,
                    overlap: rounded_number(shared),
                }
            }
            _ => CellComparison::Unusable,
        };
        cells.insert(probe.to_string(), comparison);
    }

    let verdict = if usable_cells < MIN_USABLE_CELLS {
        "inconclusive"
    } else if matched_cells as f64 / usable_cells as f64 >= MATCH_SHARE {
        "match"
    } else {
        "mismatch"
    };
    let divergence = if usable_cells > 0 {
        Some(rounded_number(divergence / usable_cells as f64))
    } else {
        None
    };

    Comparison {
        verdict: verdict.to_string(),
        usable_cells,
        matched_cells,
        divergence,
        cells,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(entries: &[(&str, u64)]) -> CountMap {
        entries
            .iter()
            .map(|(answer, count)| ((*answer).to_string(), *count))
            .collect()
    }

    #[test]
    fn overlap_matches_reference_mix_cases() {
        assert_eq!(
            overlap(
                &counts(&[("a", 4), ("b", 4)]),
                &counts(&[("a", 2), ("b", 2)])
            ),
            1.0
        );
        assert_eq!(overlap(&counts(&[("a", 8)]), &counts(&[("b", 8)])), 0.0);
        assert_eq!(
            overlap(
                &counts(&[("a", 6), ("b", 2)]),
                &counts(&[("a", 2), ("b", 6)])
            ),
            0.5
        );
        assert_eq!(overlap(&counts(&[]), &counts(&[("a", 1)])), 0.0);
    }

    #[test]
    fn overlap_handles_empty_and_zero_totals() {
        assert_eq!(overlap(&CountMap::new(), &CountMap::new()), 0.0);
        assert_eq!(overlap(&counts(&[("a", 0)]), &counts(&[("a", 1)])), 0.0);
        assert_eq!(overlap(&counts(&[("a", 1)]), &CountMap::new()), 0.0);
    }

    fn cell(answers: &[(&str, u64)], errors: &[(&str, u64)]) -> Cell {
        Cell {
            answers: counts(answers),
            errors: counts(errors),
        }
    }

    fn cells_of(make: impl Fn(&str) -> Cell) -> CellMap {
        PROBE_IDS
            .into_iter()
            .map(|id| (id.to_string(), make(id)))
            .collect()
    }

    #[test]
    fn compare_cells_matches_reference_usability_and_verdict_cases() {
        let reference = Reference {
            cells: cells_of(|_| cell(&[("cat", 8)], &[])),
        };
        let half_broken = cells_of(|id| {
            if ["animal", "colour", "number"].contains(&id) {
                cell(&[("cat", 3)], &[("invalid", 5)])
            } else {
                cell(&[("cat", 8)], &[])
            }
        });
        let result = compare_cells(&reference, &half_broken);
        assert_eq!(result.usable_cells, 5);
        assert_eq!(result.verdict, "inconclusive");
        assert_eq!(result.cells.get("animal"), Some(&CellComparison::Unusable));

        let all_good = cells_of(|_| cell(&[("cat", 5)], &[("truncated", 3)]));
        let result = compare_cells(&reference, &all_good);
        assert_eq!(result.usable_cells, PROBE_IDS.len());
        assert_eq!(result.verdict, "match");
        assert_eq!(result.divergence, Some(0.0));
    }

    #[test]
    fn compare_cells_handles_mismatch_rounding_and_missing_cells() {
        let reference = Reference {
            cells: cells_of(|_| cell(&[("a", 1), ("b", 2)], &[])),
        };
        let candidate = cells_of(|_| cell(&[("a", 1), ("c", 2)], &[]));
        let result = compare_cells(&reference, &candidate);
        assert_eq!(result.usable_cells, PROBE_IDS.len());
        assert_eq!(result.matched_cells, 0);
        assert_eq!(result.verdict, "mismatch");
        assert_eq!(result.divergence, Some(0.667));
        assert_eq!(
            result.cells.get("animal"),
            Some(&CellComparison::Usable {
                matched: false,
                overlap: 0.333,
            })
        );

        let missing = compare_cells(&reference, &CellMap::new());
        assert_eq!(missing.usable_cells, 0);
        assert_eq!(missing.divergence, None);
        assert_eq!(missing.verdict, "inconclusive");
        assert!(missing
            .cells
            .values()
            .all(|cell| matches!(cell, CellComparison::Unusable)));
    }

    #[test]
    fn rounded_number_matches_javascript_to_fixed() {
        for (value, expected) in [
            (0.0625, 0.063),
            (0.1875, 0.188),
            (0.4375, 0.438),
            (0.5625, 0.563),
            (0.6875, 0.688),
            (0.8125, 0.813),
            (0.9375, 0.938),
            (0.0045, 0.004),
            (0.3005, 0.300),
            (0.6665, 0.666),
            (0.6675, 0.667),
        ] {
            assert_eq!(rounded_number(value), expected, "value: {value}");
        }
    }

    fn answer(value: &str) -> ReadAnswer {
        ReadAnswer::Answer(value.to_string())
    }

    fn error(error: ReadAnswerError) -> ReadAnswer {
        ReadAnswer::Error(error)
    }

    #[test]
    fn read_answer_accepts_plain_and_lightly_formatted_valid_answers() {
        for text in ["cat", "Cat.", "**cat**", "Answer: cat", " \"cat\" "] {
            assert_eq!(
                read_answer(Some(text), Some("stop"), Probe::Word),
                answer("cat")
            );
        }
        assert_eq!(
            read_answer(Some("42"), Some("stop"), Probe::Number),
            answer("42")
        );
        assert_eq!(read_answer(Some("Q"), None, Probe::Letter), answer("q"));
    }

    #[test]
    fn read_answer_strips_closed_reasoning_wrappers() {
        for text in [
            "<think>The user wants an animal. Cats are common.</think>cat",
            "<thinking>\nhmm\n</thinking>\n\nCat",
            "<reasoning>a</reasoning><THINK>b</THINK> cat",
            "◁think▷pick one◁/think▷cat",
        ] {
            assert_eq!(
                read_answer(Some(text), Some("stop"), Probe::Word),
                answer("cat")
            );
        }
    }

    #[test]
    fn read_answer_rejects_empty_truncated_and_malformed_answers() {
        assert_eq!(
            read_answer(Some(""), Some("stop"), Probe::Word),
            error(ReadAnswerError::Empty)
        );
        assert_eq!(
            read_answer(None, Some("stop"), Probe::Word),
            error(ReadAnswerError::Empty)
        );
        assert_eq!(
            read_answer(
                Some("<think>only thoughts</think>"),
                Some("stop"),
                Probe::Word
            ),
            error(ReadAnswerError::Empty)
        );
        assert_eq!(
            read_answer(Some("cat"), Some("length"), Probe::Word),
            error(ReadAnswerError::Truncated)
        );
        assert_eq!(
            read_answer(Some("<think>still going"), Some("stop"), Probe::Word),
            error(ReadAnswerError::Truncated)
        );
        for text in ["I would pick a cat", "cat, dog", "🐱", "cat\ndog"] {
            assert_eq!(
                read_answer(Some(text), Some("stop"), Probe::Word),
                error(ReadAnswerError::Invalid)
            );
        }
        for text in ["0", "101", "seven", "7.5"] {
            assert_eq!(
                read_answer(Some(text), Some("stop"), Probe::Number),
                error(ReadAnswerError::Invalid)
            );
        }
        assert_eq!(
            read_answer(Some("ab"), Some("stop"), Probe::Letter),
            error(ReadAnswerError::Invalid)
        );
    }
}
