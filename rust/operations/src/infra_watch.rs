const MS_PER_MINUTE: f64 = 60_000.0;

// ECMAScript Math.round chooses the larger integer at a half tie.
fn js_round(value: f64) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let floor = value.floor();
    if value - floor < 0.5 {
        floor
    } else {
        floor + 1.0
    }
}

/// Format an integer millisecond duration like infra-watch's `duration`.
pub fn duration(ms: i64) -> String {
    let minutes = js_round(ms as f64 / MS_PER_MINUTE);
    if minutes < 1.0 {
        return "under 1 min".to_string();
    }
    if minutes < 60.0 {
        return format!("{} min", minutes as i64);
    }

    let minutes = minutes as i128;
    let hours = minutes / 60;
    let remainder = minutes % 60;
    format!("{hours} h {remainder:02} min")
}

const PENDING_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PendingRecord {
    pub pending: bool,
    pub pending_at: Option<i64>,
}

/// Return whether a pending AI line is still within its grace period.
pub fn waiting(record: &PendingRecord, now: i64) -> bool {
    if !record.pending {
        return false;
    }
    let Some(pending_at) = record.pending_at else {
        return false;
    };
    (now as i128 - pending_at as i128) < PENDING_MS as i128
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;

    #[test]
    fn duration_matches_reference_cases() {
        assert_eq!(duration(20 * 1000), "under 1 min");
        assert_eq!(duration(47 * MIN), "47 min");
        assert_eq!(duration(121 * MIN), "2 h 01 min");
    }

    #[test]
    fn duration_rounds_half_minutes_toward_positive_infinity() {
        assert_eq!(duration(0), "under 1 min");
        assert_eq!(duration(29_999), "under 1 min");
        assert_eq!(duration(30_000), "1 min");
        assert_eq!(duration(89_999), "1 min");
        assert_eq!(duration(90_000), "2 min");
        assert_eq!(duration(-30_000), "under 1 min");
        assert_eq!(duration(-90_000), "under 1 min");
    }

    #[test]
    fn duration_formats_hour_boundaries_and_padding() {
        assert_eq!(duration(59 * MIN), "59 min");
        assert_eq!(duration(59 * MIN + 29_999), "59 min");
        assert_eq!(duration(59 * MIN + 30_000), "1 h 00 min");
        assert_eq!(duration(60 * MIN), "1 h 00 min");
        assert_eq!(duration(119 * MIN), "1 h 59 min");
        assert_eq!(duration(120 * MIN), "2 h 00 min");
        assert_eq!(duration(60 * MIN + 9 * MIN), "1 h 09 min");
        assert_eq!(duration(60 * MIN + 10 * MIN), "1 h 10 min");
    }

    #[test]
    fn waiting_matches_reference_cases() {
        let pending = PendingRecord {
            pending: true,
            pending_at: Some(0),
        };
        assert!(waiting(&pending, 2 * MIN));
        assert!(!waiting(&pending, 11 * MIN));
        assert!(!waiting(
            &PendingRecord {
                pending: true,
                pending_at: None,
            },
            0
        ));
        assert!(!waiting(
            &PendingRecord {
                pending: false,
                pending_at: Some(0),
            },
            1
        ));
    }

    #[test]
    fn waiting_enforces_strict_boundary_and_present_zero_timestamp() {
        let record = PendingRecord {
            pending: true,
            pending_at: Some(100),
        };
        assert!(waiting(&record, 100 + PENDING_MS - 1));
        assert!(!waiting(&record, 100 + PENDING_MS));
        assert!(waiting(&record, 99));
        assert!(waiting(
            &PendingRecord {
                pending: true,
                pending_at: Some(0),
            },
            0
        ));
        assert!(!waiting(&PendingRecord::default(), 0));
    }
}
