pub(crate) fn is_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn is_control(character: char) -> bool {
    matches!(character, '\u{0000}'..='\u{001F}' | '\u{007F}'..='\u{009F}')
}

pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(is_whitespace)
}

pub(crate) fn len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub(crate) fn clean(value: &str, max_length: usize) -> String {
    if value.is_empty() || value == "_No response_" {
        return String::new();
    }

    let mut replaced = String::with_capacity(value.len());
    for character in value.chars() {
        if matches!(character, '|' | '`' | '<' | '>') || is_control(character) {
            replaced.push(' ');
        } else {
            replaced.push(character);
        }
    }

    let mut collapsed = String::with_capacity(replaced.len());
    let mut in_whitespace = false;
    for character in replaced.chars() {
        if is_whitespace(character) {
            if !in_whitespace {
                collapsed.push(' ');
            }
            in_whitespace = true;
        } else {
            collapsed.push(character);
            in_whitespace = false;
        }
    }

    // JavaScript slices UTF-16 code units. Rust strings cannot contain a lone
    // surrogate, so a slice through one is replaced with U+FFFD.
    let utf16: Vec<u16> = trim(&collapsed).encode_utf16().take(max_length).collect();
    String::from_utf16_lossy(&utf16)
}
