use crate::text::is_whitespace;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Question {
    pub answer: f64,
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

/// Match `/###\s*Answer\s*:\s*[*_"'`\s]*(-?\d+)/i` at one position.
fn match_answer_at(text: &str, start: usize) -> Option<(usize, usize)> {
    if !text.get(start..)?.starts_with("###") {
        return None;
    }
    let mut position = start + 3;
    position = consume_whitespace(text, position);

    let label_end = position.checked_add(6)?;
    let label = text.get(position..label_end)?;
    if !label.eq_ignore_ascii_case("Answer") {
        return None;
    }
    position = consume_whitespace(text, label_end);
    if !text[position..].starts_with(':') {
        return None;
    }
    position = consume_whitespace(text, position + 1);

    while let Some(character) = text[position..].chars().next() {
        if is_whitespace(character) || matches!(character, '*' | '_' | '"' | '\'' | '\u{60}') {
            position += character.len_utf8();
        } else {
            break;
        }
    }

    let capture_start = position;
    if text[position..].starts_with('-') {
        position += 1;
    }
    let digits_start = position;
    while let Some(character) = text[position..].chars().next() {
        if character.is_ascii_digit() {
            position += 1;
        } else {
            break;
        }
    }
    if position == digits_start {
        return None;
    }
    Some((capture_start, position))
}

fn parse_answer(value: &str) -> f64 {
    value.parse::<f64>().unwrap_or_else(|_| {
        if value.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        }
    })
}

/// Grade using the last `ANSWER` match, or `None` for missing input.
pub fn grade(text: Option<&str>, question: &Question) -> bool {
    let text = text.unwrap_or("");
    let mut search_start = 0;
    let mut last_match = None;

    while search_start < text.len() {
        let Some(relative) = text[search_start..].find("###") else {
            break;
        };
        let start = search_start + relative;
        if let Some((capture_start, capture_end)) = match_answer_at(text, start) {
            last_match = Some((capture_start, capture_end));
            search_start = capture_end;
        } else {
            let Some(character) = text[start..].chars().next() else {
                break;
            };
            search_start = start + character.len_utf8();
        }
    }

    let Some((start, end)) = last_match else {
        return false;
    };
    parse_answer(&text[start..end]) == question.answer
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question(answer: f64) -> Question {
        Question { answer }
    }

    #[test]
    fn grade_matches_reference_cases() {
        let question = question(5.0);
        assert!(grade(Some("thinking...\n### Answer: 5"), &question));
        assert!(grade(Some("### Answer: **5**"), &question));
        assert!(grade(
            Some("### Answer: 4\nOn reflection\n### Answer: 5"),
            &question
        ));
        assert!(!grade(
            Some("### Answer: 5\nno wait\n### Answer: 6"),
            &question
        ));
        assert!(!grade(Some("The answer is 5"), &question));
        assert!(!grade(Some("### Answer: 50"), &question));
        assert!(!grade(None, &question));
    }

    #[test]
    fn grade_handles_case_whitespace_and_signed_answers() {
        assert!(grade(Some("###\n aNsWeR\t:\n**5**"), &question(5.0)));
        assert!(grade(Some("### Answer: -5"), &question(-5.0)));
        assert!(!grade(Some("### Answer: +5"), &question(5.0)));
    }
}
