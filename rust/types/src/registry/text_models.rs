// Use the registry's public type surface rather than importing the runtime or
// catalog implementation modules.
use super::ModelDefinition;

/// Return text service IDs in the order supplied by `text_ids`.
/// Visibility flags on the catalog entries deliberately do not filter IDs.
pub fn get_text_models(entries: &[(String, ModelDefinition)], text_ids: &[String]) -> Vec<String> {
    text_ids
        .iter()
        .filter(|id| entries.iter().any(|(entry_id, _)| entry_id == *id))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::ModelCategory;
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
        let text_ids = strings(&["first", "third", "second"]);

        assert_eq!(get_text_models(&entries, &text_ids), text_ids);
    }

    #[test]
    fn includes_hidden_fallback_and_trailing_guardrail_entries() {
        let mut hidden = entry("hidden-text");
        hidden.1.hidden = Field::Value(true);
        let mut fallback = entry("fallback-text");
        fallback.1.fallback_only = Field::Value(true);
        let mut guardrail = entry("guardrail");
        guardrail.1.category = ModelCategory::Safety;
        let entries = vec![hidden, fallback, entry("visible-text"), guardrail];
        let text_ids = strings(&["hidden-text", "fallback-text", "visible-text", "guardrail"]);

        assert_eq!(get_text_models(&entries, &text_ids), text_ids);
    }
}
