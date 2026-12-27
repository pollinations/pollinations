pub const FREE_MODEL_RPM: f64 = 20.0;
pub const FREE_MODEL_DAILY_LIMIT: u64 = 2_000;
pub const FREE_MODEL_LIMITS: &str =
    "Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models.";

/// Null and omitted limits both use the default; the result is capped at the
/// shared free-model RPM without imposing a lower bound.
pub fn free_model_rpm(model_limit: Option<f64>) -> f64 {
    let model_limit = model_limit.unwrap_or(FREE_MODEL_RPM);
    if model_limit.is_nan() {
        // Math.min propagates NaN rather than treating it as the other operand.
        f64::NAN
    } else {
        model_limit.min(FREE_MODEL_RPM)
    }
}

pub fn free_model_access(paid_only: bool) -> String {
    let balance = if paid_only { "paid" } else { "Quest or paid" };
    format!(
        "No charge per request, except for safety checks you turn on with safe. A positive {balance} balance is required. {FREE_MODEL_LIMITS}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpm_defaults_and_caps_without_a_lower_bound() {
        assert_eq!(free_model_rpm(None), 20.0);
        assert_eq!(free_model_rpm(Some(0.0)), 0.0);
        assert_eq!(free_model_rpm(Some(10.5)), 10.5);
        assert_eq!(free_model_rpm(Some(20.0)), 20.0);
        assert_eq!(free_model_rpm(Some(25.0)), 20.0);
        assert_eq!(free_model_rpm(Some(-1.0)), -1.0);
        assert!(free_model_rpm(Some(f64::NAN)).is_nan());
    }

    #[test]
    fn access_copy_preserves_balance_and_limit_text() {
        assert_eq!(FREE_MODEL_DAILY_LIMIT, 2_000);
        assert_eq!(
            FREE_MODEL_LIMITS,
            "Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models."
        );
        assert_eq!(
            free_model_access(true),
            "No charge per request, except for safety checks you turn on with safe. A positive paid balance is required. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models."
        );
        assert_eq!(
            free_model_access(false),
            "No charge per request, except for safety checks you turn on with safe. A positive Quest or paid balance is required. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models."
        );
    }
}
