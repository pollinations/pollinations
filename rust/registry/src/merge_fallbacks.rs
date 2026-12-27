use crate::types::{CostDefinition, ModelDefinition};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A partial model-definition patch. `costVariants` is typed separately so
/// its JavaScript insertion order is retained without enabling serde_json's
/// order-preserving map feature.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_variants: Option<IndexMap<String, CostDefinition>>,
    #[serde(flatten)]
    pub extra: IndexMap<String, Value>,
}

pub type FallbackMap = IndexMap<String, IndexMap<String, FallbackDefinition>>;

const INHERITANCE_EXCLUSIONS: [&str; 4] = ["aliases", "fallbacks", "fallbackOnly", "hidden"];

/// Merge fallback routes into an ordered catalog. Each parent is followed by
/// its routes, and route IDs precede any fallbacks already declared by the
/// parent, matching the TypeScript object-insertion order.
pub fn merge_fallbacks(
    base: &[(String, ModelDefinition)],
    fallbacks: &FallbackMap,
) -> Result<Vec<(String, ModelDefinition)>, serde_json::Error> {
    let mut merged = Vec::new();
    for (parent_id, parent) in base {
        let Some(routes) = fallbacks.get(parent_id) else {
            merged.push((parent_id.clone(), parent.clone()));
            continue;
        };

        let mut parent_with_routes = parent.clone();
        let mut route_ids: Vec<String> = routes.keys().cloned().collect();
        route_ids.extend(parent.fallbacks.clone());
        parent_with_routes.fallbacks = route_ids;
        merged.push((parent_id.clone(), parent_with_routes));

        let parent_value = serde_json::to_value(parent)?;
        let mut inherited = parent_value
            .as_object()
            .cloned()
            .expect("model definitions serialize as objects");
        for key in INHERITANCE_EXCLUSIONS {
            inherited.remove(key);
        }

        for (route_id, overrides) in routes {
            let mut route = inherited.clone();
            for (key, value) in &overrides.extra {
                if key != "costVariants" && !INHERITANCE_EXCLUSIONS.contains(&key.as_str()) {
                    route.insert(key.clone(), value.clone());
                }
            }
            route.insert("aliases".to_string(), Value::Array(Vec::new()));
            route.insert("hidden".to_string(), Value::Bool(true));
            route.insert("fallbackOnly".to_string(), Value::Bool(true));
            let mut definition: ModelDefinition = serde_json::from_value(Value::Object(route))?;
            definition.cost_variants = overrides
                .cost_variants
                .clone()
                .unwrap_or_else(|| parent.cost_variants.clone());
            // `groups` is Rust-only catalog metadata and is not part of the
            // TypeScript inheritance operation.
            definition.groups = parent.groups.clone();
            merged.push((route_id.clone(), definition));
        }
    }
    Ok(merged)
}
