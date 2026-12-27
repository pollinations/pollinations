use pollinations_registry::registry::{calculate_cost_for_model_definition, with_image_input_rate};
use pollinations_registry::{
    bundled_registry, calculate_price_for_model_definition, can_cover_estimated_charge,
    deduction_bucket, effective_rates, get_available_balance, round_pollen_ledger_amount,
    to_fixed_point, with_byop_markup, BalanceBucket, Category, ModelDefinition, PricingInput,
    RateSheet, SafetyFeature, Usage, UsageType, UserBalance,
};
use rust_decimal::Decimal;
use std::str::FromStr;

fn d(value: &str) -> Decimal {
    Decimal::from_str(value).unwrap()
}

fn pricing_definition() -> ModelDefinition {
    ModelDefinition {
        provider: "test".to_string(),
        publisher: "Test".to_string(),
        category: Category::Text,
        title: "Test".to_string(),
        cost: RateSheet::from_pairs(vec![(UsageType::PromptTextTokens, d("0.00000002"))]),
        price_multiplier: d("0.75"),
        paid_only: false,
        ..Default::default()
    }
}

#[test]
fn resolves_aliases_and_hides_fallback_routes() {
    let registry = bundled_registry();
    assert_eq!(
        registry.resolve_model_name("embedding-small").unwrap(),
        "openai/text-embedding-3-small"
    );
    assert_eq!(
        registry.resolve_model_name("trellis-2").unwrap(),
        "microsoft/trellis-2"
    );
    assert!(registry.resolve_model_name("not-a-model").is_err());

    let fallback = registry
        .get_registry_model_definition("openai/text-embedding-3-small:openai")
        .unwrap();
    assert_eq!(fallback.hidden, Some(true));
    assert_eq!(fallback.fallback_only, Some(true));
    assert!(fallback.aliases.is_empty());
    assert!(!registry
        .get_visible_models()
        .iter()
        .any(|name| name == "openai/text-embedding-3-small:openai"));
}

#[test]
fn cached_and_image_rates_inherit_but_explicit_zero_wins() {
    let definition = pricing_definition();
    let effective = effective_rates(&definition.cost);
    assert_eq!(
        effective.prompt_cached_tokens,
        definition.cost.prompt_text_tokens
    );
    let effective = with_image_input_rate(&effective);
    assert_eq!(
        effective.prompt_image_tokens,
        definition.cost.prompt_text_tokens
    );

    let usage = Usage::from_pairs(vec![
        (UsageType::PromptTextTokens, d("100")),
        (UsageType::PromptCachedTokens, d("20")),
        (UsageType::PromptImageTokens, d("10")),
    ]);
    let cost = calculate_cost_for_model_definition("test", &usage, &definition, None, None);
    assert_eq!(cost.total_cost, d("0.0000026"));
    let price = calculate_price_for_model_definition("test", &usage, &definition, None, None);
    assert_eq!(price.total_price, d("0.00000195"));

    let mut explicit_zero = definition;
    explicit_zero.cost.prompt_cached_tokens = Some(Decimal::ZERO);
    explicit_zero.cost.prompt_image_tokens = Some(Decimal::ZERO);
    let cost = calculate_cost_for_model_definition("test", &usage, &explicit_zero, None, None);
    assert_eq!(cost.total_cost, d("0.000002"));
}

#[test]
fn selects_named_price_variants() {
    let registry = bundled_registry();
    let usage = Usage::from_pairs(vec![(UsageType::CompletionImageTokens, d("1"))]);
    let input = PricingInput {
        resolution: Some("high".to_string()),
        ..Default::default()
    };
    let cost = registry
        .calculate_cost("microsoft/trellis-2", &usage, None, Some(&input))
        .unwrap();
    assert_eq!(cost.total_cost, d("0.35"));
    let price = registry
        .calculate_price("microsoft/trellis-2", &usage, None, Some(&input))
        .unwrap();
    assert_eq!(price.total_price, d("0.35"));

    let base = registry
        .calculate_cost("microsoft/trellis-2", &usage, None, None)
        .unwrap();
    assert_eq!(base.total_cost, d("0.24"));
}

#[test]
fn ledger_rounding_uses_javascript_tie_direction() {
    assert_eq!(
        round_pollen_ledger_amount(d("0.000000005")),
        d("0.00000001")
    );
    assert_eq!(round_pollen_ledger_amount(d("-0.000000005")), Decimal::ZERO);
    assert_eq!(
        round_pollen_ledger_amount(d("-0.000000015")),
        d("-0.00000001")
    );
    assert_eq!(
        round_pollen_ledger_amount(d("1.234567891")),
        d("1.23456789")
    );
    assert_eq!(to_fixed_point(d("0.000000000010")), "0.00000000001");
    assert_eq!(to_fixed_point(d("1.230000000000")), "1.23");
}

#[test]
fn decimal_serde_distinguishes_zero_from_missing() {
    let sheet: RateSheet =
        serde_json::from_str(r#"{"promptTextTokens":2e-8,"promptCachedTokens":"0"}"#).unwrap();
    assert_eq!(sheet.prompt_text_tokens, Some(d("0.00000002")));
    assert_eq!(sheet.prompt_cached_tokens, Some(Decimal::ZERO));
    assert_eq!(sheet.prompt_image_tokens, None);

    let encoded = serde_json::to_value(sheet).unwrap();
    assert_eq!(encoded["promptTextTokens"].as_str(), Some("0.00000002"));
    assert_eq!(encoded["promptCachedTokens"].as_str(), Some("0"));
    assert!(encoded.get("promptImageTokens").is_none());
}

#[test]
fn balance_preflight_and_markup_keep_their_boundaries() {
    let balances = UserBalance {
        tier_balance: d("1"),
        pack_balance: d("0.5"),
        quest_pollen_restricted: Some(false),
    };
    assert_eq!(get_available_balance(&balances, false), d("1.5"));
    assert!(can_cover_estimated_charge(&balances, d("1"), false, false));
    assert!(!can_cover_estimated_charge(
        &balances,
        d("1.5"),
        false,
        false
    ));
    assert_eq!(
        deduction_bucket(d("1.2"), false, false, &balances),
        Some(BalanceBucket::Pack)
    );

    let restricted = UserBalance {
        quest_pollen_restricted: Some(true),
        ..balances
    };
    assert_eq!(get_available_balance(&restricted, false), d("0.5"));
    assert_eq!(
        deduction_bucket(d("0.1"), false, false, &restricted),
        Some(BalanceBucket::Pack)
    );
    assert_eq!(with_byop_markup(d("0.000000026"), true), d("0.00000003"));
    assert_eq!(with_byop_markup(d("0.000000026"), false), d("0.000000026"));
}

#[test]
fn safety_scan_caps_characters_and_uses_decimal_rates() {
    let scan = pollinations_registry::price_safety_scan(&[SafetyFeature::Sexual], 1_001, None);
    assert_eq!(scan.units["safety.content.v1"], d("2"));
    assert_eq!(scan.cost, d("0.0003"));
    assert_eq!(scan.price, d("0.0003"));

    let capped = pollinations_registry::price_safety_scan(&[SafetyFeature::Sexual], 60_000, None);
    assert_eq!(capped.units["safety.content.v1"], d("50"));
    assert_eq!(capped.cost, d("0.0075"));

    let receipt = pollinations_registry::guardrail_receipt(1_000, 1, 0);
    assert_eq!(receipt.content_units, 1);
    assert_eq!(receipt.cost, d("0.00015"));
}
