use crate::pairs::{compare_scored, LeaderboardModel};

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn pad_end(value: &str, width: usize) -> String {
    let mut padded = value.to_string();
    padded.push_str(&" ".repeat(width.saturating_sub(utf16_len(value))));
    padded
}

fn pad_start(value: &str, width: usize) -> String {
    format!(
        "{}{}",
        " ".repeat(width.saturating_sub(utf16_len(value))),
        value
    )
}

fn number_to_string(value: f64) -> String {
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
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{value:.0}");
    }
    value.to_string()
}

fn js_to_fixed(value: f64, fractional_digits: usize) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == f64::INFINITY {
        return "Infinity".to_string();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if value.abs() >= 1e21 {
        return number_to_string(value);
    }

    let sign = if value < 0.0 { "-" } else { "" };
    let scale = 10_f64.powi(fractional_digits as i32);
    let scaled = value.abs() * scale;
    let floor = scaled.floor();
    let rounded = if scaled - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    };
    if rounded > u128::MAX as f64 {
        return number_to_string(value);
    }
    let rounded = rounded as u128;
    if fractional_digits == 0 {
        return format!("{sign}{rounded}");
    }

    let mut digits = rounded.to_string();
    if digits.len() <= fractional_digits {
        digits = format!(
            "{}{}",
            "0".repeat(fractional_digits + 1 - digits.len()),
            digits
        );
    }
    let split = digits.len() - fractional_digits;
    format!("{sign}{}.{}", &digits[..split], &digits[split..])
}

fn percent(value: f64) -> String {
    format!("{}%", js_to_fixed(value * 100.0, 0))
}

/// Format an evaluation result table without performing I/O.
pub fn format_table(title: &str, models: &[LeaderboardModel]) -> String {
    let mut rows: Vec<&LeaderboardModel> = models
        .iter()
        .filter(|model| model.status == "scored")
        .collect();
    rows.sort_by(|a, b| compare_scored(a, b));

    let unscored = models
        .iter()
        .filter(|model| model.status == "unscored")
        .count();
    let skipped = models.len() - rows.len() - unscored;
    let width = rows
        .iter()
        .map(|row| utf16_len(&row.identity.name))
        .max()
        .unwrap_or(0)
        .max(5);
    let mut lines = vec![
        format!(
            "{title}: {} scored, {unscored} unscored, {skipped} skipped",
            rows.len()
        ),
        format!(
            "{}  score (95% CI)        failed  cost (USD)",
            pad_end("model", width)
        ),
    ];

    for row in rows {
        let score = format!(
            "{} ({}–{})",
            percent(row.score.rate),
            percent(row.score.lower),
            percent(row.score.upper)
        );
        lines.push(format!(
            "{}  {}  {}  {}",
            pad_end(&row.identity.name, width),
            pad_end(&score, 21),
            pad_start(&number_to_string(row.score.failed), 6),
            js_to_fixed(row.cost, 4)
        ));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pairs::{Model, ScoreModel};

    fn row(
        name: &str,
        rate: f64,
        lower: f64,
        upper: f64,
        cost: f64,
        failed: f64,
        status: &str,
    ) -> LeaderboardModel {
        LeaderboardModel {
            identity: Model {
                name: name.to_string(),
                aliases: Vec::new(),
            },
            score: ScoreModel {
                rate,
                lower,
                upper,
                questions: 0.0,
                correct: 0.0,
                failed,
            },
            cost,
            status: status.to_string(),
            community: false,
        }
    }

    #[test]
    fn format_table_matches_reference_and_empty_cases() {
        let models = vec![
            row("vendor/right", 0.9, 0.8, 1.0, 0.2, 0.0, "scored"),
            row("vendor/limited", 0.0, 0.0, 0.0, 0.0, 0.0, "unscored"),
        ];
        let expected = concat!(
            "Alice in Wonderland: 1 scored, 1 unscored, 0 skipped\n",
            "model         score (95% CI)        failed  cost (USD)\n",
            "vendor/right  90% (80%–100%)              0  0.2000"
        );
        assert_eq!(format_table("Alice in Wonderland", &models), expected);
        assert_eq!(
            format_table("Empty", &[]),
            concat!(
                "Empty: 0 scored, 0 unscored, 0 skipped\n",
                "model  score (95% CI)        failed  cost (USD)"
            )
        );
    }

    #[test]
    fn format_table_sorts_and_formats_rows() {
        let models = vec![
            row("vendor/slow", 0.5, 0.4, 0.6, 0.2, 2.0, "scored"),
            row("vendor/fast", 0.9, 0.8, 1.0, 0.1, 0.0, "scored"),
            row("vendor/tie", 0.9, 0.85, 0.95, 0.05, 1.0, "scored"),
            row("vendor/limited", 0.0, 0.0, 0.0, 0.0, 0.0, "unscored"),
            row("vendor/skipped", 0.0, 0.0, 0.0, 0.0, 0.0, "skipped"),
        ];
        let expected = concat!(
            "Eval: 3 scored, 1 unscored, 1 skipped\n",
            "model        score (95% CI)        failed  cost (USD)\n",
            "vendor/tie   90% (85%–95%)               1  0.0500\n",
            "vendor/fast  90% (80%–100%)              0  0.1000\n",
            "vendor/slow  50% (40%–60%)               2  0.2000"
        );
        assert_eq!(format_table("Eval", &models), expected);
    }
}
