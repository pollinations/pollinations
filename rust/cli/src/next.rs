use serde_json::{json, Map, Value};

use crate::{
    config::Config,
    emit_json, get_json,
    output::{print_object, print_table, OutputMode},
    string_array, string_field, CliError, CliResult, ImageArgs, ModelsArgs,
};

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
}

fn number_field(value: &Value, field: &str) -> Option<f64> {
    value.get(field).and_then(number)
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty() && value != "0",
        _ => false,
    }
}

fn catalog_path(args: &ModelsArgs, stats: bool) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if let Some(search) = args.query.as_deref() {
        query.append_pair("query", search);
    }
    if let Some(source) = args.source {
        query.append_pair("source", source.as_str());
    }
    if let Some(reliability) = args.reliability {
        query.append_pair("reliability", reliability.as_str());
    } else if stats {
        query.append_pair("reliability", "all");
    }
    let query = query.finish();
    if query.is_empty() {
        "/models".to_string()
    } else {
        format!("/models?{query}")
    }
}

async fn catalog(
    args: &ModelsArgs,
    config: &Config,
    key: Option<&str>,
    stats: bool,
) -> CliResult<Vec<Value>> {
    let client = reqwest::Client::new();
    let resolved_key = config.resolve_api_key(key).filter(|key| !key.is_empty());
    let value = get_json(
        &client,
        &config.base_url,
        &catalog_path(args, stats),
        resolved_key.as_deref(),
    )
    .await
    .map_err(|error| CliError::new(format!("Failed to fetch models: {}", error.message)))?;
    let mut models = value
        .as_array()
        .cloned()
        .ok_or_else(|| CliError::new("Failed to fetch models: expected an array"))?;
    let model_type = args.model_type.as_str();
    models.retain(|model| {
        model_type == "all" || model.get("category").and_then(Value::as_str) == Some(model_type)
    });
    if args.voices {
        models.retain(|model| {
            model
                .get("voices")
                .and_then(Value::as_array)
                .is_some_and(|voices| !voices.is_empty())
        });
    }
    Ok(models)
}

pub(crate) async fn models_stats(
    args: ModelsArgs,
    config: &Config,
    key: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    if !(1..=10_080).contains(&args.window) {
        return Err(CliError::new(
            "--window must be an integer between 1 and 10080",
        ));
    }
    let client = reqwest::Client::new();
    let path = format!("/models/status?minutes={}", args.window);
    let value = get_json(&client, &config.base_url, &path, None)
        .await
        .map_err(|error| CliError::new(format!("Failed to fetch stats: {}", error.message)))?;
    let rows = value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| CliError::new("Failed to fetch stats: expected data rows"))?;
    let filtered = args.model_type.as_str() != "all"
        || args.query.is_some()
        || args.source.is_some()
        || args.reliability.is_some()
        || args.voices;
    let categories = if filtered {
        let models = catalog(&args, config, key, true).await?;
        Some(
            models
                .iter()
                .filter_map(|model| {
                    Some((
                        string_field(model, "name")?.to_string(),
                        string_field(model, "category")?.to_string(),
                    ))
                })
                .collect::<std::collections::BTreeMap<_, _>>(),
        )
    } else {
        None
    };
    let valid = rows
        .into_iter()
        .filter(|row| truthy(row.get("is_rollup")))
        .filter(|row| {
            let model = string_field(row, "model").unwrap_or("undefined");
            let requests = number_field(row, "total_requests").unwrap_or(0.0);
            model != "undefined"
                && requests > 1.0
                && categories
                    .as_ref()
                    .is_none_or(|categories| categories.contains_key(model))
        })
        .collect::<Vec<_>>();

    if mode == OutputMode::Json {
        return emit_json(&valid);
    }
    if valid.is_empty() {
        eprintln!("No results.");
        return Ok(());
    }
    let mut headers = vec!["model"];
    if categories.is_some() {
        headers.push("type");
    } else {
        headers.push("event");
    }
    headers.extend(["requests", "err%", "avg"]);
    let rows = valid
        .iter()
        .map(|row| {
            let model = string_field(row, "model").unwrap_or("-").to_string();
            let category = if let Some(categories) = categories.as_ref() {
                categories
                    .get(string_field(row, "model").unwrap_or(""))
                    .cloned()
                    .unwrap_or_else(|| "-".to_string())
            } else {
                string_field(row, "event_type")
                    .unwrap_or("")
                    .replacen("generate.", "", 1)
            };
            let requests = number_field(row, "total_requests").unwrap_or(0.0);
            let errors = number_field(row, "errors_5xx").unwrap_or(0.0);
            let error_percent = if requests > 0.0 {
                errors / requests * 100.0
            } else {
                0.0
            };
            let average = number_field(row, "avg_latency_ms").unwrap_or(0.0) / 1000.0;
            vec![
                model,
                category,
                format!("{}", requests as u64),
                format!("{error_percent:.1}%"),
                format!("{average:.1}s"),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&headers, &rows);
    Ok(())
}

fn find_media_model(models: &[Value], name: &str) -> Option<Value> {
    models
        .iter()
        .find(|model| {
            string_field(model, "name") == Some(name)
                || string_array(model.get("aliases"))
                    .iter()
                    .any(|alias| alias == name)
        })
        .cloned()
}

fn duration_rejection(model: &Value, duration: u64) -> Option<String> {
    let name = string_field(model, "name").unwrap_or("unknown");
    if let Some(allowed) = model
        .get("allowed_durations")
        .and_then(Value::as_array)
        .filter(|allowed| !allowed.is_empty())
    {
        if !allowed
            .iter()
            .filter_map(number)
            .any(|allowed| allowed == duration as f64)
        {
            return Some(format!(
                "--duration {duration} is not one of {name}'s allowed values: {}",
                allowed
                    .iter()
                    .map(display_number)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }
    if let Some(minimum) = number_field(model, "min_duration") {
        if (duration as f64) < minimum {
            return Some(format!(
                "--duration {duration} is below {name}'s minimum of {}",
                display_number(model.get("min_duration").unwrap())
            ));
        }
    }
    if let Some(maximum) = number_field(model, "max_duration") {
        if (duration as f64) > maximum {
            return Some(format!(
                "--duration {duration} is above {name}'s maximum of {}",
                display_number(model.get("max_duration").unwrap())
            ));
        }
    }
    None
}

async fn media_models(config: &Config, key: Option<&str>) -> CliResult<Vec<Value>> {
    let client = reqwest::Client::new();
    let value = get_json(&client, &config.base_url, "/image/models", key)
        .await
        .map_err(|error| {
            CliError::new(format!("Failed to fetch model pricing: {}", error.message))
        })?;
    value
        .as_array()
        .cloned()
        .ok_or_else(|| CliError::new("Failed to fetch model pricing: expected an array"))
}

fn json_number(value: f64) -> Value {
    if value.is_finite()
        && value.fract() == 0.0
        && value >= i64::MIN as f64
        && value <= i64::MAX as f64
    {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn push_estimate_line(
    lines: &mut Vec<Value>,
    field: &str,
    price: f64,
    declared: Option<&Value>,
    quantity: f64,
    unit: &str,
) {
    let declared_quantity = declared
        .and_then(|declared| declared.get("quantity"))
        .and_then(number)
        .unwrap_or(1.0);
    let unit_rate = price * declared_quantity;
    lines.push(json!({
        "field": field,
        "rate": json_number(unit_rate),
        "quantity": json_number(quantity),
        "unit": unit,
        "cost": json_number(unit_rate * quantity),
    }));
}

fn round4(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }
    let exponent = value.abs().log10().floor() as i32;
    let decimals = (3 - exponent).max(0) as usize;
    let formatted = format!("{value:.decimals$}");
    formatted
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_string()
}

fn display_number(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaKind {
    Image,
    Video,
}

impl MediaKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
        }
    }
}

pub(crate) struct MediaEstimateArgs {
    pub(crate) kind: MediaKind,
    pub(crate) model: String,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
    pub(crate) resolution: Option<String>,
    pub(crate) duration: Option<u64>,
    pub(crate) audio: bool,
    pub(crate) images: Vec<String>,
    pub(crate) safe: bool,
}

pub(crate) async fn image_estimate(
    args: ImageArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    media_estimate(
        MediaEstimateArgs {
            kind: MediaKind::Image,
            model: args.model,
            width: args.width,
            height: args.height,
            resolution: args.resolution,
            duration: None,
            audio: false,
            images: args.images,
            safe: args.safe,
        },
        config,
        key_override,
        mode,
    )
    .await
}

pub(crate) async fn media_estimate(
    args: MediaEstimateArgs,
    config: &Config,
    key_override: Option<&str>,
    mode: OutputMode,
) -> CliResult<()> {
    let kind = args.kind.as_str();
    let anonymous = media_models(config, None).await?;
    let mut model = find_media_model(&anonymous, &args.model);
    if model.is_none() {
        if let Some(key) = config
            .resolve_api_key(key_override)
            .filter(|key| !key.is_empty())
        {
            let keyed = media_models(config, Some(&key)).await?;
            model = find_media_model(&keyed, &args.model);
        }
    }
    let Some(model) = model else {
        return Err(CliError::new(format!(
            "Unknown {kind} model: {}. Run: polli models --type {kind}",
            args.model
        )));
    };
    if args.kind == MediaKind::Video {
        if let Some(duration) = args.duration {
            if let Some(rejection) = duration_rejection(&model, duration) {
                return Err(CliError::new(rejection));
            }
        }
    }
    if let Some(resolution) = args.resolution.as_deref() {
        let resolutions = string_array(model.get("resolutions"));
        if !resolutions.iter().any(|candidate| candidate == resolution) {
            return Err(CliError::new(format!(
                "--resolution {resolution} is not one of {}'s resolutions: {}",
                string_field(&model, "name").unwrap_or(&args.model),
                if resolutions.is_empty() {
                    "none listed".to_string()
                } else {
                    resolutions.join(", ")
                }
            )));
        }
    }

    let variants = model
        .get("pricing_variants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut selected_variant = None;
    if let Some(tier) = args.resolution.as_deref() {
        let mut names = Vec::new();
        if !args.images.is_empty() {
            names.push(format!("{tier}_image"));
        }
        names.push(tier.to_string());
        names.push(format!("medium_{tier}"));
        for name in names {
            if let Some(variant) = variants
                .iter()
                .find(|variant| string_field(variant, "name") == Some(name.as_str()))
            {
                selected_variant = Some(variant.clone());
                break;
            }
        }
    }
    let pricing = selected_variant
        .as_ref()
        .and_then(|variant| variant.get("pricing"))
        .and_then(Value::as_object)
        .cloned()
        .or_else(|| model.get("pricing").and_then(Value::as_object).cloned())
        .unwrap_or_else(Map::new);
    let rate = |field: &str| pricing.get(field).and_then(number);
    let per_image = if args.kind == MediaKind::Video {
        rate("completionVideoTokens").is_none()
    } else {
        model
            .get("flat_rate")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| rate("promptTextTokens").is_none())
    };
    let duration = args
        .duration
        .map(|duration| duration as f64)
        .or_else(|| number_field(&model, "default_duration"));
    let width = args.width.unwrap_or(1024) as f64;
    let height = args.height.unwrap_or(1024) as f64;
    let references = args.images.len() as f64;
    let mut lines = Vec::new();
    let mut unpriced = Vec::new();
    for (field, value) in &pricing {
        if field == "currency" {
            continue;
        }
        let Some(price) = number(value) else {
            continue;
        };
        let declared = model
            .get("pricing_units")
            .and_then(Value::as_object)
            .and_then(|units| units.get(field));
        let declared_unit = declared
            .and_then(|declared| declared.get("unit"))
            .and_then(Value::as_str);
        match field.as_str() {
            "completionImageTokens" if declared_unit == Some("megapixel") => {
                push_estimate_line(
                    &mut lines,
                    field,
                    price,
                    declared,
                    width * height / 1_000_000.0,
                    "megapixel",
                );
            }
            "completionImageTokens" if per_image => {
                push_estimate_line(&mut lines, field, price, declared, 1.0, "image");
            }
            "promptImageTokens" if references == 0.0 => {}
            "promptImageTokens" if per_image && declared.is_none() => {
                push_estimate_line(
                    &mut lines,
                    field,
                    price,
                    declared,
                    references,
                    "input image",
                );
            }
            "completionVideoSeconds" if duration.is_some_and(|duration| duration != 0.0) => {
                push_estimate_line(
                    &mut lines,
                    field,
                    price,
                    declared,
                    duration.unwrap(),
                    "second",
                );
            }
            "completionAudioSeconds" if duration.is_some_and(|duration| duration != 0.0) => {
                if args.audio {
                    push_estimate_line(
                        &mut lines,
                        field,
                        price,
                        declared,
                        duration.unwrap(),
                        "audio second",
                    );
                }
            }
            "promptVideoSeconds" => {}
            _ => unpriced.push(field.clone()),
        }
    }
    if let Some(adjustments) = model.get("pricing_adjustments").and_then(Value::as_array) {
        for fee in adjustments {
            let name = string_field(fee, "name").unwrap_or("adjustment");
            if string_field(fee, "unit") != Some("generation") {
                unpriced.push(name.to_string());
                continue;
            }
            let price = number_field(fee, "price").unwrap_or(0.0);
            let quantity = number_field(fee, "quantity").unwrap_or(1.0);
            let unit_rate = price / quantity;
            lines.push(json!({
                "field": name,
                "rate": json_number(unit_rate),
                "quantity": 1,
                "unit": "generation",
                "cost": json_number(unit_rate),
            }));
        }
    }
    if string_array(model.get("required_safety")).len() > 0 || args.safe {
        unpriced.push("safety checks".to_string());
    }
    let total = if unpriced.is_empty() && !lines.is_empty() {
        Some(
            lines
                .iter()
                .filter_map(|line| line.get("cost"))
                .filter_map(number)
                .sum(),
        )
    } else {
        None
    };
    let mut notes = vec!["The final charge uses the usage the provider reports.".to_string()];
    if !unpriced.is_empty() {
        notes.insert(
            0,
            format!("Not included in the estimate ({}).", unpriced.join(", ")),
        );
    }
    if lines.is_empty() && unpriced.is_empty() {
        notes.insert(0, "This model lists no price.".to_string());
    }
    let others = variants
        .iter()
        .filter(|variant| Some(*variant) != selected_variant.as_ref())
        .filter_map(|variant| string_field(variant, "label"))
        .collect::<Vec<_>>();
    if !others.is_empty() {
        notes.push(format!("Other rates apply for: {}.", others.join(", ")));
    }
    let note = notes.join(" ");
    if mode == OutputMode::Json {
        return emit_json(&json!({
            "model": string_field(&model, "name"),
            "pollen": total.map(json_number).unwrap_or(Value::Null),
            "lines": lines,
            "unpriced": unpriced,
            "note": note,
        }));
    }
    let breakdown = lines
        .iter()
        .map(|line| {
            let quantity = number_field(line, "quantity").unwrap_or(0.0);
            let rate = number_field(line, "rate").unwrap_or(0.0);
            format!(
                "{} {} × {} ({})",
                round4(quantity),
                string_field(line, "unit").unwrap_or(""),
                round4(rate),
                string_field(line, "field").unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let rates = pricing
        .iter()
        .filter(|(field, _)| field.as_str() != "currency")
        .map(|(field, value)| format!("{field}={}", display_number(value)))
        .collect::<Vec<_>>()
        .join(" ");
    print_object(&json!({
        "model": string_field(&model, "name"),
        "estimate": total.map(|total| format!("${}", round4(total))).unwrap_or_else(|| "unknown".to_string()),
        "breakdown": (!breakdown.is_empty()).then_some(breakdown),
        "rates": rates,
        "note": note,
    }));
    Ok(())
}
