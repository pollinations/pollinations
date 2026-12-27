use crate::types::decimal_serde;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub const SANDBOX_AUTO_IDLE_SECONDS: u64 = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxProvider {
    E2b,
    Azure,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxProviderInfo {
    pub name: String,
    #[serde(with = "decimal_serde")]
    pub vcpu_second: Decimal,
    #[serde(with = "decimal_serde")]
    pub gib_second: Decimal,
    #[serde(with = "decimal_serde")]
    pub share: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxTemplate {
    pub id: String,
    pub name: String,
    pub provider: SandboxProvider,
    pub cpu_count: u32,
    pub memory_mb: u32,
    pub disk_size_mb: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxRates {
    #[serde(with = "decimal_serde")]
    pub vcpu_second: Decimal,
    #[serde(with = "decimal_serde")]
    pub gib_second: Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SandboxSize {
    pub cpu_count: u32,
    pub memory_mb: u32,
}

impl From<&SandboxTemplate> for SandboxSize {
    fn from(template: &SandboxTemplate) -> Self {
        Self {
            cpu_count: template.cpu_count,
            memory_mb: template.memory_mb,
        }
    }
}

static PROVIDERS: OnceLock<BTreeMap<SandboxProvider, SandboxProviderInfo>> = OnceLock::new();
static TEMPLATES: OnceLock<Vec<SandboxTemplate>> = OnceLock::new();

fn provider_info(
    name: &str,
    vcpu_second: &str,
    gib_second: &str,
    share: &str,
) -> SandboxProviderInfo {
    SandboxProviderInfo {
        name: name.to_string(),
        vcpu_second: vcpu_second.parse().unwrap(),
        gib_second: gib_second.parse().unwrap(),
        share: share.parse().unwrap(),
    }
}

fn template(
    id: &str,
    name: &str,
    provider: SandboxProvider,
    cpu_count: u32,
    memory_mb: u32,
    disk_size_mb: u32,
) -> SandboxTemplate {
    SandboxTemplate {
        id: id.to_string(),
        name: name.to_string(),
        provider,
        cpu_count,
        memory_mb,
        disk_size_mb,
    }
}

pub fn sandbox_providers() -> &'static BTreeMap<SandboxProvider, SandboxProviderInfo> {
    PROVIDERS.get_or_init(|| {
        BTreeMap::from([
            (
                SandboxProvider::E2b,
                provider_info("E2B", "0.000014", "0.0000045", "0.25"),
            ),
            (
                SandboxProvider::Azure,
                provider_info("Azure", "0.000024", "0.000003", "0.25"),
            ),
        ])
    })
}

pub fn sandbox_templates() -> &'static [SandboxTemplate] {
    TEMPLATES
        .get_or_init(|| {
            vec![
                template(
                    "pollinations",
                    "Pollinations",
                    SandboxProvider::E2b,
                    2,
                    2048,
                    26640,
                ),
                template(
                    "pollinations-large",
                    "Pollinations Large",
                    SandboxProvider::E2b,
                    4,
                    8192,
                    60432,
                ),
                template(
                    "pollinations-azure",
                    "Pollinations",
                    SandboxProvider::Azure,
                    2,
                    2048,
                    40960,
                ),
                template(
                    "pollinations-azure-large",
                    "Pollinations Large",
                    SandboxProvider::Azure,
                    4,
                    8192,
                    81920,
                ),
                template(
                    "pollinations-azure-xl",
                    "Pollinations XL",
                    SandboxProvider::Azure,
                    8,
                    16384,
                    163840,
                ),
            ]
        })
        .as_slice()
}

pub fn sandbox_template(id: Option<&str>) -> Option<&'static SandboxTemplate> {
    let id = id?;
    sandbox_templates()
        .iter()
        .find(|template| template.id == id)
}

pub fn caller_rates(provider: SandboxProvider) -> SandboxRates {
    let info = &sandbox_providers()[&provider];
    SandboxRates {
        vcpu_second: info.vcpu_second * info.share,
        gib_second: info.gib_second * info.share,
    }
}

pub fn per_second(rates: &SandboxRates, size: &SandboxSize) -> Decimal {
    Decimal::from(size.cpu_count) * rates.vcpu_second
        + (Decimal::from(size.memory_mb) / Decimal::from(1_024)) * rates.gib_second
}
