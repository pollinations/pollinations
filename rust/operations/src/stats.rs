const Z: f64 = 1.96;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Score {
    pub rate: f64,
    pub lower: f64,
    pub upper: f64,
}

/// Score with a 95% Wilson interval, matching model-evals `scoreOf`.
pub fn score_of(correct: f64, total: f64) -> Score {
    if total == 0.0 {
        return Score {
            rate: 0.0,
            lower: 0.0,
            upper: 0.0,
        };
    }

    let p = correct / total;
    let scale = 1.0 + (Z * Z) / total;
    let center = (p + (Z * Z) / (2.0 * total)) / scale;
    let half_width =
        (Z * ((p * (1.0 - p)) / total + (Z * Z) / (4.0 * total * total)).sqrt()) / scale;
    Score {
        rate: p,
        lower: center - half_width,
        upper: center + half_width,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_total_returns_zero_score_and_bounds() {
        assert_eq!(
            score_of(0.0, 0.0),
            Score {
                rate: 0.0,
                lower: 0.0,
                upper: 0.0,
            }
        );
    }

    #[test]
    fn five_of_ten_has_asymmetric_wilson_bounds() {
        let score = score_of(5.0, 10.0);
        assert_eq!(score.rate, 0.5);
        assert!((score.lower - 0.2366).abs() < 0.001);
        assert!((score.upper - 0.7634).abs() < 0.001);
    }

    #[test]
    fn zero_and_full_scores_remain_uncertain() {
        assert!(score_of(0.0, 3.0).upper > 0.5);
        assert!(score_of(3.0, 3.0).lower < 0.5);
    }

    #[test]
    fn larger_samples_narrow_the_interval() {
        let small = score_of(5.0, 10.0);
        let large = score_of(50.0, 100.0);
        assert!(large.upper - large.lower < small.upper - small.lower);
    }
}
