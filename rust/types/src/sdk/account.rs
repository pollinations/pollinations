use serde::{Deserialize, Serialize};

use crate::{require, Field, JsonObject, ValidationResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountPermission {
    Profile,
    Usage,
    Keys,
    Machines,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeOptions {
    pub redirect_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiry: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Vec<AccountPermission>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub github_username: Field<String>,
    pub image: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub name: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub email: Field<String>,
    pub community_endpoints_allowed: bool,
    pub discord_available: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountBalanceDetail {
    pub total: f64,
    pub tier: f64,
    pub paid: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountBalance {
    pub balance: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_balance: Option<AccountBalanceDetail>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuestReward {
    pub id: String,
    pub quest_id: Field<String>,
    pub title: String,
    pub pollen_amount: f64,
    pub balance_bucket: String,
    pub earned_at: String,
    pub claimed_at: Field<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountQuestState {
    Available,
    Completed,
    ComingSoon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountQuestStatus {
    Open,
    Completed,
    ComingSoon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountBalanceBucket {
    Tier,
    Pack,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuest {
    pub id: String,
    pub title: String,
    pub description: String,
    pub category: String,
    pub state: AccountQuestState,
    pub status: AccountQuestStatus,
    pub reward_amount: f64,
    pub balance_bucket: AccountBalanceBucket,
    pub url: Field<String>,
    pub reward: Field<AccountQuestReward>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccountQuestsResponse {
    pub quests: Vec<AccountQuest>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsageRecord {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub api_key_id: Field<String>,
    pub timestamp: String,
    pub cursor_event_id: String,
    pub r#type: String,
    pub model: String,
    pub api_key: String,
    pub api_key_type: String,
    pub meter_source: String,
    pub input_text_tokens: f64,
    pub input_cached_tokens: f64,
    pub input_cache_write_tokens: f64,
    pub input_audio_tokens: f64,
    pub input_audio_seconds: f64,
    pub input_image_tokens: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_video_tokens: Option<f64>,
    pub output_text_tokens: f64,
    pub output_reasoning_tokens: f64,
    pub output_audio_tokens: f64,
    pub output_audio_seconds: f64,
    pub output_image_tokens: f64,
    pub output_video_seconds: f64,
    pub cost_usd: f64,
    pub response_time_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsageResponse {
    pub usage: Vec<UsageRecord>,
    pub count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageFormat {
    Json,
    Csv,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageGranularity {
    Day,
    Week,
    Month,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<UsageFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granularity: Option<UsageGranularity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<String>,
}

impl UsageOptions {
    pub fn validate(&self) -> ValidationResult {
        if let Some(days) = self.days {
            require(days <= 90, "days must be at most 90")?;
        }
        if let Some(limit) = self.limit {
            require((1..=50_000).contains(&limit), "limit must be 1-50000")?;
        }
        Ok(())
    }
}

pub type KeyUsageOptions = UsageOptions;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailyUsageOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<UsageFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granularity: Option<UsageGranularity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_ids: Option<Vec<String>>,
}

impl DailyUsageOptions {
    pub fn validate(&self) -> ValidationResult {
        if let Some(days) = self.days {
            require(days <= 90, "days must be at most 90")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DailyUsageRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub api_key: Field<String>,
    pub date: String,
    pub model: String,
    pub meter_source: String,
    pub requests: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DailyUsageResponse {
    pub usage: Vec<DailyUsageRecord>,
    pub count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeveloperEarningsSource {
    #[serde(rename = "byop_markup")]
    ByopMarkup,
    #[serde(rename = "community_model")]
    CommunityModel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeveloperEarningsRow {
    pub date: String,
    pub entity_id: String,
    pub entity_name: String,
    pub source: DeveloperEarningsSource,
    pub requests: u64,
    pub paid_requests: u64,
    pub tier_requests: u64,
    pub baseline_price: f64,
    pub pollen_earned: f64,
    pub paid_earned: f64,
    pub tier_earned: f64,
    pub cost_usd: f64,
    pub reward_rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeveloperEarningsResponse {
    pub daily: Vec<DeveloperEarningsRow>,
    #[serde(rename = "perEntity")]
    pub per_entity: Vec<DeveloperEarningsRow>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EarningsOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<UsageFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granularity: Option<UsageGranularity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyInfoPermissions {
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub models: Field<Vec<String>>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub account: Field<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountKeyPermissions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub id: String,
    pub valid: bool,
    pub r#type: String,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub name: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub expires_at: Field<String>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub expires_in: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<KeyInfoPermissions>,
    #[serde(default, skip_serializing_if = "Field::is_undefined")]
    pub pollen_budget: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quest_pollen_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountKey {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    pub prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    pub created_at: String,
    pub expires_at: Field<String>,
    pub last_request: Field<String>,
    pub permissions: Field<AccountKeyPermissions>,
    pub metadata: Field<JsonObject>,
    pub pollen_balance: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quest_pollen_only: Option<bool>,
    pub enabled: bool,
}

pub type KeyAccountPermission = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CreateKeyType {
    Secret,
    Publishable,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateKeyOptions {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<CreateKeyType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pollen_budget: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_permissions: Option<Vec<KeyAccountPermission>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quest_pollen_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_uris: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earnings_enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub name: String,
    pub url: String,
    pub created_at: String,
    pub published_at: Field<String>,
    pub blocked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SiteFileEncoding {
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "base64")]
    Base64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiteFile {
    pub file: String,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<SiteFileEncoding>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteLimits {
    pub sites: u64,
    pub bytes_per_site: u64,
    pub files_per_site: u64,
    pub bytes_per_file: u64,
    pub bytes_per_inline_deploy: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SitesResponse {
    pub data: Vec<Site>,
    pub limits: SiteLimits,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedKey {
    pub id: String,
    pub key: String,
    pub name: String,
    pub r#type: String,
    pub prefix: String,
    pub expires_at: Field<String>,
    pub permissions: Field<AccountKeyPermissions>,
    pub pollen_budget: Field<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quest_pollen_only: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResponse {
    pub id: String,
    pub url: String,
    pub content_type: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_options_keep_snake_case_cursor_and_bounds() {
        let options: UsageOptions =
            serde_json::from_str(r#"{"days":30,"before_event_id":"event","limit":100}"#).unwrap();
        options.validate().unwrap();
        let json = serde_json::to_value(options).unwrap();
        assert_eq!(json["before_event_id"], "event");
        let invalid = UsageOptions {
            limit: Some(0),
            ..Default::default()
        };
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn required_nullable_account_fields_are_not_omitted() {
        let profile: AccountProfile = serde_json::from_str(
            r#"{"githubUsername":null,"image":null,"communityEndpointsAllowed":false,"discordAvailable":false}"#,
        )
        .unwrap();
        assert!(matches!(profile.github_username, Field::Null));
        let json = serde_json::to_value(profile).unwrap();
        assert!(json.get("githubUsername").is_some());
        assert!(json.get("name").is_none());
    }
}
