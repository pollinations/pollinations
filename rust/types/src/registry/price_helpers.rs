// Date.parse("2027-01-01T00:00:00Z") and Date.parse("2027-01-06T08:00:00Z").
pub const JEV_116_PROMOTION_END_MS: i64 = 1_798_761_600_000;
pub const FLUX31_VIDEO_PROMO_END_MS: i64 = 1_799_222_400_000;
pub const FLUX31_IMAGE_PROMO_END_MS: i64 = JEV_116_PROMOTION_END_MS;

/// Convert dollars per million units to dollars per unit.
pub fn per_million(dollars_per_million: f64) -> f64 {
    dollars_per_million / 1_000_000.0
}

/// Jev 1.16 input-token rate at an explicit UTC timestamp in milliseconds.
pub fn jev116_input_token_cost_at(now_ms: i64) -> f64 {
    per_million(if now_ms < JEV_116_PROMOTION_END_MS {
        0.021
    } else {
        0.042
    })
}

/// FLUX 3.1 video seconds cost at an explicit UTC timestamp in milliseconds.
pub fn flux31_video_cost_at(list_price: f64, now_ms: i64) -> f64 {
    list_price
        * if now_ms < FLUX31_VIDEO_PROMO_END_MS {
            0.75
        } else {
            1.0
        }
}

/// FLUX 3.1 image tokens cost at an explicit UTC timestamp in milliseconds.
pub fn flux31_image_cost_at(list_price: f64, now_ms: i64) -> f64 {
    list_price
        * if now_ms < FLUX31_IMAGE_PROMO_END_MS {
            0.75
        } else {
            1.0
        }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn per_million_converts_without_changing_number_semantics() {
        assert_eq!(per_million(50.0), 0.00005);
        assert_eq!(per_million(2_000_000.0), 2.0);
        assert!(per_million(f64::NAN).is_nan());
        assert_eq!(per_million(f64::INFINITY), f64::INFINITY);
    }

    #[test]
    fn jev116_input_token_promotion_uses_strict_utc_boundary() {
        let end = JEV_116_PROMOTION_END_MS;
        assert_eq!(end, 1_798_761_600_000);
        assert_eq!(jev116_input_token_cost_at(end - 1), 0.021 / 1_000_000.0);
        assert_eq!(jev116_input_token_cost_at(end), 0.042 / 1_000_000.0);
        assert_eq!(jev116_input_token_cost_at(end + 1), 0.042 / 1_000_000.0);
    }

    #[test]
    fn flux31_video_promotion_uses_strict_utc_boundary() {
        let end = FLUX31_VIDEO_PROMO_END_MS;
        assert_eq!(end, 1_799_222_400_000);
        assert_eq!(flux31_video_cost_at(8.0, end - 1), 6.0);
        assert_eq!(flux31_video_cost_at(8.0, end), 8.0);
        assert_eq!(flux31_video_cost_at(8.0, end + 1), 8.0);
    }

    #[test]
    fn flux31_image_promotion_uses_strict_utc_boundary() {
        let end = FLUX31_IMAGE_PROMO_END_MS;
        assert_eq!(end, JEV_116_PROMOTION_END_MS);
        assert_eq!(flux31_image_cost_at(8.0, end - 1), 6.0);
        assert_eq!(flux31_image_cost_at(8.0, end), 8.0);
        assert_eq!(flux31_image_cost_at(8.0, end + 1), 8.0);
    }
}
