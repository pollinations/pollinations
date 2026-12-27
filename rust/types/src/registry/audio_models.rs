// Use the registry's public type surface rather than importing the runtime or
// catalog implementation modules.
use super::ModelDefinition;

/// Return audio service IDs in the order supplied by `audio_ids`.
/// Visibility flags on the catalog entries deliberately do not filter IDs.
pub fn get_audio_models(
    entries: &[(String, ModelDefinition)],
    audio_ids: &[String],
) -> Vec<String> {
    audio_ids
        .iter()
        .filter(|id| entries.iter().any(|(entry_id, _)| entry_id == *id))
        .cloned()
        .collect()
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
        let audio_ids = strings(&["first", "third", "second"]);

        assert_eq!(get_audio_models(&entries, &audio_ids), audio_ids);
    }

    #[test]
    fn includes_hidden_and_fallback_only_entries() {
        let mut hidden = entry("hidden-audio");
        hidden.1.hidden = Field::Value(true);
        let mut fallback = entry("fallback-audio");
        fallback.1.fallback_only = Field::Value(true);
        let entries = vec![hidden, fallback, entry("visible-audio")];
        let audio_ids = strings(&["hidden-audio", "fallback-audio", "visible-audio"]);

        assert_eq!(get_audio_models(&entries, &audio_ids), audio_ids);
    }
}
