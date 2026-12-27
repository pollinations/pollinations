// Use the registry's public type surface rather than importing the runtime or
// catalog implementation modules.
use super::ModelDefinition;

/// Return model3d service IDs in the order supplied by `model3d_ids`.
/// Visibility flags on the catalog entries deliberately do not filter IDs.
pub fn get_model3d_model_ids(
    entries: &[(String, ModelDefinition)],
    model3d_ids: &[String],
) -> Vec<String> {
    let mut result = Vec::new();
    for id in model3d_ids {
        if entries.iter().any(|(entry_id, _)| entry_id == id) {
            result.push(id.clone());
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Field;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    fn entry(id: &str) -> (String, ModelDefinition) {
        (id.to_string(), ModelDefinition::default())
    }

    #[test]
    fn preserves_group_order_instead_of_entry_order() {
        let entries = vec![entry("third"), entry("first"), entry("second")];
        let model3d_ids = strings(&["first", "third", "second"]);

        assert_eq!(get_model3d_model_ids(&entries, &model3d_ids), model3d_ids);
    }

    #[test]
    fn includes_hidden_and_fallback_only_entries() {
        let mut hidden = entry("hidden");
        hidden.1.hidden = Field::Value(true);
        let mut fallback = entry("fallback");
        fallback.1.fallback_only = Field::Value(true);
        let entries = vec![hidden, fallback, entry("visible")];
        let model3d_ids = strings(&["hidden", "fallback", "visible"]);

        assert_eq!(get_model3d_model_ids(&entries, &model3d_ids), model3d_ids);
    }
}
