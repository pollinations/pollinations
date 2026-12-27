use pollinations_registry as registry;
use registry::{
    AdjustmentCount, TotalCostResolution, Usage, UsageType, OPENAI_CHAT_USAGE_PATHS,
    OPENAI_CHAT_USAGE_TYPES, OPENAI_EMBEDDING_USAGE_PATHS, PROVIDER_BILLING_HEADERS,
};
use rust_decimal::Decimal;
use serde_json::json;
use std::str::FromStr;

fn d(value: &str) -> Decimal {
    Decimal::from_str(value).unwrap()
}

#[test]
fn gemini_billing_constructors_preserve_rules_and_callbacks() {
    let vercel = registry::gemini_billing::vercel_exa_search_billing();
    assert_eq!(vercel.adjustments.len(), 1);
    assert_eq!(vercel.adjustments[0].rate.id, "vercel.exa.web_search.v1");
    assert_eq!(vercel.adjustments[0].rate.unit_cost, d("0.007"));
    match &vercel.adjustments[0].count_units {
        AdjustmentCount::Custom(callback) => {
            assert_eq!(callback.kind, "reported_web_search_requests")
        }
        _ => panic!("expected a dynamic search counter"),
    }
    match vercel.resolve_total_cost.as_ref().unwrap() {
        TotalCostResolution::Custom(callback) => {
            assert_eq!(callback.kind, "reported_text_cost")
        }
        _ => panic!("expected reported text cost"),
    }

    let gemini = registry::gemini_billing::gemini_3_search_billing();
    assert_eq!(
        gemini.adjustments[0].rate.id,
        "google.gemini_3.search_query.v1"
    );
    assert_eq!(gemini.adjustments[0].rate.unit_cost, d("0.014"));

    let openrouter = registry::gemini_billing::open_router_gemini_billing(d("2.5"), d("1000000"));
    assert_eq!(openrouter.adjustments.len(), 2);
    assert_eq!(openrouter.adjustments[0].rate.unit_cost, d("0.0025"));
    assert_eq!(
        openrouter.adjustments[1].rate.unit_cost,
        d("0.0833333333333333")
    );
    assert_eq!(
        openrouter.adjustments[1]
            .rate
            .public_pricing
            .suffix
            .as_deref(),
        Some("5 min")
    );

    let with_vertex = registry::gemini_billing::with_vertex_cache_storage(&vercel, d("1"));
    assert_eq!(with_vertex.adjustments.len(), 2);
    assert_eq!(
        with_vertex.adjustments[1].rate.id,
        "google.vertex.cache_storage.v1"
    );
    assert_eq!(with_vertex.adjustments[1].rate.unit_cost, d("0.000001"));
    assert!(with_vertex.resolve_total_cost.is_none());
}

#[test]
fn usage_header_constants_and_provider_usage_parsers_are_complete() {
    assert_eq!(OPENAI_CHAT_USAGE_TYPES.len(), 8);
    assert_eq!(OPENAI_CHAT_USAGE_PATHS.len(), 8);
    assert_eq!(OPENAI_EMBEDDING_USAGE_PATHS.len(), 1);
    assert_eq!(
        PROVIDER_BILLING_HEADERS[0].1,
        registry::PROVIDER_BILLING_UNITS_HEADER
    );
    assert_eq!(
        registry::openai_chat_usage_paths(UsageType::PromptTextTokens),
        Some(&["prompt_tokens"][..])
    );
    assert!(registry::openai_chat_usage_paths(UsageType::PromptAudioSeconds).is_none());

    let embedding = registry::get_openai_embedding_usage(&json!({
        "usage": { "prompt_tokens": 12, "total_tokens": 12 }
    }))
    .unwrap();
    assert_eq!(embedding.prompt_tokens, d("12"));
    assert_eq!(embedding.total_tokens, d("12"));
    assert!(registry::get_openai_embedding_usage(&json!({
        "usage": { "prompt_tokens": 12, "total_tokens": 13 }
    }))
    .is_none());

    let image = registry::get_openai_image_usage(&json!({
        "usage": {
            "input_tokens": 12,
            "output_tokens": 3,
            "total_tokens": 15,
            "input_tokens_details": { "text_tokens": 9, "image_tokens": 3 }
        }
    }))
    .unwrap();
    assert_eq!(image.input_tokens_details.text_tokens, d("9"));
    assert_eq!(image.input_tokens_details.image_tokens, d("3"));
    assert!(registry::get_openai_image_usage(&json!({
        "usage": {
            "input_tokens": 12,
            "output_tokens": 3,
            "total_tokens": 16,
            "input_tokens_details": { "text_tokens": 9, "image_tokens": 3 }
        }
    }))
    .is_none());

    let usage = Usage::from_pairs(vec![
        (UsageType::PromptTextTokens, d("9")),
        (UsageType::PromptCachedTokens, d("2")),
        (UsageType::PromptImageTokens, d("3")),
        (UsageType::CompletionTextTokens, d("1")),
        (UsageType::CompletionImageTokens, d("2")),
    ]);
    let openai = registry::usage_to_openai_image_usage(&usage);
    assert_eq!(openai.input_tokens, d("14"));
    assert_eq!(openai.output_tokens, d("3"));
    assert_eq!(openai.total_tokens, d("17"));
    let roundtrip = registry::openai_image_usage_to_usage(&openai);
    assert_eq!(roundtrip.prompt_text_tokens, Some(d("11")));
    assert_eq!(roundtrip.prompt_image_tokens, Some(d("3")));
    assert_eq!(roundtrip.completion_image_tokens, Some(d("3")));
}
