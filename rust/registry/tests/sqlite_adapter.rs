#![cfg(feature = "sqlite")]

use pollinations_registry as registry;
use registry::{
    key_allows_model_permissions, resolve_model_permissions, to_model_permissions,
    CommunityEndpointVisibility, CommunityListing, CommunityModelParts, CommunityUser,
    PermissionContext, SafetyFeature, SqlitePermissionStore,
};
use serde_json::json;

fn payload() -> String {
    json!({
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
    .to_string()
}

fn user() -> CommunityUser {
    CommunityUser {
        id: "owner-1".to_string(),
        github_username: Some("Alice".to_string()),
        banned: false,
        ban_expires: None,
    }
}

fn listing(visibility: CommunityEndpointVisibility) -> CommunityListing {
    CommunityListing {
        id: "listing-1".to_string(),
        owner_user_id: "owner-1".to_string(),
        name: "vision".to_string(),
        title: "Vision".to_string(),
        description: Some("Local test listing".to_string()),
        endpoint_type: "proxy".to_string(),
        base_url: "https://owner.example".to_string(),
        upstream_model: "vision-upstream".to_string(),
        required_safety_features: vec![SafetyFeature::Privacy],
        payload: payload(),
        visibility,
        pending_payload: None,
        pending_visibility: None,
        pending_at: None,
        hidden_at: None,
        hidden_reason: None,
        hidden_by: None,
        created_at: 1,
        updated_at: 1,
    }
}

async fn store_with_listing(visibility: CommunityEndpointVisibility) -> SqlitePermissionStore {
    let store = SqlitePermissionStore::connect_local().await.unwrap();
    store.initialize_local_schema().await.unwrap();
    store.upsert_user(&user()).await.unwrap();
    store.upsert_listing(&listing(visibility)).await.unwrap();
    store
}

fn parts(owner: &str) -> Vec<CommunityModelParts> {
    vec![CommunityModelParts {
        owner_github_username: owner.to_string(),
        model_name: "vision".to_string(),
    }]
}

fn context<'a>(owner: Option<&'a str>) -> PermissionContext<'a> {
    PermissionContext {
        owner_user_id: owner,
        now_ms: 0,
    }
}

#[tokio::test]
async fn local_schema_and_listing_roundtrip_are_idempotent() {
    let store = SqlitePermissionStore::connect_local().await.unwrap();
    assert!(store.upsert_user(&user()).await.is_err());
    assert!(store.community_endpoint_rows(&[]).await.unwrap().is_empty());
    store.initialize_local_schema().await.unwrap();
    store.initialize_local_schema().await.unwrap();
    store.upsert_user(&user()).await.unwrap();

    let original = listing(CommunityEndpointVisibility::Public);
    store.upsert_listing(&original).await.unwrap();
    assert_eq!(
        store.get_listing("listing-1").await.unwrap(),
        Some(original.clone())
    );

    let mut updated = original;
    updated.title = "Updated vision".to_string();
    updated.visibility = CommunityEndpointVisibility::Private;
    updated.pending_visibility = Some(CommunityEndpointVisibility::Public);
    updated.pending_at = Some(1_000);
    updated.updated_at = 2;
    store.upsert_listing(&updated).await.unwrap();
    assert_eq!(store.get_listing("listing-1").await.unwrap(), Some(updated));
    assert!(store.get_listing("missing").await.unwrap().is_none());
}

#[tokio::test]
async fn sqlite_snapshot_feeds_existing_permission_contract() {
    let store = store_with_listing(CommunityEndpointVisibility::Public).await;
    let snapshot = store.snapshot(&parts("Alice")).await.unwrap();
    assert_eq!(snapshot.rows().len(), 1);
    assert_eq!(snapshot.rows()[0].owner_github_username, "Alice");

    let registry = registry::bundled_registry();
    let values = vec!["community/Alice/vision".to_string()];
    assert_eq!(
        to_model_permissions(&registry, &snapshot, &values, context(None)).unwrap(),
        vec!["community/Alice/vision"]
    );
    let resolved =
        resolve_model_permissions(&registry, &snapshot, &values, true, context(None)).unwrap();
    assert_eq!(
        resolved["community/Alice/vision"]
            .as_ref()
            .unwrap()
            .category,
        registry::Category::Image
    );
    let image = vec!["image".to_string()];
    let text = vec!["text".to_string()];
    assert!(key_allows_model_permissions(
        &registry,
        &snapshot,
        Some(&image),
        &values,
        true,
        context(None),
    )
    .unwrap());
    assert!(!key_allows_model_permissions(
        &registry,
        &snapshot,
        Some(&text),
        &values,
        true,
        context(None),
    )
    .unwrap());

    let private = store_with_listing(CommunityEndpointVisibility::Private).await;
    let private_snapshot = private.snapshot(&parts("Alice")).await.unwrap();
    assert!(to_model_permissions(&registry, &private_snapshot, &values, context(None)).is_err());
    assert!(to_model_permissions(
        &registry,
        &private_snapshot,
        &values,
        context(Some("owner-1")),
    )
    .is_ok());

    let mut banned_user = user();
    banned_user.banned = true;
    private.upsert_user(&banned_user).await.unwrap();
    let banned_snapshot = private.snapshot(&parts("Alice")).await.unwrap();
    assert!(to_model_permissions(
        &registry,
        &banned_snapshot,
        &values,
        context(Some("owner-1"))
    )
    .is_err());
}
