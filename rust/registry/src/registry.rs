use crate::billing::round_pollen_ledger_amount;
use crate::types::{
    AdjustmentCount, BillingAdjustment, BillingAdjustmentRule, BillingRules, Category,
    CostDefinition, CostVariantSelectionStatus, CostVariantSelector, ModelDefinition,
    PriceDefinition, PriceFromUsage, PricingInput, TotalCostResolution, UnitCostResolution, Usage,
    UsageCost, UsagePrice, UsageType,
};
use rust_decimal::Decimal;
use serde_json::Value;
use std::fmt;
use std::str::FromStr;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistryError {
    InvalidModelOrAlias(String),
    InvalidModel(String),
}

impl fmt::Display for RegistryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidModelOrAlias(model) => write!(
                formatter,
                "Invalid model or alias: \"{model}\". Must be a valid model name or alias."
            ),
            Self::InvalidModel(model) => {
                write!(formatter, "Invalid model: \"{model}\"")
            }
        }
    }
}

impl std::error::Error for RegistryError {}

/// Insertion-ordered catalog, matching JavaScript object iteration for aliases
/// and fallback routes.
#[derive(Debug, Clone, Default)]
pub struct Registry {
    entries: Vec<(String, ModelDefinition)>,
}

impl Registry {
    pub fn new(entries: Vec<(String, ModelDefinition)>) -> Self {
        Self { entries }
    }

    pub fn entries(&self) -> &[(String, ModelDefinition)] {
        &self.entries
    }

    pub fn resolve_model_name(&self, model: &str) -> Result<&str, RegistryError> {
        if let Some((canonical, _)) = self
            .entries
            .iter()
            .find(|(canonical, _)| canonical == model)
        {
            return Ok(canonical);
        }
        self.entries
            .iter()
            .find(|(_, definition)| definition.aliases.iter().any(|alias| alias == model))
            .map(|(canonical, _)| canonical.as_str())
            .ok_or_else(|| RegistryError::InvalidModelOrAlias(model.to_string()))
    }

    pub fn get_registry_model_definition(
        &self,
        model: &str,
    ) -> Result<&ModelDefinition, RegistryError> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| definition)
            .ok_or_else(|| RegistryError::InvalidModel(model.to_string()))
    }

    pub fn get_model(&self, model_or_alias: &str) -> Result<&ModelDefinition, RegistryError> {
        let canonical = self.resolve_model_name(model_or_alias)?;
        self.get_registry_model_definition(canonical)
    }

    pub fn get_models(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_models(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, definition)| is_visible_model_definition(definition))
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_models_by_category(&self, category: Category) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, definition)| {
                definition.category == category && is_visible_model_definition(definition)
            })
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_group_models(&self, group: &str) -> Vec<String> {
        let has_groups = self
            .entries
            .iter()
            .any(|(_, definition)| !definition.groups.is_empty());
        self.entries
            .iter()
            .filter(|(_, definition)| {
                if !is_visible_model_definition(definition) {
                    return false;
                }
                if has_groups {
                    return definition.groups.iter().any(|candidate| candidate == group);
                }
                match group {
                    "text" => matches!(
                        definition.category,
                        Category::Text | Category::Safety | Category::Decision
                    ),
                    "image" => matches!(definition.category, Category::Image | Category::Video),
                    "audio" => definition.category == Category::Audio,
                    "embedding" => definition.category == Category::Embedding,
                    "realtime" => definition.category == Category::Realtime,
                    "model3d" => definition.category == Category::Model3d,
                    _ => false,
                }
            })
            .map(|(canonical, _)| canonical.clone())
            .collect()
    }

    pub fn get_visible_text_models(&self) -> Vec<String> {
        self.get_visible_group_models("text")
    }

    pub fn get_visible_image_models(&self) -> Vec<String> {
        self.get_visible_group_models("image")
    }

    pub fn get_visible_audio_models(&self) -> Vec<String> {
        self.get_visible_group_models("audio")
    }

    pub fn get_visible_embedding_models(&self) -> Vec<String> {
        self.get_visible_group_models("embedding")
    }

    pub fn get_visible_realtime_models(&self) -> Vec<String> {
        self.get_visible_group_models("realtime")
    }

    pub fn get_visible_model3d_models(&self) -> Vec<String> {
        self.get_visible_group_models("model3d")
    }

    pub fn get_cost_definition(&self, model: &str) -> Option<CostDefinition> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| definition.cost.clone())
    }

    pub fn get_price_definition(&self, model: &str) -> Option<PriceDefinition> {
        self.entries
            .iter()
            .find(|(canonical, _)| canonical == model)
            .map(|(_, definition)| get_price_definition_for_model(definition, None))
    }

    pub fn calculate_cost(
        &self,
        model: &str,
        usage: &Usage,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<UsageCost, RegistryError> {
        let definition = self.get_registry_model_definition(model)?;
        Ok(calculate_usage_billing(UsageBillingInput {
            model,
            usage,
            served_by: definition,
            quoted_by: None,
            output,
            input,
        })
        .cost)
    }

    pub fn calculate_price(
        &self,
        model: &str,
        usage: &Usage,
        output: Option<&Value>,
        input: Option<&PricingInput>,
    ) -> Result<UsagePrice, RegistryError> {
        let definition = self.get_registry_model_definition(model)?;
        Ok(calculate_usage_billing(UsageBillingInput {
            model,
            usage,
            served_by: definition,
            quoted_by: None,
            output,
            input,
        })
        .price)
    }
}

pub fn bundled_registry() -> Registry {
    Registry::new(crate::data::catalog())
}

pub fn is_visible_model_definition(definition: &ModelDefinition) -> bool {
    definition.hidden != Some(true) && definition.fallback_only != Some(true)
}

pub fn has_additional_billing(definition: &ModelDefinition) -> bool {
    definition.billing.as_ref().is_some_and(|billing| {
        !price_from_usage_truthy(billing.price_from_usage.as_ref())
            || !billing.adjustments.is_empty()
    })
}

pub fn is_flat_rate_model(definition: &ModelDefinition) -> bool {
    definition.flat_rate.unwrap_or(
        definition.category == Category::Image && definition.cost.prompt_text_tokens.is_none(),
    )
}

pub fn is_free_model(definition: &ModelDefinition) -> bool {
    definition.billing.is_none()
        && get_cost_sheets_for_model(definition)
            .iter()
            .all(|sheet| sheet.iter().all(|(_, rate)| rate.is_zero()))
}

pub fn shares_free_model_limits(definition: &ModelDefinition, agent: bool) -> bool {
    !agent && is_free_model(definition)
}

pub fn effective_rates(rates: &CostDefinition) -> CostDefinition {
    let Some(input) = rates.prompt_text_tokens else {
        return rates.clone();
    };
    let mut effective = rates.clone();
    if effective.prompt_cached_tokens.is_none() {
        effective.prompt_cached_tokens = Some(input);
    }
    if effective.prompt_cache_write_tokens.is_none() {
        effective.prompt_cache_write_tokens = Some(input);
    }
    effective
}

pub fn with_image_input_rate(rates: &CostDefinition) -> CostDefinition {
    if rates.prompt_image_tokens.is_none() && rates.prompt_text_tokens.is_some() {
        let mut effective = rates.clone();
        effective.prompt_image_tokens = rates.prompt_text_tokens;
        effective
    } else {
        rates.clone()
    }
}

fn merge_rates(base: &CostDefinition, overlay: &CostDefinition) -> CostDefinition {
    let mut merged = base.clone();
    for (kind, value) in overlay.iter() {
        merged.set(kind, Some(value));
    }
    merged
}

pub fn derive_price(
    cost_definition: &CostDefinition,
    price_multiplier: Decimal,
) -> PriceDefinition {
    if price_multiplier == Decimal::ONE {
        return cost_definition.clone();
    }
    CostDefinition::from_pairs(
        cost_definition
            .iter()
            .map(|(kind, value)| (kind, value * price_multiplier)),
    )
}

pub fn total_prompt_tokens(usage: &Usage) -> Decimal {
    [
        UsageType::PromptTextTokens,
        UsageType::PromptCachedTokens,
        UsageType::PromptCacheWriteTokens,
        UsageType::PromptAudioTokens,
        UsageType::PromptImageTokens,
        UsageType::PromptVideoTokens,
    ]
    .into_iter()
    .map(|kind| usage.get(kind).unwrap_or(Decimal::ZERO))
    .sum()
}

pub fn long_context_above(min_prompt_tokens: u64, usage: &Usage) -> Option<String> {
    (total_prompt_tokens(usage) > Decimal::from(min_prompt_tokens))
        .then(|| "long_context".to_string())
}

pub fn long_context_at_least(min_prompt_tokens: u64, usage: &Usage) -> Option<String> {
    (total_prompt_tokens(usage) >= Decimal::from(min_prompt_tokens))
        .then(|| "long_context".to_string())
}

pub fn match_resolution(resolutions: &[String], input: Option<&PricingInput>) -> Option<String> {
    let resolution = input?.resolution.as_ref()?;
    resolutions
        .iter()
        .find(|candidate| *candidate == resolution)
        .cloned()
}

fn selector_name(
    selector: &CostVariantSelector,
    usage: &Usage,
    input: Option<&PricingInput>,
) -> Option<String> {
    match selector {
        CostVariantSelector::LongContextAbove(minimum) => long_context_above(*minimum, usage),
        CostVariantSelector::LongContextAtLeast(minimum) => long_context_at_least(*minimum, usage),
        CostVariantSelector::MatchResolution(resolutions) => match_resolution(resolutions, input),
        CostVariantSelector::Custom(callback) => {
            crate::dynamic::select_variant(callback, usage, input)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CostVariantSelection {
    name: Option<String>,
    status: CostVariantSelectionStatus,
}

fn select_cost_variant(
    usage: &Usage,
    definition: &ModelDefinition,
    input: Option<&PricingInput>,
) -> CostVariantSelection {
    let Some(selector) = definition.select_cost_variant.as_ref() else {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Base,
        };
    };
    let Some(name) = selector_name(selector, usage, input) else {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Base,
        };
    };
    if !definition.cost_variants.contains_key(&name) {
        return CostVariantSelection {
            name: None,
            status: CostVariantSelectionStatus::Unknown,
        };
    }
    CostVariantSelection {
        name: Some(name),
        status: CostVariantSelectionStatus::Selected,
    }
}

pub fn get_price_multiplier(definition: &ModelDefinition, variant: Option<&str>) -> Decimal {
    variant
        .and_then(|variant| definition.price_multiplier_variants.get(variant))
        .copied()
        .unwrap_or(definition.price_multiplier)
}

pub fn get_price_definition_for_model(
    definition: &ModelDefinition,
    variant: Option<&str>,
) -> PriceDefinition {
    if let Some(PriceFromUsage::Rates(fixed)) = definition
        .billing
        .as_ref()
        .and_then(|billing| billing.price_from_usage.as_ref())
    {
        return fixed.clone();
    }
    let rates = match variant {
        Some(variant) => definition
            .cost_variants
            .get(variant)
            .map(|overlay| merge_rates(&definition.cost, overlay))
            .unwrap_or_else(|| definition.cost.clone()),
        None => definition.cost.clone(),
    };
    derive_price(&rates, get_price_multiplier(definition, variant))
}

pub fn get_cost_sheets_for_model(definition: &ModelDefinition) -> Vec<CostDefinition> {
    std::iter::once(definition.cost.clone())
        .chain(
            definition
                .cost_variants
                .values()
                .map(|variant| merge_rates(&definition.cost, variant)),
        )
        .collect()
}

pub fn is_fallback_pricing_allowed(primary: &PriceDefinition, target: &PriceDefinition) -> bool {
    let quoted = effective_rates(primary);
    effective_rates(target)
        .iter()
        .all(|(kind, price)| price <= quoted.get(kind).unwrap_or(Decimal::ZERO))
}

pub fn duration_error(model: &str, definition: &ModelDefinition, duration: f64) -> Option<String> {
    let accepted = if let Some(allowed) = definition.allowed_durations.as_ref() {
        allowed.contains(&duration)
    } else {
        duration >= definition.min_duration.unwrap_or(duration)
            && duration <= definition.max_duration.unwrap_or(duration)
    };
    if accepted {
        return None;
    }
    let range = definition.allowed_durations.as_ref().map_or_else(
        || {
            format!(
                "{}-{}",
                definition
                    .min_duration
                    .map_or_else(|| "undefined".to_string(), |v| v.to_string()),
                definition
                    .max_duration
                    .map_or_else(|| "undefined".to_string(), |v| v.to_string())
            )
        },
        |allowed| {
            allowed
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        },
    );
    Some(format!(
        "Unsupported duration for {model}: {duration}. It accepts {range} seconds."
    ))
}

fn convert_usage(usage: &Usage, rate_definition: &CostDefinition) -> Usage {
    let rates = with_image_input_rate(&effective_rates(rate_definition));
    let mut converted = Usage::default();
    for (kind, amount) in usage.iter() {
        if amount.is_zero() {
            converted.set(kind, Some(Decimal::ZERO));
            continue;
        }
        let rate_kind = if kind == UsageType::CompletionReasoningTokens {
            UsageType::CompletionTextTokens
        } else {
            kind
        };
        let rate = rates.get(rate_kind).unwrap_or(Decimal::ZERO);
        converted.set(kind, Some(amount * rate));
    }
    converted
}

fn calculate_linear_cost(usage: &Usage, cost_definition: &CostDefinition) -> UsageCost {
    let converted = convert_usage(usage, cost_definition);
    let total_cost = converted.iter().map(|(_, cost)| cost).sum();
    UsageCost {
        usage: converted,
        total_cost,
    }
}

pub(crate) fn decimal_from_json(value: &Value) -> Option<Decimal> {
    match value {
        Value::Number(number) => Decimal::from_str(&number.to_string())
            .or_else(|_| Decimal::from_scientific(&number.to_string()))
            .ok(),
        _ => None,
    }
}

pub(crate) fn output_events<'a>(output: &'a Value) -> Vec<&'a Value> {
    output
        .get("streamEvents")
        .and_then(Value::as_array)
        .map(|events| events.iter().collect())
        .unwrap_or_else(|| vec![output])
}

pub fn reported_inference_port_cost(output: &Value) -> Option<Decimal> {
    output_events(output).into_iter().rev().find_map(|event| {
        let cost = event
            .get("usage")
            .and_then(|usage| usage.get("payg_credits_charged"))
            .or_else(|| {
                event
                    .get("payg_usage")
                    .and_then(|usage| usage.get("payg_credits_charged"))
            })
            .or_else(|| event.get("payg_credits_charged"));
        cost.and_then(decimal_from_json)
            .filter(|cost| *cost >= Decimal::ZERO)
    })
}

pub(crate) fn receipt_usage<'a>(events: &[&'a Value]) -> Vec<&'a Value> {
    events
        .iter()
        .filter_map(|event| {
            event
                .get("usage")
                .filter(|usage| !usage.is_null())
                .or_else(|| {
                    event
                        .get("response")
                        .and_then(|response| response.get("usage"))
                        .filter(|usage| !usage.is_null())
                })
        })
        .collect()
}

pub fn vercel_sonar_cost(output: &Value) -> Option<Decimal> {
    let events = output_events(output);
    receipt_usage(&events).into_iter().rev().find_map(|usage| {
        let cost = usage.get("cost")?;
        let total = cost.get("total_cost").unwrap_or(cost);
        decimal_from_json(total).filter(|cost| *cost >= Decimal::ZERO)
    })
}

pub(crate) fn count_web_searches(output: &Value) -> Decimal {
    let events = output_events(output);
    receipt_usage(&events)
        .into_iter()
        .rev()
        .find_map(|usage| {
            let count = usage
                .get("tool_calls_details")
                .and_then(|details| details.get("search_web"))
                .and_then(|search| search.get("invocation"))
                .or_else(|| {
                    usage
                        .get("server_tool_use_details")
                        .and_then(|details| details.get("web_search_requests"))
                })?;
            let count = decimal_from_json(count)?;
            (count > Decimal::ZERO && count == count.trunc()).then_some(count)
        })
        .unwrap_or(Decimal::ZERO)
}

pub(crate) fn cached_tokens(output: Option<&Value>, modality: &str) -> Decimal {
    let Some(tokens) = output
        .and_then(|output| output.get("realtimeCache"))
        .and_then(|cache| cache.get(format!("{modality}Tokens")))
        .and_then(decimal_from_json)
    else {
        return Decimal::ZERO;
    };
    if tokens.is_sign_positive() {
        tokens
    } else {
        Decimal::ZERO
    }
}

fn count_units(
    rule: &BillingAdjustmentRule,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Decimal {
    match &rule.count_units {
        AdjustmentCount::Zero => Decimal::ZERO,
        AdjustmentCount::GuardrailContentUnits => input
            .and_then(|input| input.guardrail.as_ref())
            .map(|guardrail| guardrail.content_units)
            .unwrap_or(Decimal::ZERO),
        AdjustmentCount::ProviderBillingUnits => input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.units)
            .unwrap_or(Decimal::ZERO),
        AdjustmentCount::RealtimeCachedAudio => cached_tokens(output, "audio"),
        AdjustmentCount::RealtimeCachedImage => cached_tokens(output, "image"),
        AdjustmentCount::WebSearch => output.map(count_web_searches).unwrap_or(Decimal::ZERO),
        AdjustmentCount::Custom(callback) => crate::dynamic::count_units(callback, output, input),
    }
}

pub fn calculate_billing_adjustments(
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
    price_multiplier: Decimal,
) -> Vec<BillingAdjustment> {
    let Some(billing) = definition.billing.as_ref() else {
        return Vec::new();
    };
    billing
        .adjustments
        .iter()
        .filter_map(|rule| {
            let units = count_units(rule, output, input);
            if units.is_zero() {
                return None;
            }
            let unit_cost = match &rule.resolve_unit_cost {
                Some(UnitCostResolution::ProviderBillingUnitCost) => input
                    .and_then(|input| input.provider_billing.as_ref())
                    .map(|billing| billing.unit_cost)
                    .unwrap_or(rule.rate.unit_cost),
                Some(UnitCostResolution::Custom(callback)) => {
                    crate::dynamic::resolve_unit_cost(callback, rule.rate.unit_cost, input)
                }
                None => rule.rate.unit_cost,
            };
            let cost = units * unit_cost;
            Some(BillingAdjustment {
                rule_id: rule.rate.id.clone(),
                kind: rule.rate.kind.clone(),
                unit: rule.rate.unit.clone(),
                units,
                unit_cost,
                cost,
                price: cost * price_multiplier,
            })
        })
        .collect()
}

fn price_from_usage_truthy(price: Option<&PriceFromUsage>) -> bool {
    match price {
        Some(PriceFromUsage::Enabled(value)) => *value,
        Some(PriceFromUsage::Rates(_)) => true,
        None => false,
    }
}

fn reported_total_cost(
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> Option<Decimal> {
    match definition
        .billing
        .as_ref()
        .and_then(|billing| billing.resolve_total_cost.as_ref())?
    {
        TotalCostResolution::ProviderBillingUnits => input
            .and_then(|input| input.provider_billing.as_ref())
            .map(|billing| billing.units),
        TotalCostResolution::GuardrailCost => input
            .and_then(|input| input.guardrail.as_ref())
            .map(|guardrail| guardrail.cost),
        TotalCostResolution::InferencePortReportedCost => {
            output.and_then(reported_inference_port_cost)
        }
        TotalCostResolution::VercelSonarCost => output.and_then(vercel_sonar_cost),
        TotalCostResolution::Custom(callback) => {
            crate::dynamic::resolve_total_cost(callback, output, input)
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageBilling {
    pub cost: UsageCost,
    pub price: UsagePrice,
    pub adjustments: Vec<BillingAdjustment>,
    pub price_definition: PriceDefinition,
    pub cost_variant: Option<String>,
    pub cost_variant_status: CostVariantSelectionStatus,
    pub served_price: Decimal,
}

pub struct UsageBillingInput<'a> {
    pub model: &'a str,
    pub usage: &'a Usage,
    pub served_by: &'a ModelDefinition,
    pub quoted_by: Option<&'a ModelDefinition>,
    pub output: Option<&'a Value>,
    pub input: Option<&'a PricingInput>,
}

fn rate_against(
    _model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> UsageBilling {
    let selection = select_cost_variant(usage, definition, input);
    let cost_variant = selection.name.clone();
    let price_multiplier = get_price_multiplier(definition, cost_variant.as_deref());
    let adjustments = calculate_billing_adjustments(definition, output, input, price_multiplier);
    let adjustment_cost = adjustments
        .iter()
        .map(|adjustment| adjustment.cost)
        .sum::<Decimal>();
    let adjustment_price = adjustments
        .iter()
        .map(|adjustment| adjustment.price)
        .sum::<Decimal>();

    let rates = cost_variant.as_ref().map_or_else(
        || definition.cost.clone(),
        |variant| {
            definition.cost_variants.get(variant).map_or_else(
                || definition.cost.clone(),
                |overlay| merge_rates(&definition.cost, overlay),
            )
        },
    );
    let effective_cost = if definition.bill_media_input_as_text.unwrap_or(false) {
        let text_rate = rates.prompt_text_tokens;
        let mut media_rates = CostDefinition::default();
        if text_rate.is_some() {
            if usage
                .prompt_audio_tokens
                .is_some_and(|amount| !amount.is_zero())
            {
                media_rates.prompt_audio_tokens = text_rate;
            }
            if usage
                .prompt_video_tokens
                .is_some_and(|amount| !amount.is_zero())
            {
                media_rates.prompt_video_tokens = text_rate;
            }
        }
        merge_rates(&media_rates, &rates)
    } else {
        rates
    };
    let usage_cost = calculate_linear_cost(usage, &effective_cost);
    let cost = if adjustment_cost.is_zero() {
        usage_cost.clone()
    } else {
        UsageCost {
            usage: usage_cost.usage.clone(),
            total_cost: usage_cost.total_cost + adjustment_cost,
        }
    };

    let fixed_prices = definition
        .billing
        .as_ref()
        .and_then(|billing| billing.price_from_usage.as_ref());
    let usage_price = match fixed_prices {
        Some(PriceFromUsage::Rates(fixed)) => convert_usage(usage, fixed),
        _ => Usage::from_pairs(
            usage_cost
                .usage
                .iter()
                .map(|(kind, cost)| (kind, cost * price_multiplier)),
        ),
    };
    let token_total_price = usage_price.iter().map(|(_, price)| price).sum::<Decimal>();
    let price = UsagePrice {
        usage: usage_price,
        total_price: round_pollen_ledger_amount(token_total_price + adjustment_price),
    };
    let reported_cost = reported_total_cost(definition, output, input);
    let (cost, price) = match reported_cost {
        Some(reported) => (
            UsageCost {
                usage: Usage::default(),
                total_cost: reported,
            },
            if price_from_usage_truthy(fixed_prices) {
                price
            } else {
                UsagePrice {
                    usage: Usage::default(),
                    total_price: round_pollen_ledger_amount(reported * price_multiplier),
                }
            },
        ),
        None => (cost, price),
    };
    let price_definition = match fixed_prices {
        Some(PriceFromUsage::Rates(fixed)) => fixed.clone(),
        _ => derive_price(&effective_cost, price_multiplier),
    };
    UsageBilling {
        cost,
        price,
        adjustments,
        price_definition,
        cost_variant,
        cost_variant_status: selection.status,
        served_price: Decimal::ZERO,
    }
}

pub fn calculate_usage_billing(input: UsageBillingInput<'_>) -> UsageBilling {
    let UsageBillingInput {
        model,
        usage,
        served_by,
        quoted_by,
        output,
        input: pricing_input,
    } = input;
    let mut served = rate_against(model, usage, served_by, output, pricing_input);
    if let Some(provider_billing) = pricing_input.and_then(|input| input.provider_billing.as_ref())
    {
        let total_cost = provider_billing.units * provider_billing.unit_cost;
        served.cost = UsageCost {
            usage: Usage::default(),
            total_cost,
        };
        served.price = UsagePrice {
            usage: Usage::default(),
            total_price: round_pollen_ledger_amount(
                total_cost * get_price_multiplier(served_by, served.cost_variant.as_deref()),
            ),
        };
    }
    let quoted_by = quoted_by.unwrap_or(served_by);
    if std::ptr::eq(quoted_by, served_by) {
        served.served_price = served.price.total_price;
        return served;
    }

    let quoted = rate_against(model, usage, quoted_by, output, pricing_input);
    let status = if served.cost_variant_status == CostVariantSelectionStatus::SelectorError
        || quoted.cost_variant_status == CostVariantSelectionStatus::SelectorError
    {
        CostVariantSelectionStatus::SelectorError
    } else if served.cost_variant_status == CostVariantSelectionStatus::Unknown
        || quoted.cost_variant_status == CostVariantSelectionStatus::Unknown
    {
        CostVariantSelectionStatus::Unknown
    } else {
        quoted.cost_variant_status
    };
    UsageBilling {
        cost: served.cost,
        price: quoted.price,
        adjustments: served.adjustments,
        price_definition: quoted.price_definition,
        cost_variant: quoted.cost_variant,
        cost_variant_status: status,
        served_price: served.price.total_price,
    }
}

pub fn to_fixed_point(value: Decimal) -> String {
    let formatted = format!("{value:.12}");
    let trimmed = formatted.trim_end_matches('0');
    let trimmed = trimmed.strip_suffix('.').unwrap_or(trimmed);
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn calculate_cost_for_model_definition(
    model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> UsageCost {
    calculate_usage_billing(UsageBillingInput {
        model,
        usage,
        served_by: definition,
        quoted_by: None,
        output,
        input,
    })
    .cost
}

pub fn calculate_price_for_model_definition(
    model: &str,
    usage: &Usage,
    definition: &ModelDefinition,
    output: Option<&Value>,
    input: Option<&PricingInput>,
) -> UsagePrice {
    calculate_usage_billing(UsageBillingInput {
        model,
        usage,
        served_by: definition,
        quoted_by: None,
        output,
        input,
    })
    .price
}

pub fn billing_rules(definition: &ModelDefinition) -> Option<&BillingRules> {
    definition.billing.as_ref()
}
