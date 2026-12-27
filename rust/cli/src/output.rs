use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    Human,
    Json,
}

pub fn print_json<T: Serialize + ?Sized>(value: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| format!("Could not encode JSON output: {error}"))?;
    println!("{text}");
    Ok(())
}

/// Human status output is intentionally simple key/value pairs. JSON callers
/// use `print_json` instead so their schema remains stable.
pub fn print_object(value: &Value) {
    let Some(object) = value.as_object() else {
        return;
    };
    for (key, value) in object {
        if value.is_null() {
            continue;
        }
        let rendered = match value {
            Value::String(value) => value.clone(),
            Value::Bool(value) => value.to_string(),
            Value::Number(value) => value.to_string(),
            other => other.to_string(),
        };
        println!("{key}: {rendered}");
    }
}

pub fn print_table(headers: &[&str], rows: &[Vec<String>]) {
    let mut widths: Vec<usize> = headers.iter().map(|header| header.len()).collect();
    for row in rows {
        for (index, cell) in row.iter().enumerate() {
            widths[index] = widths[index].max(cell.len());
        }
    }

    let header = headers
        .iter()
        .enumerate()
        .map(|(index, header)| pad(header, widths[index], index + 1 == headers.len()))
        .collect::<Vec<_>>()
        .join("  ");
    println!("{header}");
    for row in rows {
        let line = row
            .iter()
            .enumerate()
            .map(|(index, cell)| pad(cell, widths[index], index + 1 == headers.len()))
            .collect::<Vec<_>>()
            .join("  ");
        println!("{line}");
    }
}

fn pad(value: &str, width: usize, last: bool) -> String {
    if last {
        value.to_string()
    } else {
        format!("{value:<width$}")
    }
}

pub fn format_dollars(amount: f64) -> String {
    if !amount.is_finite() || amount.abs() < 1e-10 {
        return "$0.00".to_string();
    }
    let absolute = amount.abs();
    let decimals = if absolute >= 0.01 {
        2
    } else {
        (1.0 - absolute.log10().floor()).clamp(0.0, 10.0) as usize
    };
    let digits = format!("{:.*}", decimals, absolute);
    let text = if decimals > 2 {
        digits.trim_end_matches('0').trim_end_matches('.')
    } else {
        digits.as_str()
    };
    let sign = if amount < 0.0 { "-" } else { "" };
    format!("{sign}${text}")
}

pub fn mask_key(key: &str) -> String {
    let characters: Vec<char> = key.chars().collect();
    let prefix: String = characters.iter().take(5).collect();
    let suffix: String = characters
        .iter()
        .skip(characters.len().saturating_sub(6))
        .collect();
    format!("{prefix}...{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dollars_keep_small_balances_visible() {
        assert_eq!(format_dollars(2.5), "$2.50");
        assert_eq!(format_dollars(0.004), "$0.004");
        assert_eq!(format_dollars(-0.3), "-$0.30");
        assert_eq!(format_dollars(0.0), "$0.00");
    }

    #[test]
    fn keys_are_masked() {
        assert_eq!(mask_key("sk_123456789abc"), "sk_12...789abc");
    }
}
