use serde_json::Value;

use super::ModelDefinition;
use crate::{Field, JsonObject};

/// A wire-shaped partial ModelDefinition. JSON null is retained as Field::Null;
/// an absent key remains omitted and therefore becomes Field::Undefined.
pub type FallbackDefinition = JsonObject;

/// Ordered parent -> ordered routes -> ordered overrides. Vec preserves the
/// JavaScript Object.entries order used by the TypeScript implementation.
pub type FallbackMap = Vec<(String, Vec<(String, FallbackDefinition)>)>;

const INHERITANCE_EXCLUSIONS: [&str; 4] = ["aliases", "fallbacks", "fallbackOnly", "hidden"];

fn routes_for<'a>(
    fallbacks: &'a FallbackMap,
    parent_id: &str,
) -> Option<&'a [(String, FallbackDefinition)]> {
    fallbacks
        .iter()
        .find(|(id, _)| id == parent_id)
        .map(|(_, routes)| routes.as_slice())
}

/// Merge fallback routes into the same ordered entry representation used by
/// Catalog.entries and Registry::entries. Each parent is immediately followed
/// by its routes, and route IDs precede any fallbacks already on the parent.
pub fn merge_fallbacks(
    base: &[(String, ModelDefinition)],
    fallbacks: &FallbackMap,
) -> Result<Vec<(String, ModelDefinition)>, serde_json::Error> {
    let mut merged = Vec::new();
    for (parent_id, parent) in base {
        let Some(routes) = routes_for(fallbacks, parent_id) else {
            merged.push((parent_id.clone(), parent.clone()));
            continue;
        };

        let mut parent_with_routes = parent.clone();
        let mut route_ids: Vec<String> = routes
            .iter()
            .map(|(route_id, _)| route_id.clone())
            .collect();
        if let Field::Value(existing) = &parent.fallbacks {
            route_ids.extend(existing.iter().cloned());
        }
        // Both undefined and null use the TypeScript nullish fallback to [].
        parent_with_routes.fallbacks = Field::Value(route_ids);
        merged.push((parent_id.clone(), parent_with_routes));

        let mut inherited = serde_json::to_value(parent)?
            .as_object()
            .cloned()
            .expect("ModelDefinition serializes as an object");
        for key in INHERITANCE_EXCLUSIONS {
            inherited.remove(key);
        }

        for (route_id, overrides) in routes {
            let mut route = inherited.clone();
            for (key, value) in overrides {
                // These fields are excluded by FallbackDefinition in TS. Keep
                // that contract even if an untyped caller supplies them.
                if !INHERITANCE_EXCLUSIONS.contains(&key.as_str()) {
                    route.insert(key.clone(), value.clone());
                }
            }
            route.insert("aliases".to_string(), Value::Array(Vec::new()));
            route.insert("hidden".to_string(), Value::Bool(true));
            route.insert("fallbackOnly".to_string(), Value::Bool(true));
            let definition = serde_json::from_value(Value::Object(route))?;
            merged.push((route_id.clone(), definition));
        }
    }
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::domain::ModelCategory;
    use crate::registry::Usage;

    fn object(value: Value) -> FallbackDefinition {
        value.as_object().unwrap().clone()
    }

    fn parent() -> ModelDefinition {
        ModelDefinition {
            aliases: vec!["parent-alias".to_string()],
            provider: "parent-provider".to_string(),
            publisher: "Parent".to_string(),
            category: ModelCategory::Text,
            cost: Usage {
                prompt_text_tokens: Field::Value(1.0),
                ..Default::default()
            },
            price_multiplier: 2.0,
            added_date: 123.0,
            title: "Parent".to_string(),
            paid_only: false,
            fallbacks: Field::Value(vec!["existing-fallback".to_string()]),
            description: Field::Null,
            per_user_rpm: Field::Value(10.0),
            context_length: Field::Undefined,
            hidden: Field::Value(false),
            fallback_only: Field::Value(false),
            ..Default::default()
        }
    }

    #[test]
    fn unchanged_parents_and_route_order_are_preserved() {
        let unchanged = ModelDefinition {
            title: "Unchanged".to_string(),
            ..parent()
        };
        let base = vec![
            ("parent".to_string(), parent()),
            ("unchanged".to_string(), unchanged.clone()),
        ];
        let fallbacks = vec![(
            "parent".to_string(),
            vec![
                ("route-b".to_string(), object(json!({ "title": "Route B" }))),
                ("route-a".to_string(), object(json!({ "title": "Route A" }))),
            ],
        )];
        let merged = merge_fallbacks(&base, &fallbacks).unwrap();
        let ids: Vec<_> = merged.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, ["parent", "route-b", "route-a", "unchanged"]);
        assert_eq!(
            merged[0].1.fallbacks,
            Field::Value(vec![
                "route-b".to_string(),
                "route-a".to_string(),
                "existing-fallback".to_string(),
            ])
        );
        assert_eq!(merged[3].1, unchanged);
    }

    #[test]
    fn routes_inherit_and_override_without_losing_field_states() {
        let base = vec![("parent".to_string(), parent())];
        let fallbacks = vec![(
            "parent".to_string(),
            vec![
                (
                    "route-b".to_string(),
                    object(json!({
                        "title": "Route B",
                        "provider": "route-provider",
                        "paidOnly": true,
                        "description": "Route description",
                        "perUserRpm": null,
                        "priceMultiplier": 3.0
                    })),
                ),
                ("route-a".to_string(), object(json!({ "title": "Route A" }))),
            ],
        )];
        let merged = merge_fallbacks(&base, &fallbacks).unwrap();
        let route_b = &merged[1].1;
        assert_eq!(route_b.title, "Route B");
        assert_eq!(route_b.provider, "route-provider");
        assert!(route_b.paid_only);
        assert_eq!(
            route_b.description,
            Field::Value("Route description".to_string())
        );
        assert_eq!(route_b.per_user_rpm, Field::Null);
        assert_eq!(route_b.price_multiplier, 3.0);

        let route_a = &merged[2].1;
        assert_eq!(route_a.publisher, "Parent");
        assert_eq!(route_a.description, Field::Null);
        assert_eq!(route_a.per_user_rpm, Field::Value(10.0));
        assert!(route_a.context_length.is_undefined());
        assert_eq!(route_a.price_multiplier, 2.0);
        assert_eq!(route_a.cost.prompt_text_tokens, Field::Value(1.0));
    }

    #[test]
    fn null_parent_fallbacks_and_route_flags_follow_the_contract() {
        let mut parent = parent();
        parent.fallbacks = Field::Null;
        let base = vec![("parent".to_string(), parent)];
        let fallbacks = vec![(
            "parent".to_string(),
            vec![(
                "route".to_string(),
                object(json!({
                    "title": "Route",
                    "aliases": ["not-inherited"],
                    "fallbacks": ["not-inherited"],
                    "hidden": false,
                    "fallbackOnly": false
                })),
            )],
        )];
        let merged = merge_fallbacks(&base, &fallbacks).unwrap();
        assert_eq!(
            merged[0].1.fallbacks,
            Field::Value(vec!["route".to_string()])
        );
        let route = &merged[1].1;
        assert!(route.aliases.is_empty());
        assert_eq!(route.hidden, Field::Value(true));
        assert_eq!(route.fallback_only, Field::Value(true));
        assert!(route.fallbacks.is_undefined());
    }
}
