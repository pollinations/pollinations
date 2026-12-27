use std::collections::BTreeMap;

use crate::shared::{
    auth::{is_prepaid_key, sign_in_app},
    billing::{RewardRecord, RewardSnapshot},
    domain::ApiKeyType,
    sdk::account::{
        AccountPermission, AccountProfile, AccountQuestReward, AccountQuestState,
        AccountQuestStatus, AccountQuestsResponse, CreateKeyOptions, CreateKeyType,
        DailyUsageOptions, DailyUsageRecord, DailyUsageResponse, DeveloperEarningsResponse,
        DeveloperEarningsRow, DeveloperEarningsSource, EarningsOptions, UsageFormat, UsageOptions,
        UsageRecord, UsageResponse,
    },
    Field, JsonObject,
};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json,
};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{json, Value};
use url::form_urlencoded;
use uuid::Uuid;

use crate::{
    model::{
        decimal_from_f64, decimal_to_f64, format_timestamp, get_available_balance, key_start,
        now_unix, parse_timestamp, ApiKey, DailyUsageQuery, DailyUsageRequest, EarningsQuery,
        EarningsRequest, EarningsTransactionResponse, EarningsTransactionsQuery,
        EarningsTransactionsRequest, Principal, UpdateKeyOptions, UsageQuery, UsageRequest,
        UNPAID_REQUESTS_AT_ONCE,
    },
    AppState, Error,
};

pub(crate) fn json_response<T: Serialize>(value: T) -> Response {
    (StatusCode::OK, Json(value)).into_response()
}

fn request_token(headers: &HeaderMap, uri: Option<&Uri>) -> Option<String> {
    if let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
    {
        return Some(token.to_owned());
    }
    let query = uri?.query()?;
    form_urlencoded::parse(query.as_bytes())
        .find(|(name, _)| name == "key")
        .map(|(_, value)| value.into_owned())
}

pub(crate) fn authenticate(
    state: &AppState,
    headers: &HeaderMap,
    uri: Option<&Uri>,
) -> Result<Principal, Error> {
    let token = request_token(headers, uri);
    state
        .auth
        .authenticate(token.as_deref())?
        .ok_or_else(|| Error::unauthorized("authentication required"))
}

fn permission_name(permission: AccountPermission) -> &'static str {
    match permission {
        AccountPermission::Profile => "profile",
        AccountPermission::Usage => "usage",
        AccountPermission::Keys => "keys",
        AccountPermission::Machines => "machines",
    }
}

fn has_permission(principal: &Principal, permission: AccountPermission) -> bool {
    match &principal.api_key {
        None => true,
        Some(key) => key
            .account_permissions
            .as_ref()
            .is_some_and(|permissions| permissions.contains(&permission)),
    }
}

pub(crate) fn require_permission(
    principal: &Principal,
    permission: AccountPermission,
) -> Result<(), Error> {
    if has_permission(principal, permission) {
        Ok(())
    } else {
        Err(Error::forbidden(format!(
            "account:{} permission required",
            permission_name(permission)
        )))
    }
}

fn require_api_key(principal: &Principal) -> Result<&ApiKey, Error> {
    principal
        .api_key
        .as_ref()
        .ok_or_else(|| Error::unauthorized("API key required"))
}

fn require_dashboard(principal: &Principal) -> Result<(), Error> {
    if principal.api_key.is_some() {
        Err(Error::forbidden("a dashboard session is required"))
    } else {
        Ok(())
    }
}

fn nullable(value: Option<String>) -> Field<String> {
    match value {
        Some(value) => Field::Value(value),
        None => Field::Null,
    }
}

pub async fn profile(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    let include_pii = has_permission(&principal, AccountPermission::Profile);
    let account = &principal.account;
    let response = AccountProfile {
        github_username: nullable(account.github_username.clone()),
        image: nullable(account.image.clone()),
        name: if include_pii {
            nullable(account.name.clone())
        } else {
            Field::Undefined
        },
        email: if include_pii {
            nullable(account.email.clone())
        } else {
            Field::Undefined
        },
        community_endpoints_allowed: account.community_endpoints_allowed,
        discord_available: account.discord_available,
    };
    Ok(json_response(response))
}

pub async fn balance(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    let key_budget = principal.api_key.as_ref().and_then(|key| key.pollen_budget);
    let can_view_account = has_permission(&principal, AccountPermission::Usage);

    if key_budget.is_none() {
        if principal.agent_run {
            return Err(Error::forbidden(
                "agent runs cannot read the account balance; use a key with a budget",
            ));
        }
        if !can_view_account {
            return Err(Error::forbidden("account:usage permission required"));
        }
    }

    let mut account_total = Decimal::ZERO;
    let mut account_balance = None;
    if can_view_account {
        let balances = state.billing.get_user_balance(&principal.account.id)?;
        let bought_pack = state.billing.has_bought_pack(&principal.account.id)?;
        account_total = get_available_balance(&balances, false);
        let restricted = balances.is_quest_restricted();
        let tier = if restricted {
            Decimal::ZERO
        } else {
            balances.tier_balance.max(Decimal::ZERO)
        };
        let paid = balances.pack_balance.max(Decimal::ZERO);
        let mut detail = json!({
            "total": decimal_to_f64(account_total),
            "tier": decimal_to_f64(tier),
            "paid": decimal_to_f64(paid),
        });
        if restricted {
            detail["heldTier"] = json!(decimal_to_f64(balances.tier_balance.max(Decimal::ZERO)));
            detail["questPollenRestricted"] = json!(true);
        }
        if !bought_pack {
            detail["requestLimit"] = json!(UNPAID_REQUESTS_AT_ONCE);
        }
        account_balance = Some(detail);
    }

    let balance = key_budget.unwrap_or(account_total);
    let mut body = json!({ "balance": decimal_to_f64(balance) });
    if let Some(detail) = account_balance {
        body["accountBalance"] = detail;
    }
    Ok(json_response(body))
}

fn key_type_name(key_type: ApiKeyType) -> &'static str {
    match key_type {
        ApiKeyType::Secret => "secret",
        ApiKeyType::Publishable => "publishable",
    }
}

fn key_prefix(key_type: ApiKeyType) -> &'static str {
    match key_type {
        ApiKeyType::Secret => "sk",
        ApiKeyType::Publishable => "pk",
    }
}

fn permission_strings(permissions: &Option<Vec<AccountPermission>>) -> Option<Vec<String>> {
    permissions.as_ref().map(|permissions| {
        permissions
            .iter()
            .map(|permission| permission_name(*permission).to_owned())
            .collect()
    })
}

fn permissions_object(key: &ApiKey) -> Value {
    json!({
        "models": key.allowed_models.clone(),
        "account": permission_strings(&key.account_permissions),
    })
}

fn public_metadata(key: &ApiKey) -> Value {
    let mut metadata = key.metadata.clone();
    for name in [
        "key",
        "secret",
        "plaintextKey",
        "accessToken",
        "refreshToken",
        "idToken",
    ] {
        metadata.remove(name);
    }
    Value::Object(metadata)
}

fn public_start(key: &ApiKey) -> Option<String> {
    key.start
        .clone()
        .filter(|start| key.secret.as_deref() != Some(start.as_str()))
}

fn key_json(key: &ApiKey) -> Value {
    let permissions = if key.allowed_models.is_none() && key.account_permissions.is_none() {
        Value::Null
    } else {
        permissions_object(key)
    };
    json!({
        "id": key.id.clone(),
        "name": key.name.clone(),
        "start": public_start(key),
        "prefix": key_prefix(key.key_type),
        "createdAt": format_timestamp(key.created_at),
        "expiresAt": key.expires_at.map(format_timestamp),
        "lastRequest": key.last_request.map(format_timestamp),
        "permissions": permissions,
        "metadata": public_metadata(key),
        "pollenBalance": key.pollen_budget.map(decimal_to_f64),
        "questPollenOnly": key.quest_pollen_only,
        "enabled": key.enabled,
    })
}

fn created_key_json(key: &ApiKey, secret: &str) -> Value {
    let mut value = key_json(key);
    if let Some(object) = value.as_object_mut() {
        object.insert("key".to_owned(), json!(secret));
        object.insert("type".to_owned(), json!(key_type_name(key.key_type)));
        let budget = object.remove("pollenBalance").unwrap_or(Value::Null);
        object.insert("pollenBudget".to_owned(), budget);
    }
    value
}

fn key_info_json(principal: &Principal, key: &ApiKey) -> Value {
    let expires_in = key
        .expires_at
        .map(|expires_at| (expires_at - now_unix()).max(0));
    let byop_app = key.byop_client_key_id.as_ref().map(|id| {
        json!({
            "clientKeyId": id,
            "name": key.byop_client_name,
            "appUser": key.byop_client_user_id,
        })
    });
    let user_id = if is_prepaid_key(Some(&key.metadata)) {
        Value::Null
    } else {
        json!(principal.account.id)
    };
    json!({
        "id": key.id.clone(),
        "valid": true,
        "type": "secret",
        "name": key.name.clone(),
        "expiresAt": key.expires_at.map(format_timestamp),
        "expiresIn": expires_in,
        "permissions": permissions_object(key),
        "pollenBudget": key.pollen_budget.map(decimal_to_f64),
        "questPollenOnly": key.quest_pollen_only,
        "userId": user_id,
        "byopApp": byop_app,
        "signInApp": sign_in_app(Some(&key.metadata), key.byop_client_key_id.as_deref()),
    })
}

pub async fn list_keys(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let keys = state.persistence.list_api_keys(&principal.account.id)?;
    Ok(json_response(json!({
        "data": keys.iter().map(key_json).collect::<Vec<_>>()
    })))
}

fn parse_permissions(values: Option<Vec<String>>) -> Result<Option<Vec<AccountPermission>>, Error> {
    values
        .map(|values| {
            values
                .into_iter()
                .map(|value| match value.as_str() {
                    "profile" => Ok(AccountPermission::Profile),
                    "usage" => Ok(AccountPermission::Usage),
                    "keys" => Ok(AccountPermission::Keys),
                    "machines" => Ok(AccountPermission::Machines),
                    _ => Err(Error::bad_request(format!(
                        "invalid account permission: {value}"
                    ))),
                })
                .collect()
        })
        .transpose()
}

fn validate_name(name: &str) -> Result<(), Error> {
    if name.trim().is_empty() || name.chars().count() > 253 {
        Err(Error::bad_request("name must contain 1-253 characters"))
    } else {
        Ok(())
    }
}

pub async fn create_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateKeyOptions>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    let CreateKeyOptions {
        name,
        r#type,
        expires_in,
        allowed_models,
        pollen_budget,
        account_permissions,
        quest_pollen_only,
        redirect_uris,
        earnings_enabled,
    } = input;
    validate_name(&name)?;
    if expires_in == Some(0) {
        return Err(Error::bad_request("expiresIn must be positive"));
    }
    let key_type = match r#type.unwrap_or(CreateKeyType::Secret) {
        CreateKeyType::Secret => ApiKeyType::Secret,
        CreateKeyType::Publishable => ApiKeyType::Publishable,
    };
    if key_type == ApiKeyType::Publishable && pollen_budget.is_some_and(|value| value != 0.0) {
        return Err(Error::bad_request(
            "publishable keys must have a budget of 0",
        ));
    }
    let pollen_budget = match key_type {
        ApiKeyType::Publishable => Some(Decimal::ZERO),
        ApiKeyType::Secret => pollen_budget
            .map(decimal_from_f64)
            .transpose()
            .map_err(Error::bad_request)?,
    };
    let account_permissions = if key_type == ApiKeyType::Publishable {
        None
    } else {
        parse_permissions(account_permissions)?
    };
    let now = now_unix();
    let expires_at = match expires_in {
        Some(seconds) => {
            let seconds =
                i64::try_from(seconds).map_err(|_| Error::bad_request("expiresIn is too large"))?;
            Some(
                now.checked_add(seconds)
                    .ok_or_else(|| Error::bad_request("expiresIn is too large"))?,
            )
        }
        None => None,
    };
    let prefix = key_prefix(key_type);
    let secret = format!("{prefix}_{}", Uuid::new_v4().simple());
    let mut metadata = JsonObject::new();
    metadata.insert("keyType".to_owned(), json!(key_type_name(key_type)));
    metadata.insert(
        "createdVia".to_owned(),
        json!(if principal.api_key.is_some() {
            "api"
        } else {
            "dashboard"
        }),
    );
    if key_type == ApiKeyType::Publishable {
        metadata.insert(
            "earningsEnabled".to_owned(),
            json!(earnings_enabled.unwrap_or(false)),
        );
        if let Some(uris) = redirect_uris {
            metadata.insert("redirectUris".to_owned(), json!(uris));
        }
    }
    let key = ApiKey {
        id: Uuid::new_v4().to_string(),
        user_id: principal.account.id.clone(),
        name: Some(name),
        key_type,
        secret: Some(secret.clone()),
        start: Some(key_start(&secret)),
        created_at: now,
        expires_at,
        last_request: None,
        allowed_models: if key_type == ApiKeyType::Publishable {
            None
        } else {
            allowed_models
        },
        account_permissions,
        pollen_budget,
        quest_pollen_only: quest_pollen_only.unwrap_or(false)
            || principal
                .api_key
                .as_ref()
                .is_some_and(|key| key.quest_pollen_only),
        enabled: true,
        metadata,
        byop_client_key_id: if key_type == ApiKeyType::Secret {
            principal
                .api_key
                .as_ref()
                .and_then(|key| key.byop_client_key_id.clone())
        } else {
            None
        },
        byop_client_name: None,
        byop_client_user_id: None,
    };
    let created = state.persistence.create_api_key(key)?;
    Ok(json_response(created_key_json(&created, &secret)))
}

pub async fn update_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(patch): Json<UpdateKeyOptions>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    if principal.api_key.as_ref().is_some_and(|key| key.id == id) {
        return Err(Error::forbidden(
            "cannot update the API key used to authenticate this request",
        ));
    }
    if let Some(name) = &patch.name {
        validate_name(name)?;
    }
    if let Field::Value(value) = &patch.pollen_budget {
        decimal_from_f64(*value).map_err(Error::bad_request)?;
    }
    if let Field::Value(value) = &patch.expires_at {
        parse_timestamp(value).map_err(Error::bad_request)?;
    }
    let existing = state
        .persistence
        .get_api_key(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("API key not found"))?;
    if existing.key_type == ApiKeyType::Publishable {
        if let Field::Value(value) = &patch.pollen_budget {
            if *value != 0.0 {
                return Err(Error::bad_request(
                    "publishable keys must have a budget of 0",
                ));
            }
        }
    }
    let updated = state
        .persistence
        .update_api_key(&principal.account.id, &id, patch)?
        .ok_or_else(|| Error::not_found("API key not found"))?;
    Ok(json_response(key_json(&updated)))
}

pub async fn delete_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    if principal.api_key.as_ref().is_some_and(|key| key.id == id) {
        return Err(Error::bad_request(
            "cannot revoke the API key used to authenticate this request",
        ));
    }
    if !state
        .persistence
        .delete_api_key(&principal.account.id, &id)?
    {
        return Err(Error::not_found("API key not found"));
    }
    Ok(json_response(json!({ "success": true })))
}

pub async fn rotate_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Keys)?;
    if principal.api_key.as_ref().is_some_and(|key| key.id != id) {
        return Err(Error::forbidden("an API key can only rotate itself"));
    }
    let key = state
        .persistence
        .get_api_key(&principal.account.id, &id)?
        .ok_or_else(|| Error::not_found("API key not found"))?;
    if key.key_type == ApiKeyType::Publishable {
        return Err(Error::bad_request("only secret keys can be rotated"));
    }
    if !key.enabled
        || key
            .expires_at
            .is_some_and(|expires_at| expires_at <= now_unix())
    {
        return Err(Error::bad_request(
            "disabled or expired keys cannot be rotated",
        ));
    }
    let secret = format!("sk_{}", Uuid::new_v4().simple());
    let rotated = state
        .persistence
        .rotate_api_key(&principal.account.id, &id, &secret)?
        .ok_or_else(|| Error::not_found("API key not found"))?;
    Ok(json_response(created_key_json(&rotated, &secret)))
}

pub async fn key_info(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, Some(&uri))?;
    let key = require_api_key(&principal)?;
    Ok(json_response(key_info_json(&principal, key)))
}

fn comma_list(value: Option<String>) -> Vec<String> {
    let mut values: Vec<String> = value
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .collect();
    values.sort();
    values.dedup();
    values
}

fn make_usage_request(
    query: UsageQuery,
    user_id: &str,
    forced_key_id: Option<String>,
) -> Result<UsageRequest, Error> {
    let UsageQuery {
        format,
        limit,
        before,
        before_event_id,
        days,
        granularity,
        period,
        timezone,
        api_key_ids,
        models,
    } = query;
    let days = days.unwrap_or(30);
    if !(1..=90).contains(&days) {
        return Err(Error::bad_request("days must be between 1 and 90"));
    }
    let options = UsageOptions {
        format,
        days: Some(days),
        limit: Some(limit.unwrap_or(100)),
        before,
        before_event_id,
        granularity,
        period,
    };
    options
        .validate()
        .map_err(|error| Error::bad_request(error.to_string()))?;
    let api_key_ids = forced_key_id
        .map(|id| vec![id])
        .unwrap_or_else(|| comma_list(api_key_ids));
    Ok(UsageRequest {
        user_id: user_id.to_owned(),
        api_key_ids,
        models: comma_list(models),
        options,
        timezone: timezone.unwrap_or_else(|| "UTC".to_owned()),
    })
}

fn make_daily_usage_request(
    query: DailyUsageQuery,
    user_id: &str,
) -> Result<DailyUsageRequest, Error> {
    let DailyUsageQuery {
        format,
        days,
        granularity,
        period,
        timezone,
        api_key_ids,
    } = query;
    let days = days.unwrap_or(90);
    if !(1..=90).contains(&days) {
        return Err(Error::bad_request("days must be between 1 and 90"));
    }
    let ids = comma_list(api_key_ids);
    let options = DailyUsageOptions {
        format,
        days: Some(days),
        granularity,
        period,
        api_key_ids: (!ids.is_empty()).then_some(ids),
    };
    options
        .validate()
        .map_err(|error| Error::bad_request(error.to_string()))?;
    Ok(DailyUsageRequest {
        user_id: user_id.to_owned(),
        options,
        timezone: timezone.unwrap_or_else(|| "UTC".to_owned()),
    })
}

fn normalize_usage(records: &mut [UsageRecord]) {
    for record in records {
        if record.input_video_tokens.is_none() {
            record.input_video_tokens = Some(0.0);
        }
    }
}

fn detailed_usage_response(mut records: Vec<UsageRecord>, csv: bool) -> Response {
    normalize_usage(&mut records);
    if csv {
        let values = records
            .iter()
            .map(|record| serde_json::to_value(record).unwrap_or(Value::Null))
            .collect();
        csv_response(USAGE_CSV_COLUMNS, values, "pollinations-usage")
    } else {
        let count = records.len() as u64;
        json_response(UsageResponse {
            usage: records,
            count,
        })
    }
}

fn daily_usage_response(records: Vec<DailyUsageRecord>, csv: bool) -> Response {
    if csv {
        let values = records
            .iter()
            .map(|record| serde_json::to_value(record).unwrap_or(Value::Null))
            .collect();
        csv_response(DAILY_USAGE_CSV_COLUMNS, values, "pollinations-usage-daily")
    } else {
        let count = records.len() as u64;
        json_response(DailyUsageResponse {
            usage: records,
            count,
        })
    }
}

pub async fn usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageQuery>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let csv = matches!(query.format, Some(UsageFormat::Csv));
    let request = make_usage_request(query, &principal.account.id, None)?;
    let records = state.persistence.usage(request)?;
    Ok(detailed_usage_response(records, csv))
}

pub async fn daily_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DailyUsageQuery>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let csv = matches!(query.format, Some(UsageFormat::Csv));
    let request = make_daily_usage_request(query, &principal.account.id)?;
    let records = state.persistence.daily_usage(request)?;
    Ok(daily_usage_response(records, csv))
}

pub async fn key_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageQuery>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    let key = require_api_key(&principal)?.clone();
    if principal.agent_run {
        return Err(Error::forbidden("agent runs cannot read key usage"));
    }
    let csv = matches!(query.format, Some(UsageFormat::Csv));
    let request = make_usage_request(query, &principal.account.id, Some(key.id))?;
    let records = state.persistence.usage(request)?;
    Ok(detailed_usage_response(records, csv))
}

fn make_earnings_request(query: EarningsQuery, user_id: &str) -> Result<EarningsRequest, Error> {
    let EarningsQuery {
        format,
        days,
        granularity,
        period,
        timezone,
    } = query;
    let days = days.unwrap_or(90);
    if !(1..=365).contains(&days) {
        return Err(Error::bad_request("days must be between 1 and 365"));
    }
    Ok(EarningsRequest {
        user_id: user_id.to_owned(),
        options: EarningsOptions {
            format,
            days: Some(days),
            granularity,
            period,
        },
        timezone: timezone.unwrap_or_else(|| "UTC".to_owned()),
    })
}

fn make_earnings_transactions_request(
    query: EarningsTransactionsQuery,
    user_id: &str,
) -> Result<EarningsTransactionsRequest, Error> {
    let EarningsTransactionsQuery {
        limit,
        before,
        before_event_id,
        before_source,
        before_entity_id,
        days,
        granularity,
        period,
        timezone,
    } = query;
    let days = days.unwrap_or(30);
    if !(1..=365).contains(&days) {
        return Err(Error::bad_request("days must be between 1 and 365"));
    }
    let limit = limit.unwrap_or(100);
    if !(1..=50_000).contains(&limit) {
        return Err(Error::bad_request("limit must be 1-50000"));
    }
    let cursor_count = [&before, &before_event_id, &before_source, &before_entity_id]
        .iter()
        .filter(|value| value.is_some())
        .count();
    if cursor_count != 0 && cursor_count != 4 {
        return Err(Error::bad_request(
            "earnings pagination requires before, before_event_id, before_source, and before_entity_id together",
        ));
    }
    Ok(EarningsTransactionsRequest {
        user_id: user_id.to_owned(),
        options: EarningsOptions {
            format: None,
            days: Some(days),
            granularity,
            period,
        },
        limit,
        before,
        before_event_id,
        before_source,
        before_entity_id,
        timezone: timezone.unwrap_or_else(|| "UTC".to_owned()),
    })
}

fn earnings_source_name(source: DeveloperEarningsSource) -> &'static str {
    match source {
        DeveloperEarningsSource::ByopMarkup => "byop_markup",
        DeveloperEarningsSource::CommunityModel => "community_model",
    }
}

fn rollup_earnings(daily: &[DeveloperEarningsRow]) -> Vec<DeveloperEarningsRow> {
    let mut entities: BTreeMap<String, (DeveloperEarningsSource, DeveloperEarningsRow, f64)> =
        BTreeMap::new();
    for row in daily {
        let key = format!("{}:{}", earnings_source_name(row.source), row.entity_id);
        let weighted_rate = row.reward_rate * row.requests as f64;
        entities
            .entry(key)
            .and_modify(|(_, total, weighted_total)| {
                total.requests += row.requests;
                total.paid_requests += row.paid_requests;
                total.tier_requests += row.tier_requests;
                total.baseline_price += row.baseline_price;
                total.pollen_earned += row.pollen_earned;
                total.paid_earned += row.paid_earned;
                total.tier_earned += row.tier_earned;
                total.cost_usd += row.cost_usd;
                *weighted_total += weighted_rate;
            })
            .or_insert_with(|| {
                let mut total = row.clone();
                total.date = String::new();
                (row.source, total, weighted_rate)
            });
    }
    let mut rows: Vec<DeveloperEarningsRow> = entities
        .into_values()
        .map(|(source, mut total, weighted_rate)| {
            total.source = source;
            total.reward_rate = if total.requests > 0 {
                weighted_rate / total.requests as f64
            } else {
                0.0
            };
            total
        })
        .collect();
    rows.sort_by(|left, right| {
        right
            .pollen_earned
            .partial_cmp(&left.pollen_earned)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.entity_id.cmp(&right.entity_id))
    });
    rows
}

pub async fn earnings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<EarningsQuery>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let csv = matches!(query.format, Some(UsageFormat::Csv));
    let request = make_earnings_request(query, &principal.account.id)?;
    let daily = state.persistence.earnings(request)?;
    if csv {
        let values = daily
            .iter()
            .map(|row| serde_json::to_value(row).unwrap_or(Value::Null))
            .collect();
        return Ok(csv_response(
            EARNINGS_CSV_COLUMNS,
            values,
            "pollinations-earnings",
        ));
    }
    let per_entity = rollup_earnings(&daily);
    Ok(json_response(DeveloperEarningsResponse {
        daily,
        per_entity,
    }))
}

pub async fn earnings_transactions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<EarningsTransactionsQuery>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let request = make_earnings_transactions_request(query, &principal.account.id)?;
    let transactions = state.persistence.earnings_transactions(request)?;
    let count = transactions.len() as u64;
    Ok(json_response(EarningsTransactionResponse {
        transactions,
        count,
    }))
}

fn account_quest_reward(reward: &RewardRecord) -> AccountQuestReward {
    AccountQuestReward {
        id: reward.id.clone(),
        quest_id: nullable(reward.quest_id.clone()),
        title: reward.title.clone(),
        pollen_amount: decimal_to_f64(reward.pollen_amount),
        balance_bucket: reward.balance_bucket.as_str().to_owned(),
        earned_at: format_timestamp(reward.earned_at),
        claimed_at: nullable(reward.claimed_at.map(format_timestamp)),
    }
}

fn reward_snapshot_value(reward: &RewardSnapshot) -> Value {
    json!({
        "id": reward.id,
        "questId": reward.quest_id,
        "title": reward.title,
        "pollenAmount": decimal_to_f64(reward.pollen_amount),
        "balanceBucket": reward.balance_bucket.as_str(),
        "earnedAt": format_timestamp(reward.earned_at),
        "claimedAt": reward.claimed_at.map(format_timestamp),
    })
}

fn reward_value(reward: &RewardRecord, include_url: bool) -> Value {
    let mut value = reward_snapshot_value(&reward.snapshot());
    if include_url {
        value["url"] = json!(reward.url);
    }
    value
}

pub async fn quests(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let cards = state.persistence.quest_cards(&principal.account.id)?;
    let rewards = state.persistence.quest_rewards(&principal.account.id)?;
    let mut rewards_by_quest = BTreeMap::new();
    for reward in rewards {
        if let Some(quest_id) = reward.quest_id.clone() {
            rewards_by_quest.entry(quest_id).or_insert(reward);
        }
    }
    let quests = cards
        .into_iter()
        .map(|mut card| {
            let reward = rewards_by_quest.get(&card.id).cloned();
            let has_reward = reward.is_some();
            card.status = match card.state {
                AccountQuestState::ComingSoon => AccountQuestStatus::ComingSoon,
                AccountQuestState::Completed => AccountQuestStatus::Completed,
                AccountQuestState::Available if has_reward => AccountQuestStatus::Completed,
                AccountQuestState::Available => AccountQuestStatus::Open,
            };
            card.reward = match reward {
                Some(reward) => Field::Value(account_quest_reward(&reward)),
                None => Field::Null,
            };
            card
        })
        .collect();
    Ok(json_response(AccountQuestsResponse { quests }))
}

pub async fn quest_rewards(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_permission(&principal, AccountPermission::Usage)?;
    let rewards = state.persistence.quest_rewards(&principal.account.id)?;
    let previous_claims = if principal.api_key.is_none() {
        Some(
            state
                .persistence
                .previous_quest_claims(&principal.account.id)?,
        )
    } else {
        None
    };
    let rewards: Vec<Value> = rewards
        .iter()
        .map(|reward| reward_value(reward, true))
        .collect();
    let mut body = json!({ "rewards": rewards });
    if let Some(claims) = previous_claims {
        body["previousClaims"] = json!(claims);
    }
    Ok(json_response(body))
}

pub async fn check_quests(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_dashboard(&principal)?;
    let result = state.billing.check_quests(&principal.account.id)?;
    Ok(json_response(result))
}

pub async fn claim_quest_reward(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(reward_id): Path<String>,
) -> Result<Response, Error> {
    let principal = authenticate(&state, &headers, None)?;
    require_dashboard(&principal)?;
    let result = state
        .billing
        .claim_reward(&reward_id, &principal.account.id, now_unix())?;
    let Some(reward) = result.reward.clone() else {
        return Err(Error::not_found("Reward not found"));
    };
    Ok(json_response(json!({
        "claimed": result.claimed,
        "newBalance": result.new_balance.map(decimal_to_f64),
        "reward": reward_snapshot_value(&reward),
    })))
}

const EARNINGS_CSV_COLUMNS: &[&str] = &[
    "date",
    "source",
    "entity_id",
    "entity_name",
    "requests",
    "baseline_price",
    "pollen_earned",
    "paid_earned",
    "tier_earned",
    "cost_usd",
    "reward_rate",
];

const USAGE_CSV_COLUMNS: &[&str] = &[
    "timestamp",
    "type",
    "model",
    "api_key",
    "api_key_type",
    "meter_source",
    "input_text_tokens",
    "input_cached_tokens",
    "input_cache_write_tokens",
    "input_audio_tokens",
    "input_audio_seconds",
    "input_image_tokens",
    "output_text_tokens",
    "output_reasoning_tokens",
    "output_audio_tokens",
    "output_audio_seconds",
    "output_image_tokens",
    "output_video_seconds",
    "cost_usd",
    "response_time_ms",
    "input_video_tokens",
];

const DAILY_USAGE_CSV_COLUMNS: &[&str] = &[
    "date",
    "api_key_id",
    "api_key",
    "model",
    "meter_source",
    "requests",
    "cost_usd",
];

fn csv_response(columns: &[&str], values: Vec<Value>, filename: &str) -> Response {
    let mut lines = vec![columns.join(",")];
    for value in values {
        let object = value.as_object().cloned().unwrap_or_default();
        lines.push(
            columns
                .iter()
                .map(|column| csv_value(object.get(*column)))
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    let mut response = Response::new(Body::from(lines.join("\n")));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/csv"));
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!(
            "attachment; filename=\"{filename}-{}.csv\"",
            values_len(&lines)
        ))
        .expect("CSV filename contains only safe characters"),
    );
    response
}

fn values_len(lines: &[String]) -> usize {
    lines.len().saturating_sub(1)
}

fn csv_value(value: Option<&Value>) -> String {
    let raw = match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Number(value)) => value.to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(value) => value.to_string(),
    };
    escape_csv(&raw)
}

fn escape_csv(raw: &str) -> String {
    let mut value = raw.to_owned();
    let formula = raw
        .trim_start()
        .chars()
        .next()
        .is_some_and(|character| matches!(character, '=' | '+' | '-' | '@'));
    let control = raw
        .chars()
        .next()
        .is_some_and(|character| matches!(character, '\t' | '\r' | '\n'));
    if formula || control {
        value.insert(0, '\'');
    }
    if value
        .chars()
        .any(|character| matches!(character, ',' | '"' | '\n' | '\r'))
    {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value
    }
}
