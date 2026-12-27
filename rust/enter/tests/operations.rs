use std::sync::Arc;

use axum::{
    body::Body,
    http::{header, HeaderMap, Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use pollinations_enter::{
    adapters::{ModelRegistryAdapter, PersistenceAdapter, RateLimitAdapter},
    mock::{MockAuth, MockBilling, MockPersistence, MockStore},
    model::{
        empty_earnings_row, empty_quest, empty_reward, empty_usage_record, Account, ApiKey,
        ModelRegistryEntry,
    },
    operations::{MockCodeAgent, MockRateLimit, MockSiteDeployment},
    router,
    shared::domain::ApiKeyType,
    AppState,
};
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestContext {
    app: Router,
    code_agent: Arc<MockCodeAgent>,
    sites: Arc<MockSiteDeployment>,
}

impl TestContext {
    fn new() -> Self {
        let store = MockStore::shared();
        {
            let mut mock = store.lock().unwrap();
            let mut account = Account::new("user-1");
            account.github_id = Some(42);
            account.github_username = Some("octocat".to_owned());
            account.community_endpoints_allowed = true;
            mock.insert_account(account);
            let mut key = ApiKey::new("key-1", "user-1", "sk_test", ApiKeyType::Secret);
            key.account_permissions = Some(vec![
                pollinations_enter::shared::sdk::account::AccountPermission::Profile,
                pollinations_enter::shared::sdk::account::AccountPermission::Usage,
                pollinations_enter::shared::sdk::account::AccountPermission::Keys,
                pollinations_enter::shared::sdk::account::AccountPermission::Machines,
            ]);
            mock.insert_api_key(key);
            mock.add_session("sess_owner", "user-1");
        }
        let code_agent = Arc::new(MockCodeAgent::new());
        let sites = Arc::new(MockSiteDeployment::new());
        let state = AppState::new(
            Arc::new(MockAuth::new(store.clone())),
            Arc::new(MockBilling::new(store.clone())),
            Arc::new(MockPersistence::new(store.clone())),
        )
        .with_code_agent(code_agent.clone())
        .with_site_deployment(sites.clone());
        Self {
            app: router(state),
            code_agent,
            sites,
        }
    }
}

async fn call(
    app: &Router,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, "Bearer sk_test");
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let request = builder
        .body(Body::from(
            body.map(|value| value.to_string()).unwrap_or_default(),
        ))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, headers, value)
}

#[tokio::test]
async fn code_agent_lifecycle_deploys_syncs_and_deletes_locally() {
    let context = TestContext::new();
    let (status, _, created) = call(
        &context.app,
        Method::POST,
        "/api/account/agents",
        Some(json!({
            "type": "code_agent",
            "repository": "https://github.com/octocat/helper",
            "visibility": "private",
            "requiredSafetyFeatures": ["privacy"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["type"], "code_agent");
    assert_eq!(created["name"], "helper");
    assert_eq!(created["model"], "community/octocat/helper");
    assert_eq!(created["repository"], "https://github.com/octocat/helper");
    assert_eq!(created["deployedCommitSha"].as_str().unwrap().len(), 40);
    assert!(created.get("source").is_none());
    let id = created["id"].as_str().unwrap().to_owned();
    assert!(context.code_agent.deployment(&id).is_some());

    let uri = format!("/api/account/agents/{id}/sync");
    let (status, _, synced) = call(&context.app, Method::POST, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{synced}");
    assert_eq!(synced["updated"], true);
    assert_eq!(synced["deployedCommitSha"], created["deployedCommitSha"]);
    let (status, headers, _) = call(&context.app, Method::POST, &uri, None).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.get(header::RETRY_AFTER).is_some());

    let (status, _, updated) = call(
        &context.app,
        Method::PATCH,
        &format!("/api/account/agents/{id}"),
        Some(json!({ "visibility": "unlisted", "requiredSafetyFeatures": ["secrets"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["visibility"], "unlisted");
    assert_eq!(updated["requiredSafetyFeatures"], json!(["secrets"]));

    let (status, _, deleted) = call(
        &context.app,
        Method::DELETE,
        &format!("/api/account/agents/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{deleted}");
    assert!(context.code_agent.deployment(&id).is_none());
    let (status, _, _) = call(
        &context.app,
        Method::GET,
        &format!("/api/account/agents/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn site_upload_publish_and_delete_use_the_local_deployment_adapter() {
    let context = TestContext::new();
    let (status, _, session) = call(
        &context.app,
        Method::POST,
        "/api/account/sites/my-site/upload",
        Some(json!({
            "manifest": {
                "/index.html": { "hash": "0123456789abcdef0123456789abcdef", "size": 13 }
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert!(session["jwt"].as_str().is_some());
    assert!(session["uploadUrl"].as_str().is_some());

    let (status, _, published) = call(
        &context.app,
        Method::PUT,
        "/api/account/sites/my-site",
        Some(json!({
            "files": [{ "file": "index.html", "data": "<h1>Hello</h1>" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{published}");
    assert!(!published["publishedAt"].is_null());
    assert!(context.sites.is_published("user-1", "my-site"));
    assert_eq!(context.sites.files("user-1", "my-site").len(), 1);

    let (status, _, deleted) = call(
        &context.app,
        Method::DELETE,
        "/api/account/sites/my-site",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{deleted}");
    assert!(!context.sites.is_published("user-1", "my-site"));
    let (_, _, sites) = call(&context.app, Method::GET, "/api/account/sites", None).await;
    assert_eq!(sites["data"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn app_directory_write_routes_are_account_scoped() {
    let context = TestContext::new();
    let (status, _, created) = call(
        &context.app,
        Method::POST,
        "/api/account/apps",
        Some(json!({
            "name": "Mine",
            "description": "A local app",
            "webUrl": "https://mine.example",
            "platforms": ["web"],
            "byop": true,
            "requests24h": 4
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["name"], "Mine");

    let (status, _, updated) = call(
        &context.app,
        Method::PATCH,
        "/api/account/apps/Mine",
        Some(json!({ "description": "Updated", "requests24h": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["description"], "Updated");
    assert!(updated["requests24h"].is_null());

    let (_, _, apps) = call(&context.app, Method::GET, "/api/account/apps", None).await;
    assert_eq!(apps["apps"].as_array().unwrap().len(), 1);
    let (status, _, _) = call(&context.app, Method::DELETE, "/api/account/apps/Mine", None).await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, apps) = call(&context.app, Method::GET, "/api/account/apps", None).await;
    assert_eq!(apps["apps"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn persistence_registry_and_rate_limit_mocks_cover_local_boundaries() {
    let store = MockStore::shared();
    let persistence = MockPersistence::new(store.clone());
    persistence.save_account(Account::new("user-1")).unwrap();
    assert!(persistence.get_account("user-1").unwrap().is_some());
    persistence
        .record_usage("user-1", empty_usage_record())
        .unwrap();
    persistence
        .record_earnings("user-1", empty_earnings_row())
        .unwrap();
    persistence
        .save_quest_card("user-1", empty_quest())
        .unwrap();
    persistence.save_reward("user-1", empty_reward()).unwrap();

    let registry = pollinations_enter::operations::MockModelRegistry::with_models(vec![
        ModelRegistryEntry::new("allowed-model"),
    ]);
    assert!(registry
        .is_model_allowed("allowed-model", "user-1")
        .unwrap());
    assert!(!registry
        .is_model_allowed("missing-model", "user-1")
        .unwrap());

    let limiter = MockRateLimit::new();
    assert!(limiter.check_rate_limit("key", 1, 30, 100).unwrap().allowed);
    let limited = limiter.check_rate_limit("key", 1, 30, 101).unwrap();
    assert!(!limited.allowed);
    assert_eq!(limited.retry_after, 29);
    assert!(limiter.check_rate_limit("key", 1, 30, 131).unwrap().allowed);

    // Keep the store alive through all adapter calls above.
    drop(store);
}
