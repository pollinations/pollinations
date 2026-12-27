use serde_json::Value;

fn output_events(output: &Value) -> Vec<&Value> {
    output
        .get("streamEvents")
        .and_then(Value::as_array)
        .map(|events| events.iter().collect())
        .unwrap_or_else(|| vec![output])
}

/// Returns a non-nullish property at `path`, retaining invalid non-null values
/// so callers can reject them without trying a lower-priority fallback.
fn nullish_at<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
        if current.is_null() {
            return None;
        }
    }
    Some(current)
}

fn finite_nonnegative(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0)
}

/// Return the latest valid cumulative PAYG receipt in reverse stream order.
pub fn reported_inference_port_cost(output: &Value) -> Option<f64> {
    output_events(output).into_iter().rev().find_map(|event| {
        let cost = nullish_at(event, &["usage", "payg_credits_charged"])
            .or_else(|| nullish_at(event, &["payg_usage", "payg_credits_charged"]))
            .or_else(|| nullish_at(event, &["payg_credits_charged"]))?;
        finite_nonnegative(cost)
    })
}

fn receipt_usage(event: &Value) -> Option<&Value> {
    nullish_at(event, &["usage"]).or_else(|| nullish_at(event, &["response", "usage"]))
}

/// Return the latest valid Sonar receipt total in reverse stream order.
pub fn vercel_sonar_cost(output: &Value) -> Option<f64> {
    output_events(output).into_iter().rev().find_map(|event| {
        let usage = receipt_usage(event)?;
        let cost = usage.get("cost")?;
        let total = cost
            .as_object()
            .and_then(|object| object.get("total_cost"))
            .unwrap_or(cost);
        finite_nonnegative(total)
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn inference_port_cost_reverses_receipts_and_uses_nullish_fallbacks() {
        let output = json!({
            "streamEvents": [
                {"usage": {"payg_credits_charged": 1.25}},
                {
                    "usage": {"payg_credits_charged": null},
                    "payg_usage": {"payg_credits_charged": 2.5},
                    "payg_credits_charged": 9.0
                }
            ]
        });
        assert_eq!(reported_inference_port_cost(&output), Some(2.5));

        let top_level = json!({"payg_credits_charged": 3.75});
        assert_eq!(reported_inference_port_cost(&top_level), Some(3.75));
        assert_eq!(
            reported_inference_port_cost(&json!({"streamEvents": []})),
            None
        );
    }

    #[test]
    fn inference_port_cost_rejects_invalid_values_without_cross_fallback() {
        let output = json!({
            "streamEvents": [
                {"usage": {"payg_credits_charged": 1.0}},
                {
                    "usage": {"payg_credits_charged": "invalid"},
                    "payg_usage": {"payg_credits_charged": 2.0},
                    "payg_credits_charged": 3.0
                }
            ]
        });
        assert_eq!(reported_inference_port_cost(&output), Some(1.0));

        let negative = json!({
            "streamEvents": [
                {"payg_credits_charged": 4.0},
                {
                    "usage": {"payg_credits_charged": -1.0},
                    "payg_usage": {"payg_credits_charged": 2.0}
                }
            ]
        });
        assert_eq!(reported_inference_port_cost(&negative), Some(4.0));
        assert_eq!(
            reported_inference_port_cost(&json!({"payg_credits_charged": -1.0})),
            None
        );
    }

    #[test]
    fn sonar_cost_reverses_receipts_and_reads_response_usage() {
        let output = json!({
            "streamEvents": [
                {"usage": {"cost": 1.0}},
                {"response": {"usage": {"cost": {"total_cost": 2.5}}}}
            ]
        });
        assert_eq!(vercel_sonar_cost(&output), Some(2.5));
        assert_eq!(
            vercel_sonar_cost(&json!({"usage": {"cost": 4.5}})),
            Some(4.5)
        );
    }

    #[test]
    fn sonar_cost_handles_object_totals_and_invalid_receipts() {
        assert_eq!(
            vercel_sonar_cost(&json!({"usage": {"cost": {"total_cost": 3.25}}})),
            Some(3.25)
        );
        assert_eq!(
            vercel_sonar_cost(&json!({"usage": {"cost": {"total_cost": -1.0}}})),
            None
        );
        assert_eq!(
            vercel_sonar_cost(&json!({"usage": {"cost": {"other": 2.0}}})),
            None
        );

        let output = json!({
            "streamEvents": [
                {"usage": {"cost": 1.0}},
                {"usage": {"cost": {"total_cost": "invalid"}}}
            ]
        });
        assert_eq!(vercel_sonar_cost(&output), Some(1.0));
    }
}
