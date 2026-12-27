//! JavaScript string semantics: lengths and slices count UTF-16 code units,
//! like `.length` and `.slice()` in the TypeScript handlers.

/// `.length` in UTF-16 code units.
pub fn len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// `.slice(0, max_units)`, replacing a lone surrogate with U+FFFD the way
/// JavaScript strings cannot represent one but Rust strings cannot hold one.
pub fn slice(value: &str, max_units: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lengths_and_slices_count_utf16_units() {
        assert_eq!(len("hello"), 5);
        assert_eq!(len("💬"), 2); // a surrogate pair
        assert_eq!(slice("hello world", 5), "hello");
        // Cutting through a pair keeps the complete pair and replaces the
        // lone leading surrogate.
        assert_eq!(slice("💬💬", 3), "💬\u{FFFD}");
    }
}
