use indexmap::IndexMap;
use pollinations_registry as registry;
use registry::{
    build_server_entry, caller_rates, community_model_id, effective_community_endpoint_visibility,
    filter_known_model_permissions, get_mcp_pricing_info, get_mcp_server_definition,
    is_user_banned, key_allows_model_permissions, mcp_server_ids, mcp_servers, mcp_user_id,
    mcp_user_id_from_api_key, mcp_user_id_with, merge_fallbacks, parse_community_model_id,
    pending_community_endpoint_change_is_ready, per_second, resolve_model_permissions,
    sandbox_template, sandbox_templates, sign_in_app_with_auth, to_model_permissions, Category,
    CommunityEndpointRow, CommunityEndpointVisibility, CommunityModelParts, FallbackDefinition,
    FallbackMap, McpApiKey, McpAuthResolver, ModelDefinition, PermissionContext, PermissionStore,
    RateSheet, SandboxProvider, SandboxSize, COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
};
use rust_decimal::Decimal;
use serde_json::json;
use std::cell::RefCell;
use std::str::FromStr;

fn d(value: &str) -> Decimal {
    Decimal::from_str(value).unwrap()
}

fn context<'a>(owner: Option<&'a str>, now_ms: i64) -> PermissionContext<'a> {
    PermissionContext {
        owner_user_id: owner,
        now_ms,
    }
}

#[test]
fn mcp_catalog_pricing_identity_and_server_cards_match() {
    assert_eq!(mcp_servers().len(), 15);
    assert_eq!(
        mcp_server_ids(),
        vec![
            "pollinations",
            "ask-jev",
            "ffmpeg",
            "exa",
            "composio",
            "computer",
            "machines",
            "calculators",
            "network",
            "packages",
            "news",
            "research",
            "pollinations-code",
            "repo",
            "visuals",
        ]
    );
    let ffmpeg = get_mcp_server_definition("ffmpeg").unwrap();
    assert_eq!(
        ffmpeg.pricing.rates[0].unit_cost,
        d("0.000007780000000000002")
    );
    assert_eq!(
        registry::FFMPEG_MCP_PRICE_PER_SECOND,
        ffmpeg.pricing.rates[0].unit_cost
    );
    assert_eq!(get_mcp_pricing_info(ffmpeg).rates[0].price, "0.00000778");
    let computer = get_mcp_server_definition("computer").unwrap();
    assert_eq!(computer.price_multiplier, d("0.33333333333333337"));
    assert_eq!(get_mcp_pricing_info(computer).rates[0].price, "0.0002");
    assert!(get_mcp_server_definition("missing").is_none());

    assert_eq!(mcp_user_id("user", Some("app"), None), "user:app:app");
    assert_eq!(
        mcp_user_id("user", Some("app"), Some("agent")),
        "user:agent:agent"
    );
    assert_eq!(mcp_user_id("user", None, None), "user");
    assert_eq!(
        mcp_user_id("user", Some("jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0"), None),
        "user"
    );
    assert_eq!(
        mcp_user_id_with("user", Some("agent"), || panic!("must not resolve app")),
        "user:agent:agent"
    );
    assert_eq!(
        mcp_user_id_with("user", None, || Some("app".to_string())),
        "user:app:app"
    );

    let composio = get_mcp_server_definition("composio").unwrap();
    let entry = build_server_entry(composio, "1.2.3", None);
    assert_eq!(entry.name, "io.github.pollinations/composio");
    assert_eq!(entry.version, "1.2.3");
    assert_eq!(
        entry.description,
        "Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio."
    );
    assert_eq!(
        entry.website_url,
        "https://gen.pollinations.ai/docs/tag/mcp-servers"
    );
    assert_eq!(
        entry.remotes[0].url,
        "https://gen.pollinations.ai/mcp/composio"
    );
    assert_eq!(entry.remotes[0].headers[0].value, "Bearer {api_key}");
    assert!(entry.remotes[0].headers[0].variables["api_key"].is_secret);
    let custom = build_server_entry(composio, "1", Some("https://example.test"));
    assert_eq!(
        custom.website_url,
        "https://example.test/docs/tag/mcp-servers"
    );
}

#[test]
fn sandbox_templates_and_decimal_rates_match() {
    assert_eq!(sandbox_templates().len(), 5);
    assert_eq!(
        sandbox_template(Some("pollinations-azure-xl"))
            .unwrap()
            .memory_mb,
        16384
    );
    assert!(sandbox_template(None).is_none());
    assert!(sandbox_template(Some("missing")).is_none());

    let e2b = caller_rates(SandboxProvider::E2b);
    assert_eq!(e2b.vcpu_second, d("0.0000035"));
    assert_eq!(e2b.gib_second, d("0.000001125"));
    let azure = caller_rates(SandboxProvider::Azure);
    assert_eq!(azure.vcpu_second, d("0.000006"));
    assert_eq!(azure.gib_second, d("0.00000075"));
    let size = SandboxSize {
        cpu_count: 2,
        memory_mb: 2048,
    };
    assert_eq!(per_second(&e2b, &size), d("0.00000925"));
    assert_eq!(per_second(&azure, &size), d("0.0000135"));
}

fn parent_definition() -> ModelDefinition {
    ModelDefinition {
        aliases: vec!["parent-alias".to_string()],
        provider: "parent-provider".to_string(),
        publisher: "Parent".to_string(),
        category: Category::Text,
        title: "Parent".to_string(),
        cost: RateSheet::from_pairs(vec![(registry::UsageType::PromptTextTokens, d("0.000001"))]),
        cost_variants: IndexMap::from([
            (
                "medium".to_string(),
                RateSheet::from_pairs(vec![(registry::UsageType::CompletionImageTokens, d("0.2"))]),
            ),
            (
                "high".to_string(),
                RateSheet::from_pairs(vec![(registry::UsageType::CompletionImageTokens, d("0.3"))]),
            ),
        ]),
        fallbacks: vec!["existing".to_string()],
        price_multiplier: d("1"),
        paid_only: false,
        groups: vec!["text".to_string()],
        ..Default::default()
    }
}

#[test]
fn fallback_merge_preserves_order_inheritance_and_route_flags() {
    let parent = parent_definition();
    let base = vec![("parent".to_string(), parent)];
    let mut overrides = FallbackDefinition::default();
    overrides.extra = IndexMap::from([
        ("provider".to_string(), json!("route-provider")),
        ("paidOnly".to_string(), json!(true)),
        ("title".to_string(), json!("Route")),
        ("aliases".to_string(), json!(["not-inherited"])),
        ("fallbacks".to_string(), json!(["not-inherited"])),
        ("hidden".to_string(), json!(false)),
        ("fallbackOnly".to_string(), json!(false)),
    ]);
    overrides.cost_variants = Some(IndexMap::from([
        (
            "medium".to_string(),
            RateSheet::from_pairs(vec![(
                registry::UsageType::CompletionImageTokens,
                d("0.25"),
            )]),
        ),
        (
            "high".to_string(),
            RateSheet::from_pairs(vec![(
                registry::UsageType::CompletionImageTokens,
                d("0.35"),
            )]),
        ),
    ]));
    let fallbacks = FallbackMap::from([(
        "parent".to_string(),
        IndexMap::from([("parent:route".to_string(), overrides)]),
    )]);
    let merged = merge_fallbacks(&base, &fallbacks).unwrap();
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].0, "parent");
    assert_eq!(merged[0].1.fallbacks, vec!["parent:route", "existing"]);
    assert_eq!(merged[1].0, "parent:route");
    let route = &merged[1].1;
    assert_eq!(route.provider, "route-provider");
    assert_eq!(route.title, "Route");
    assert!(route.paid_only);
    assert!(route.aliases.is_empty());
    assert!(route.fallbacks.is_empty());
    assert_eq!(route.hidden, Some(true));
    assert_eq!(route.fallback_only, Some(true));
    assert_eq!(route.groups, vec!["text"]);
    assert_eq!(
        route
            .cost_variants
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec!["medium", "high"]
    );
    assert_eq!(
        route.cost_variants["medium"].completion_image_tokens,
        Some(d("0.25"))
    );

    let patch: FallbackDefinition = serde_json::from_str(
        r#"{"costVariants":{"medium":{"completionImageTokens":0.2},"high":{"completionImageTokens":0.3}}}"#,
    )
    .unwrap();
    assert_eq!(
        patch
            .cost_variants
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec!["medium", "high"]
    );
}

struct MockStore {
    rows: Vec<CommunityEndpointRow>,
    calls: RefCell<usize>,
}

impl MockStore {
    fn new(rows: Vec<CommunityEndpointRow>) -> Self {
        Self {
            rows,
            calls: RefCell::new(0),
        }
    }
}

impl PermissionStore for MockStore {
    fn community_endpoint_rows(
        &self,
        ids: &[CommunityModelParts],
    ) -> Result<Vec<CommunityEndpointRow>, String> {
        *self.calls.borrow_mut() += ids.len();
        Ok(self.rows.clone())
    }
}

fn community_row(visibility: CommunityEndpointVisibility) -> CommunityEndpointRow {
    let payload = json!({
        "bearerTokenCiphertext": "dummy-test-value",
        "api": null,
        "paidOnly": false,
        "modality": "image",
        "imagePricing": "request",
        "inputModalities": ["text", "image"],
        "perUserRpm": null,
        "fallbacks": [],
        "prices": {}
    })
    .to_string();
    CommunityEndpointRow {
        owner_github_username: "alice".to_string(),
        owner_user_id: "owner-1".to_string(),
        name: "vision".to_string(),
        endpoint_type: "proxy".to_string(),
        payload: Some(payload),
        visibility,
        pending_visibility: None,
        pending_at: None,
        banned: false,
        ban_expires: None,
    }
}

#[test]
fn permission_adapter_resolves_community_models_without_database_access() {
    let registry = registry::bundled_registry();
    let store = MockStore::new(vec![community_row(CommunityEndpointVisibility::Public)]);
    let values = vec!["community/alice/vision".to_string()];
    let permissions = to_model_permissions(&registry, &store, &values, context(None, 0)).unwrap();
    assert_eq!(permissions, vec!["community/alice/vision"]);
    assert_eq!(*store.calls.borrow(), 1);

    let resolved =
        resolve_model_permissions(&registry, &store, &values, true, context(None, 0)).unwrap();
    let model = resolved["community/alice/vision"].as_ref().unwrap();
    assert_eq!(model.category, Category::Image);
    assert_eq!(model.aliases, vec!["alice/vision"]);
    assert_eq!(
        community_model_id("alice", "vision"),
        "community/alice/vision"
    );
    assert_eq!(
        parse_community_model_id("community/alice/vision").unwrap(),
        CommunityModelParts {
            owner_github_username: "alice".to_string(),
            model_name: "vision".to_string(),
        }
    );

    let image = vec!["image".to_string()];
    let text = vec!["text".to_string()];
    let legacy = vec!["alice/vision".to_string()];
    assert!(key_allows_model_permissions(
        &registry,
        &store,
        Some(&image),
        &values,
        true,
        context(None, 0)
    )
    .unwrap());
    assert!(!key_allows_model_permissions(
        &registry,
        &store,
        Some(&text),
        &values,
        true,
        context(None, 0)
    )
    .unwrap());
    assert!(key_allows_model_permissions(
        &registry,
        &store,
        Some(&legacy),
        &values,
        true,
        context(None, 0)
    )
    .unwrap());
}

#[test]
fn permission_adapter_enforces_strict_lenient_visibility_and_bans() {
    let registry = registry::bundled_registry();
    let missing = vec!["community/alice/missing".to_string()];
    let empty = MockStore::new(vec![]);
    assert!(to_model_permissions(&registry, &empty, &missing, context(None, 0)).is_err());
    assert!(
        filter_known_model_permissions(&registry, &empty, &missing, context(None, 0))
            .unwrap()
            .is_empty()
    );

    let private = MockStore::new(vec![community_row(CommunityEndpointVisibility::Private)]);
    let values = vec!["community/alice/vision".to_string()];
    assert!(
        to_model_permissions(&registry, &private, &values, context(Some("owner-1"), 0)).is_ok()
    );
    assert!(to_model_permissions(&registry, &private, &values, context(None, 0)).is_err());

    assert!(is_user_banned(true, None, 100));
    assert!(is_user_banned(true, Some(101), 100));
    assert!(!is_user_banned(true, Some(100), 100));
    assert!(!pending_community_endpoint_change_is_ready(
        Some(1_000),
        1_000 + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1
    ));
    assert!(pending_community_endpoint_change_is_ready(
        Some(1_000),
        1_000 + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS
    ));
    assert_eq!(
        effective_community_endpoint_visibility(
            CommunityEndpointVisibility::Private,
            Some(CommunityEndpointVisibility::Public),
            Some(1_000),
            1_000 + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
        ),
        CommunityEndpointVisibility::Public
    );
}

#[test]
fn invalid_proxy_payload_falls_back_to_text_category() {
    let registry = registry::bundled_registry();
    let mut row = community_row(CommunityEndpointVisibility::Public);
    let mut payload: serde_json::Value =
        serde_json::from_str(row.payload.as_deref().unwrap()).unwrap();
    payload["advertised"] = json!({ "unknown": true });
    row.payload = Some(payload.to_string());
    let store = MockStore::new(vec![row]);
    let values = vec!["community/alice/vision".to_string()];
    let resolved =
        resolve_model_permissions(&registry, &store, &values, true, context(None, 0)).unwrap();
    assert_eq!(
        resolved["community/alice/vision"]
            .as_ref()
            .unwrap()
            .category,
        Category::Text
    );
}

struct MockAuth {
    host: Option<String>,
    calls: RefCell<usize>,
}

impl MockAuth {
    fn new(host: Option<&str>) -> Self {
        Self {
            host: host.map(str::to_string),
            calls: RefCell::new(0),
        }
    }
}

impl McpAuthResolver for MockAuth {
    fn redirect_host(&self, _origin: Option<&serde_json::Value>) -> Option<String> {
        *self.calls.borrow_mut() += 1;
        self.host.clone()
    }
}

fn api_key(metadata: serde_json::Value) -> McpApiKey {
    let metadata = metadata
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    McpApiKey {
        byop_client_key_id: None,
        metadata,
    }
}

#[test]
fn mcp_auth_redirect_resolution_is_injected_and_mockable() {
    let auth = MockAuth::new(Some("redirect.example"));
    let direct = api_key(json!({
        "signInApp": "metadata-app",
        "originAppKeyId": "origin-app",
        "createdVia": "redirect-auth",
        "redirectOrigin": "https://redirect.example/cb"
    }));
    assert_eq!(
        sign_in_app_with_auth(&direct, &auth),
        Some("metadata-app".to_string())
    );
    assert_eq!(*auth.calls.borrow(), 0);

    let redirect = api_key(json!({
        "createdVia": "redirect-auth",
        "redirectOrigin": "https://redirect.example/cb"
    }));
    assert_eq!(
        sign_in_app_with_auth(&redirect, &auth),
        Some("redirect.example".to_string())
    );
    assert_eq!(*auth.calls.borrow(), 1);

    let missing = api_key(json!({ "createdVia": "redirect-auth" }));
    let no_host = MockAuth::new(None);
    assert_eq!(
        sign_in_app_with_auth(&missing, &no_host),
        Some("@device".to_string())
    );

    let owner = api_key(json!({ "signInApp": "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0" }));
    assert_eq!(sign_in_app_with_auth(&owner, &auth), None);
    let byop = McpApiKey {
        byop_client_key_id: Some("byop-app".to_string()),
        metadata: Default::default(),
    };
    assert_eq!(
        sign_in_app_with_auth(&byop, &auth),
        Some("byop-app".to_string())
    );

    assert_eq!(
        mcp_user_id_from_api_key("user", &redirect, Some("agent"), &auth),
        "user:agent:agent"
    );
    assert_eq!(*auth.calls.borrow(), 1);
    assert_eq!(
        mcp_user_id_from_api_key("user", &redirect, None, &auth),
        "user:app:redirect.example"
    );
}
