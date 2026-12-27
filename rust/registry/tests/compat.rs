use pollinations_registry as registry;
use registry::{
    bundled_registry, calculate_usage_billing, catalog_at, usage_headers, Usage, UsageBilling,
    UsageBillingInput, UsageType,
};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::str::FromStr;

fn d(value: &str) -> Decimal {
    Decimal::from_str(value).unwrap()
}

fn usage(entries: &[(UsageType, &str)]) -> Usage {
    Usage::from_pairs(
        entries
            .iter()
            .map(|(kind, value)| (*kind, d(value)))
            .collect::<Vec<_>>(),
    )
}

fn billing(
    name: &str,
    usage: &Usage,
    output: Option<Value>,
    input: Option<registry::PricingInput>,
) -> UsageBilling {
    let registry = bundled_registry();
    let definition = registry.get_registry_model_definition(name).unwrap();
    calculate_usage_billing(UsageBillingInput {
        model: name,
        usage,
        served_by: definition,
        quoted_by: None,
        output: output.as_ref(),
        input: input.as_ref(),
    })
}

fn registry_at(now_ms: i64) -> registry::Registry {
    registry::Registry::new(catalog_at(now_ms))
}

#[test]
fn catalog_covers_all_entries_and_service_groups() {
    let registry = registry_at(registry::JEV_116_PROMOTION_END_MS);
    assert_eq!(registry.get_models().len(), 564);
    let group_count = |group: &str| {
        registry
            .entries()
            .iter()
            .filter(|(_, definition)| definition.groups.iter().any(|candidate| candidate == group))
            .count()
    };
    assert_eq!(group_count("text"), 293);
    assert_eq!(group_count("image"), 174);
    assert_eq!(group_count("audio"), 58);
    assert_eq!(group_count("embedding"), 15);
    assert_eq!(group_count("realtime"), 12);
    assert_eq!(group_count("model3d"), 12);

    let seedance = registry.get_model("bytedance/seedance-2.6-flash").unwrap();
    assert_eq!(seedance.cost.completion_video_tokens, Some(d("0.00000376")));
    let flux = registry
        .get_model("black-forest-labs/flux-3-1-image")
        .unwrap();
    assert_eq!(flux.cost.completion_image_tokens, Some(d("0.015")));
    assert_eq!(
        flux.cost_variants["2k"].completion_image_tokens,
        Some(d("0.04"))
    );
}

#[test]
fn model_info_enriches_prices_and_preserves_variant_order() {
    let registry = bundled_registry();
    let info = registry::model_info::get_model_info(&registry, "microsoft/trellis-2").unwrap();
    let variants = info.pricing_variants.as_ref().unwrap();
    let names: Vec<_> = variants
        .iter()
        .map(|variant| variant.name.as_str())
        .collect();
    assert_eq!(names, ["medium", "high"]);
    assert_eq!(info.pricing["currency"], "pollen");
    assert_eq!(info.flat_rate, Some(true));

    let free = registry::model_info::get_model_info(&registry, "sandflow/dust-v1-9b").unwrap();
    assert_eq!(free.flat_rate, Some(true));
    assert!(registry::public_pricing::has_free_generation(&free));
    assert!(registry::public_pricing::has_free_pricing(&free));
    let paid =
        registry::model_info::get_model_info(&registry, "sandflow/sand3d-object-v1").unwrap();
    assert_eq!(paid.flat_rate, Some(false));
    assert!(!registry::public_pricing::has_free_generation(&paid));

    assert!(registry::model_info::get_text_models_info(&registry)
        .iter()
        .any(|entry| entry.name == "typesafe/jev-1.16"));
    assert!(registry::model_info::get_image_models_info(&registry)
        .iter()
        .any(|entry| entry.name == "bytedance/seedance-2.5-flash"));
}

#[test]
fn custom_cost_selectors_match_long_context_and_video_variants() {
    let input = registry::PricingInput::default();
    let result = billing(
        "openai/gpt-5.4",
        &usage(&[(UsageType::PromptTextTokens, "272001")]),
        None,
        Some(input),
    );
    assert_eq!(result.cost_variant.as_deref(), Some("long_context"));
    assert_eq!(result.price.total_price, d("1.02000375"));

    let input = registry::PricingInput {
        has_explicit_cache_hit: Some(true),
        ..Default::default()
    };
    let result = billing(
        "qwen/qwen3.7-plus",
        &usage(&[(UsageType::PromptTextTokens, "256001")]),
        None,
        Some(input),
    );
    assert_eq!(
        result.cost_variant.as_deref(),
        Some("long_context_explicit_cache")
    );
    assert_eq!(result.price.total_price, d("0.24576096"));

    let input = registry::PricingInput {
        resolution: Some("720p".to_string()),
        has_reference_video: Some(true),
        ..Default::default()
    };
    let result = billing(
        "bytedance/seedance-2.5-flash",
        &usage(&[(UsageType::CompletionVideoTokens, "1")]),
        None,
        Some(input),
    );
    assert_eq!(result.cost_variant.as_deref(), Some("video_in_720p"));
    assert_eq!(result.price.total_price, d("0.0000043"));
}

#[test]
fn provider_billing_and_reported_receipts_are_preserved() {
    let output = json!({ "usage": { "cost": 2 } });
    let result = billing(
        "mistralai/mistral-small-3.2",
        &usage(&[(UsageType::PromptTextTokens, "1000")]),
        Some(output),
        None,
    );
    assert_eq!(result.cost.total_cost, d("2.11"));
    assert_eq!(result.price.total_price, d("2.11"));

    let output = json!({ "usage": { "estimated_cost": 3 } });
    let result = billing(
        "z-ai/glm-5.2",
        &usage(&[(UsageType::PromptTextTokens, "1000")]),
        Some(output),
        None,
    );
    assert_eq!(result.cost.total_cost, d("3"));

    let output = json!({
        "usage": {},
        "provider_metadata": { "gateway": { "cost": "4" } }
    });
    let result = billing(
        "z-ai/glm-5.4",
        &usage(&[(UsageType::PromptTextTokens, "1000")]),
        Some(output),
        None,
    );
    assert_eq!(result.cost.total_cost, d("4"));

    let input = registry::PricingInput {
        provider_billing: Some(registry::ProviderBilling {
            units: d("10"),
            unit_cost: d("2"),
        }),
        ..Default::default()
    };
    let result = billing(
        "bytedance/seedance-2.6-flash",
        &usage(&[(UsageType::CompletionVideoTokens, "1")]),
        None,
        Some(input),
    );
    assert_eq!(result.cost.total_cost, d("20"));
    assert_eq!(result.price.total_price, d("20"));
}

#[test]
fn perplexity_and_gemini_usage_adjustments_match_reference_values() {
    let output = json!({
        "usage": { "server_tool_use_details": { "web_search_requests": 3 } }
    });
    let result = billing(
        "perplexity/sonar",
        &usage(&[(UsageType::PromptTextTokens, "1000")]),
        Some(output),
        None,
    );
    assert_eq!(result.adjustments.len(), 1);
    let adjustment = &result.adjustments[0];
    assert_eq!(adjustment.rule_id, "perplexity.web_search.v1");
    assert_eq!(adjustment.units, d("3"));
    assert_eq!(adjustment.unit_cost, d("0.0025"));
    assert_eq!(adjustment.cost, d("0.0075"));
    assert_eq!(result.cost.total_cost, d("0.00775"));
    assert_eq!(result.price.total_price, d("0.00775"));

    let output = json!({
        "choices": [{
            "groundingMetadata": { "webSearchQueries": ["one", "two"] }
        }],
        "usage": { "cache_creation_input_tokens": 7 }
    });
    let result = billing(
        "google/gemini-3-flash-preview",
        &usage(&[
            (UsageType::PromptTextTokens, "100"),
            (UsageType::CompletionTextTokens, "50"),
        ]),
        Some(output),
        None,
    );
    let search = result
        .adjustments
        .iter()
        .find(|item| item.rule_id == "google.gemini_3.search_query.v1")
        .unwrap();
    assert_eq!(search.units, d("2"));
    assert_eq!(search.cost, d("0.028"));
    let cache = result
        .adjustments
        .iter()
        .find(|item| item.rule_id == "google.vertex.cache_storage.v1")
        .unwrap();
    assert_eq!(cache.units, d("7"));
    assert_eq!(cache.cost, d("0.000007"));
}

#[test]
fn dynamic_promotion_windows_match_registry_timing() {
    let before = registry_at(registry::JEV_116_PROMOTION_END_MS - 1);
    let after = registry_at(registry::JEV_116_PROMOTION_END_MS);
    let before_flux = before
        .get_model("black-forest-labs/flux-3-1-image")
        .unwrap();
    let after_flux = after.get_model("black-forest-labs/flux-3-1-image").unwrap();
    assert_eq!(before_flux.cost.completion_image_tokens, Some(d("0.01125")));
    assert_eq!(
        before_flux.cost_variants["2k"].completion_image_tokens,
        Some(d("0.03"))
    );
    assert_eq!(after_flux.cost.completion_image_tokens, Some(d("0.015")));
    assert_eq!(
        after_flux.cost_variants["2k"].completion_image_tokens,
        Some(d("0.04"))
    );

    let video_end = registry::FLUX31_VIDEO_PROMO_END_MS;
    let before_video = registry_at(video_end - 1);
    let after_video = registry_at(video_end);
    assert_eq!(
        before_video
            .get_model("black-forest-labs/flux-3.1-video")
            .unwrap()
            .cost
            .completion_video_seconds,
        Some(d("0.09"))
    );
    assert_eq!(
        after_video
            .get_model("black-forest-labs/flux-3.1-video")
            .unwrap()
            .cost
            .completion_video_seconds,
        Some(d("0.12"))
    );

    let before_muse = registry_at(registry::data::MUSE_VIDEO_PROMO_START_MS - 1);
    let during_muse = registry_at(registry::data::MUSE_VIDEO_PROMO_START_MS);
    let after_muse = registry_at(registry::JEV_116_PROMOTION_END_MS);
    let muse = "meta/muse-video-2";
    assert_eq!(
        before_muse
            .get_model(muse)
            .unwrap()
            .cost
            .completion_video_seconds,
        Some(d("0.08"))
    );
    assert_eq!(
        during_muse
            .get_model(muse)
            .unwrap()
            .cost
            .completion_video_seconds,
        Some(d("0.04"))
    );
    assert_eq!(
        after_muse
            .get_model(muse)
            .unwrap()
            .cost
            .completion_video_seconds,
        Some(d("0.08"))
    );
}

#[test]
fn pure_permissions_match_categories_aliases_and_fallback_routes() {
    let registry = bundled_registry();
    let trellis = registry.get_model("microsoft/trellis-2").unwrap();
    let text_key = vec!["text".to_string()];
    assert!(!registry::permissions::key_allows_model(
        Some(&text_key),
        "microsoft/trellis-2",
        trellis,
        None,
    ));
    let alias_key = vec!["trellis-2".to_string()];
    assert!(registry::permissions::key_allows_model(
        Some(&alias_key),
        "microsoft/trellis-2",
        trellis,
        None,
    ));

    let decision = registry.get_model("typesafe/jev-1.16").unwrap();
    assert!(registry::permissions::key_allows_model(
        Some(&text_key),
        "typesafe/jev-1.16",
        decision,
        Some("/v1/chat/completions"),
    ));
    assert!(!registry::permissions::key_allows_model(
        Some(&text_key),
        "typesafe/jev-1.16",
        decision,
        Some("/alpha/decisions"),
    ));

    assert_eq!(
        registry::permissions::registry_permission(&registry, "trellis-2"),
        Some("microsoft/trellis-2".to_string())
    );
    assert_eq!(
        registry::permissions::registry_permission(
            &registry,
            "openai/text-embedding-3-small:openai",
        ),
        None
    );
    assert!(registry::permissions::normalize_registry_permissions(
        &registry,
        &["not-a-model".to_string()],
        false,
    )
    .unwrap()
    .is_empty());
    assert!(registry::permissions::normalize_registry_permissions(
        &registry,
        &["not-a-model".to_string()],
        true,
    )
    .is_err());
}

#[test]
fn usage_headers_and_openai_conversion_preserve_precision_and_conventions() {
    let original = usage(&[
        (UsageType::PromptTextTokens, "100"),
        (UsageType::PromptCachedTokens, "20"),
        (UsageType::CompletionTextTokens, "30"),
        (UsageType::PromptAudioSeconds, "0.5"),
    ]);
    let headers = usage_headers::build_usage_headers("openai/gpt-5.4", Some(&original));
    assert!(headers.contains_key(usage_headers::USAGE_TYPE_HEADERS[0].1));
    let parsed = usage_headers::parse_usage_headers(&headers);
    assert_eq!(parsed.prompt_text_tokens, Some(d("100")));
    assert_eq!(parsed.prompt_cached_tokens, Some(d("20")));
    assert_eq!(parsed.completion_text_tokens, Some(d("30")));
    assert_eq!(parsed.prompt_audio_seconds, Some(d("0.5")));

    let converted = usage_headers::openai_usage_to_usage(&registry::OpenAIUsage {
        prompt_tokens: d("100"),
        completion_tokens: d("50"),
        total_tokens: d("150"),
        prompt_tokens_details: Some(registry::PromptTokensDetails {
            cached_tokens: Some(d("20")),
            cache_creation_input_tokens: Some(d("10")),
            audio_tokens: Some(d("5")),
            image_tokens: Some(d("5")),
            video_tokens: Some(d("0")),
            ..Default::default()
        }),
        completion_tokens_details: Some(registry::CompletionTokensDetails {
            reasoning_tokens: Some(d("10")),
            audio_tokens: Some(d("5")),
            image_tokens: Some(d("5")),
            ..Default::default()
        }),
        ..Default::default()
    });
    assert_eq!(converted.prompt_text_tokens, Some(d("60")));
    assert_eq!(converted.completion_text_tokens, Some(d("30")));
    assert_eq!(converted.prompt_cached_tokens, Some(d("20")));
    assert_eq!(converted.prompt_cache_write_tokens, Some(d("10")));
    assert_eq!(converted.prompt_audio_tokens, Some(d("5")));
    assert_eq!(converted.prompt_image_tokens, Some(d("5")));
    assert_eq!(converted.completion_reasoning_tokens, Some(d("10")));
    assert_eq!(converted.completion_audio_tokens, Some(d("5")));
    assert_eq!(converted.completion_image_tokens, Some(d("5")));

    let capped = usage_headers::openai_usage_to_usage(&registry::OpenAIUsage {
        prompt_tokens: d("100"),
        completion_tokens: d("50"),
        total_tokens: d("150"),
        prompt_tokens_details: Some(registry::PromptTokensDetails {
            cached_tokens: Some(d("80")),
            cache_creation_input_tokens: Some(d("50")),
            audio_tokens: Some(d("20")),
            image_tokens: Some(d("10")),
            video_tokens: Some(d("0")),
            ..Default::default()
        }),
        completion_tokens_details: Some(registry::CompletionTokensDetails {
            audio_tokens: Some(d("10")),
            image_tokens: Some(d("10")),
            reasoning_tokens: Some(d("5")),
            ..Default::default()
        }),
        ..Default::default()
    });
    assert_eq!(capped.prompt_cached_tokens, Some(d("80")));
    assert_eq!(capped.prompt_cache_write_tokens, Some(d("20")));
    assert_eq!(capped.prompt_audio_tokens, Some(d("0")));
    assert_eq!(capped.prompt_image_tokens, Some(d("0")));
    assert_eq!(capped.prompt_text_tokens, Some(d("0")));
    assert_eq!(capped.completion_text_tokens, Some(d("25")));

    assert!(usage_headers::has_explicit_prompt_cache_hit(&json!({
        "x_details": [{ "input_tokens_details": { "cache_type": "ephemeral" } }]
    })));
}

#[test]
fn media_input_rules_and_residual_safety_helpers_are_available() {
    let inputs = registry::media_inputs::media_inputs("bytedance/seedance-2.5").unwrap();
    assert_eq!(
        inputs.duration,
        Some(registry::MediaDuration::AutoWithVideo)
    );
    assert_eq!(inputs.prompt_with_image, None);
    let inputs = registry::media_inputs::media_inputs("sandflow/dust-v1-9b").unwrap();
    assert_eq!(
        inputs.prompt_with_image,
        Some(registry::PromptWithImage::Unused)
    );
    assert!(registry::media_inputs::media_inputs("not-a-model").is_none());

    let listing = registry::SafetyListing {
        community_endpoint: Some(registry::CommunityEndpointSafety {
            required_safety_features: Some(vec![
                registry::SafetyFeature::Privacy,
                registry::SafetyFeature::Sexual,
            ]),
        }),
        fallback_entries: vec![registry::SafetyListing {
            community_endpoint: Some(registry::CommunityEndpointSafety {
                required_safety_features: Some(vec![
                    registry::SafetyFeature::Privacy,
                    registry::SafetyFeature::Secrets,
                ]),
            }),
            ..Default::default()
        }],
    };
    assert_eq!(
        registry::safety::publisher_safety_features(Some(&listing)),
        vec![
            registry::SafetyFeature::Privacy,
            registry::SafetyFeature::Sexual,
            registry::SafetyFeature::Secrets,
        ]
    );
    assert_eq!(registry::safety::content_policy().rate, d("0.00015"));
    assert_eq!(
        registry::safety::GUARDRAILS_MODEL,
        "amazon/bedrock-guardrails"
    );
}
