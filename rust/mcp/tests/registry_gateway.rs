use std::collections::VecDeque;
use std::sync::Mutex;

use pollinations_mcp::{
    build_url, fetch_media_link, parse_api_error, read_media_link, request_media,
    validate_api_base_url, validate_model, GatewayAdapter, GatewayRequest, GatewayResponse,
    MediaRequestOutcome, ModelInfo, ModelKind, RegistryAdapter, RegistryRequest, RegistryView,
    RequestContext, ToolError, DEFAULT_API_BASE_URL,
};
use serde_json::{json, Value};

struct MockRegistry {
    keyed: Vec<ModelInfo>,
    public: Vec<ModelInfo>,
    calls: Mutex<Vec<(ModelKind, RegistryView, bool, Option<String>)>>,
}

impl MockRegistry {
    fn new(keyed: Vec<ModelInfo>, public: Vec<ModelInfo>) -> Self {
        Self {
            keyed,
            public,
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl RegistryAdapter for MockRegistry {
    fn fetch_models(&self, request: RegistryRequest<'_>) -> Result<Vec<ModelInfo>, ToolError> {
        self.calls.lock().unwrap().push((
            request.kind,
            request.view,
            request.reliability_all,
            request
                .context
                .and_then(|context| context.api_key())
                .map(str::to_owned),
        ));
        match request.view {
            RegistryView::Keyed => Ok(self.keyed.clone()),
            RegistryView::Public => Ok(self.public.clone()),
        }
    }
}

#[test]
fn registry_validation_checks_aliases_and_comma_separated_names() {
    let keyed = vec![
        ModelInfo::new("openai/gpt-5.4-nano").with_aliases(vec!["openai".to_owned()]),
        ModelInfo::new("deepseek/deepseek-v4.1-flash"),
    ];
    let registry = MockRegistry::new(keyed, Vec::new());
    let context = RequestContext::from_token("sk_test");

    let result = validate_model(
        &registry,
        ModelKind::Text,
        "openai, deepseek/deepseek-v4.1-flash",
        Some(&context),
    )
    .unwrap();
    assert!(result.valid);
    assert_eq!(result.model.unwrap().name, "openai/gpt-5.4-nano");

    let trailing = validate_model(&registry, ModelKind::Text, "openai,", Some(&context)).unwrap();
    assert!(trailing.valid);
    assert_eq!(registry.calls.lock().unwrap().len(), 2);
}

#[test]
fn registry_validation_uses_public_fallback_for_hidden_models() {
    let paid: ModelInfo = serde_json::from_value(json!({
        "name": "prunaai/p-video",
        "aliases": ["p-video"],
        "paid_only": true
    }))
    .unwrap();
    let registry = MockRegistry::new(Vec::new(), vec![paid]);
    let context = RequestContext::from_token("sk_test");

    let result = validate_model(&registry, ModelKind::Video, "p-video", Some(&context)).unwrap();
    assert!(result.valid);
    let model = result.model.unwrap();
    assert_eq!(model.name, "prunaai/p-video");
    assert_eq!(model.extra["paid_only"], true);

    let calls = registry.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[0].3.is_some());
    assert!(calls[1].3.is_none());
    assert_eq!(calls[0].1, RegistryView::Keyed);
    assert_eq!(calls[1].1, RegistryView::Public);
    assert!(calls
        .iter()
        .all(|(_, _, reliability_all, _)| *reliability_all));
}

#[test]
fn registry_validation_reports_unknown_models_with_suggestions() {
    let keyed = vec![
        ModelInfo::new("deepseek/deepseek-v4.1-flash").with_aliases(vec!["deepseek".to_owned()]),
        ModelInfo::new("other-model"),
    ];
    let registry = MockRegistry::new(keyed, Vec::new());
    let context = RequestContext::from_token("sk_test");

    let result = validate_model(&registry, ModelKind::Text, "deepsek", Some(&context)).unwrap();
    assert!(!result.valid);
    assert_eq!(
        result.error.as_deref(),
        Some("Unknown text model \"deepsek\".")
    );
    assert_eq!(result.available_count, Some(2));
    assert!(!result.suggestions.unwrap().is_empty());
}

#[test]
fn empty_registry_model_name_skips_the_adapter() {
    let registry = MockRegistry::new(Vec::new(), Vec::new());
    let result = validate_model(&registry, ModelKind::Image, "", None).unwrap();
    assert!(result.valid);
    assert!(registry.calls.lock().unwrap().is_empty());
}

#[test]
fn registry_validation_without_context_still_uses_the_keyed_view() {
    let registry = MockRegistry::new(vec![ModelInfo::new("known-model")], Vec::new());
    let result = validate_model(&registry, ModelKind::Text, "known-model", None).unwrap();
    assert!(result.valid);
    let calls = registry.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, RegistryView::Keyed);
    assert!(calls[0].3.is_none());
}

struct MockGateway {
    requests: Mutex<Vec<GatewayRequest>>,
    responses: Mutex<VecDeque<GatewayResponse>>,
}

impl MockGateway {
    fn new(responses: Vec<GatewayResponse>) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(VecDeque::from(responses)),
        }
    }
}

impl GatewayAdapter for MockGateway {
    fn send(&self, request: GatewayRequest) -> Result<GatewayResponse, ToolError> {
        self.requests.lock().unwrap().push(request);
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("mock response missing"))
    }
}

#[test]
fn gateway_url_validation_and_query_encoding_match_contract() {
    assert_eq!(
        validate_api_base_url(Some(" https://gen.pollinations.ai/// ")).unwrap(),
        "https://gen.pollinations.ai"
    );
    assert_eq!(validate_api_base_url(None).unwrap(), DEFAULT_API_BASE_URL);

    let url = build_url(
        DEFAULT_API_BASE_URL,
        "models",
        &[
            ("days", json!(7)),
            ("models", json!(["openai", "flux"])),
            ("community", json!(false)),
            ("skip", Value::Null),
        ],
    )
    .unwrap();
    assert_eq!(
        url,
        "https://gen.pollinations.ai/models?days=7&models=openai%7Cflux&community=false"
    );

    assert!(validate_api_base_url(Some("https://user:pass@example.com"))
        .unwrap_err()
        .message()
        .contains("credentials"));
    assert!(validate_api_base_url(Some("ftp://example.com"))
        .unwrap_err()
        .message()
        .contains("absolute HTTP(S)"));
    assert!(validate_api_base_url(Some("https://example.com?x=1"))
        .unwrap_err()
        .message()
        .contains("query strings"));
}

#[test]
fn gateway_error_mapping_preserves_messages_and_fallbacks() {
    assert_eq!(
        parse_api_error(
            403,
            &json!({ "error": { "message": "Account is banned" } }).to_string()
        ),
        "Account is banned"
    );
    assert_eq!(
        parse_api_error(402, ""),
        "Check the account balance and key budget."
    );
    assert_eq!(
        parse_api_error(403, ""),
        "Access forbidden. Your API key may not have permission for this operation."
    );
    assert_eq!(
        parse_api_error(
            429,
            &json!({
                "error": "Rate limit exceeded",
                "message": "Rate limit exceeded. Retry after 37.5s."
            })
            .to_string()
        ),
        "Rate limit exceeded. Retry after 37.5s."
    );
    assert_eq!(
        parse_api_error(400, &json!({ "error": { "message": "Content moderation blocked" } }).to_string()),
        "Content blocked by safety filters. Try rephrasing your prompt or disable 'safe' mode if appropriate."
    );
    assert_eq!(
        parse_api_error(
            400,
            &json!({ "error": { "message": "Invalid model foo" } }).to_string()
        ),
        "Invalid model specified. Use listModels to see available options."
    );
    assert_eq!(
        parse_api_error(503, "<html><body>Bad Gateway</body></html>"),
        "Service temporarily unavailable. Please try again in a few moments."
    );
    assert_eq!(
        parse_api_error(404, ""),
        "Resource not found. The requested endpoint or model may not exist."
    );
    let structured = parse_api_error(
        400,
        &json!({ "error": { "code": "invalid_model", "type": "invalid_request_error" } })
            .to_string(),
    );
    assert!(structured.starts_with("Bad request: "));
    assert!(structured.contains("invalid_model"));
    assert!(!structured.contains("[object Object]"));
}

#[test]
fn gateway_adapter_applies_auth_prefer_and_reads_media_links() {
    let mut media = GatewayResponse::new(200, b"media".to_vec());
    media
        .headers
        .insert("Content-Type".to_owned(), "video/mp4".to_owned());
    media.headers.insert(
        "Link".to_owned(),
        "<https://media.pollinations.ai/abc>; rel=\"enclosure\"".to_owned(),
    );
    let gateway = MockGateway::new(vec![
        GatewayResponse::json(202, json!({ "id": "abc", "status": "pending" })),
        media,
    ]);
    let context = RequestContext::from_token("sk_test");

    let outcome = request_media(
        &gateway,
        GatewayRequest::new("https://gen.pollinations.ai/video/a%20bee", "GET"),
        Some(&context),
        true,
    )
    .unwrap();
    match outcome {
        MediaRequestOutcome::Job(job) => assert_eq!(job["id"], "abc"),
        MediaRequestOutcome::Response(_) => panic!("expected an async job"),
    }

    let link = fetch_media_link(
        &gateway,
        GatewayRequest::new("https://gen.pollinations.ai/video/a%20bee", "GET"),
        Some(&context),
    )
    .unwrap();
    assert_eq!(link.content_type, "video/mp4");
    assert_eq!(link.media_url, "https://media.pollinations.ai/abc");

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].header("authorization"), Some("Bearer sk_test"));
    assert_eq!(requests[0].header("prefer"), Some("respond-async"));
    assert_eq!(requests[1].header("authorization"), Some("Bearer sk_test"));
}

#[test]
fn media_link_reader_requires_an_enclosure_and_defaults_content_type() {
    let mut response = GatewayResponse::new(200, b"bytes".to_vec());
    assert_eq!(
        read_media_link(&response).unwrap_err().message(),
        "Media generation returned no public file URL"
    );

    response.headers.insert(
        "Link".to_owned(),
        "<https://media.pollinations.ai/abc>; rel=\"enclosure\"".to_owned(),
    );
    let link = read_media_link(&response).unwrap();
    assert_eq!(link.content_type, "application/octet-stream");
    assert_eq!(link.media_url, "https://media.pollinations.ai/abc");

    response.headers.insert(
        "Link".to_owned(),
        "<https://media.pollinations.ai/abc>; rel=\"other\"".to_owned(),
    );
    assert!(read_media_link(&response).is_err());
}
