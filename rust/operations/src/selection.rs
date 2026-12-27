use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Pricing {
    pub prompt_text_tokens: f64,
    pub completion_text_tokens: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CatalogModel {
    pub name: String,
    pub aliases: Vec<String>,
    pub community: bool,
    pub pricing: Pricing,
}

pub fn unit_price(model: &CatalogModel) -> f64 {
    model.pricing.prompt_text_tokens * 200.0 + model.pricing.completion_text_tokens * 600.0
}

fn model_names(model: &CatalogModel) -> impl Iterator<Item = &str> {
    std::iter::once(model.name.as_str()).chain(model.aliases.iter().map(String::as_str))
}

fn compare_unit_prices(a: &CatalogModel, b: &CatalogModel) -> Ordering {
    let difference = unit_price(a) - unit_price(b);
    if difference == 0.0 || difference.is_nan() {
        Ordering::Equal
    } else if difference < 0.0 {
        Ordering::Less
    } else {
        Ordering::Greater
    }
}

/// Select models by explicit names/aliases or scope, cheapest first.
/// An empty `models` slice uses `scope`; any scope other than `all` or
/// `community` selects official models, matching the JavaScript fallback.
pub fn select_models<'a>(
    catalog: &'a [CatalogModel],
    models: &[&str],
    scope: &str,
) -> Result<Vec<&'a CatalogModel>, String> {
    let mut selected: Vec<&CatalogModel> = if !models.is_empty() {
        let wanted: Vec<String> = models.iter().map(|name| name.to_lowercase()).collect();
        let selected: Vec<&CatalogModel> = catalog
            .iter()
            .filter(|model| model_names(model).any(|name| wanted.contains(&name.to_lowercase())))
            .collect();
        let unknown: Vec<String> = wanted
            .iter()
            .filter(|wanted_name| {
                !selected.iter().any(|model| {
                    model_names(model)
                        .any(|candidate| candidate.to_lowercase() == wanted_name.as_str())
                })
            })
            .cloned()
            .collect();
        if !unknown.is_empty() {
            return Err(format!("Unknown model(s): {}", unknown.join(", ")));
        }
        selected
    } else if scope != "all" {
        catalog
            .iter()
            .filter(|model| model.community == (scope == "community"))
            .collect()
    } else {
        catalog.iter().collect()
    };

    selected.sort_by(|a, b| compare_unit_prices(a, b));
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog_model(
        name: &str,
        aliases: &[&str],
        community: bool,
        prompt: f64,
        completion: f64,
    ) -> CatalogModel {
        CatalogModel {
            name: name.to_string(),
            aliases: aliases.iter().map(|alias| (*alias).to_string()).collect(),
            community,
            pricing: Pricing {
                prompt_text_tokens: prompt,
                completion_text_tokens: completion,
            },
        }
    }

    fn catalog() -> Vec<CatalogModel> {
        vec![
            catalog_model("openai/pricey", &["pricey"], false, 0.00001, 0.00005),
            catalog_model("community/x/pricey", &[], true, 0.000001, 0.000005),
            catalog_model("vendor/cheap", &[], false, 0.0000001, 0.0000005),
        ]
    }

    fn names<'a>(models: &[&'a CatalogModel]) -> Vec<&'a str> {
        models.iter().map(|model| model.name.as_str()).collect()
    }

    #[test]
    fn unit_price_uses_prompt_and_completion_prices() {
        let catalog = catalog();
        assert!((unit_price(&catalog[0]) - 0.032).abs() < 1e-12);
        assert!((unit_price(&catalog[1]) - 0.0032).abs() < 1e-12);
        assert!((unit_price(&catalog[2]) - 0.00032).abs() < 1e-12);
    }

    #[test]
    fn select_models_filters_scope_and_sorts_by_price() {
        let catalog = catalog();
        let all = select_models(&catalog, &[], "all").unwrap();
        assert_eq!(
            names(&all),
            vec!["vendor/cheap", "community/x/pricey", "openai/pricey"]
        );

        let community = select_models(&catalog, &[], "community").unwrap();
        assert_eq!(names(&community), vec!["community/x/pricey"]);

        let official = select_models(&catalog, &[], "official").unwrap();
        assert_eq!(names(&official), vec!["vendor/cheap", "openai/pricey"]);

        let other = select_models(&catalog, &[], "other").unwrap();
        assert_eq!(names(&other), names(&official));
    }

    #[test]
    fn select_models_matches_names_aliases_and_rejects_unknown_models() {
        let catalog = catalog();
        let selected = select_models(&catalog, &["PRICEY", "vendor/cheap"], "all").unwrap();
        assert_eq!(names(&selected), vec!["vendor/cheap", "openai/pricey"]);

        let error = select_models(&catalog, &["nope"], "all").unwrap_err();
        assert_eq!(error, "Unknown model(s): nope");
    }
}
