use crate::registry::Registry;
use crate::types::{Category, ModelDefinition, MODEL_CATEGORIES};

pub fn is_model_category(value: &str) -> bool {
    MODEL_CATEGORIES
        .into_iter()
        .any(|category| category.as_str() == value)
}

pub fn key_allows_model(
    models: Option<&[String]>,
    id: &str,
    definition: &ModelDefinition,
    endpoint: Option<&str>,
) -> bool {
    let Some(models) = models else {
        return true;
    };
    let include_text = definition.category == Category::Safety
        || (definition.category == Category::Decision
            && endpoint.is_some()
            && endpoint != Some("/alpha/decisions"));
    models.iter().any(|allowed| {
        allowed == definition.category.as_str()
            || (include_text && allowed == Category::Text.as_str())
            || allowed == id
            || definition.aliases.iter().any(|alias| alias == allowed)
    })
}

pub fn registry_permission(registry: &Registry, value: &str) -> Option<String> {
    if is_model_category(value) {
        return Some(value.to_string());
    }
    let canonical = registry.resolve_model_name(value).ok()?;
    let definition = registry.get_registry_model_definition(canonical).ok()?;
    if definition.fallback_only == Some(true) {
        None
    } else {
        Some(canonical.to_string())
    }
}

pub fn normalize_registry_permissions(
    registry: &Registry,
    values: &[String],
    strict: bool,
) -> Result<Vec<String>, String> {
    let mut categories = Vec::new();
    let mut models = Vec::new();
    for value in values {
        let Some(permission) = registry_permission(registry, value) else {
            if strict {
                return Err(format!(
                    "Model permission '{value}' is not a model category ({}) or a model ID from /models.",
                    MODEL_CATEGORIES
                        .into_iter()
                        .map(|category| category.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            continue;
        };
        if is_model_category(&permission) {
            if !categories.contains(&permission) {
                categories.push(permission);
            }
        } else if !models.contains(&permission) {
            models.push(permission);
        }
    }
    let mut normalized: Vec<String> = MODEL_CATEGORIES
        .into_iter()
        .map(|category| category.as_str())
        .filter(|category| categories.iter().any(|allowed| allowed == category))
        .map(str::to_string)
        .collect();
    normalized.extend(models);
    Ok(normalized)
}
