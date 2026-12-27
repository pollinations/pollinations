use crate::text;
use serde_json::Value;
use std::collections::HashMap;

const REQUIRED_STRING_FIELDS: &[&str] = &["emoji", "name", "description", "category", "platform"];
const NULLABLE_STRING_FIELDS: &[&str] = &[
    "url",
    "language",
    "githubUsername",
    "githubUserId",
    "repositoryUrl",
    "discordUsername",
    "other",
    "submittedDate",
    "issueUrl",
    "approvedDate",
];
const OPTIONAL_NULLABLE_STRING_FIELDS: &[&str] = &["screenshotUrl"];
const REQUIRED_FIELDS: &[&str] = &[
    "emoji",
    "name",
    "description",
    "category",
    "platform",
    "url",
    "language",
    "githubUsername",
    "githubUserId",
    "repositoryUrl",
    "discordUsername",
    "other",
    "submittedDate",
    "issueUrl",
    "approvedDate",
    "repositoryStars",
    "byop",
    "requests24h",
];

fn is_required_field(field: &str) -> bool {
    REQUIRED_FIELDS.contains(&field)
}

fn is_catalog_field(field: &str) -> bool {
    is_required_field(field) || OPTIONAL_NULLABLE_STRING_FIELDS.contains(&field)
}

fn is_non_negative_integer(value: &Value) -> bool {
    let Value::Number(number) = value else {
        return false;
    };
    if let Some(integer) = number.as_i64() {
        return integer >= 0;
    }
    if number.as_u64().is_some() {
        return true;
    }
    number
        .as_f64()
        .is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number >= 0.0)
}

fn valid_screenshot_url(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://media.pollinations.ai/") else {
        return false;
    };
    let Some(first) = rest.chars().next() else {
        return false;
    };
    if matches!(first, '/' | '?' | '#') || text::is_whitespace(first) {
        return false;
    }
    !rest.chars().any(text::is_whitespace)
}

pub fn validate_apps<'a>(apps: &'a Value, file_path: &str) -> Result<&'a Value, String> {
    let entries = apps
        .as_array()
        .ok_or_else(|| format!("{file_path} must contain an array"))?;

    for (index, app) in entries.iter().enumerate() {
        let label = format!("{file_path}[{index}]");
        let object = app
            .as_object()
            .ok_or_else(|| format!("{label} must be an object"))?;

        for field in object.keys() {
            if !is_catalog_field(field) {
                return Err(format!("{label}.{field} is not a catalog field"));
            }
        }
        for field in REQUIRED_FIELDS {
            if !object.contains_key(*field) {
                return Err(format!("{label}.{field} is required"));
            }
        }
        for field in REQUIRED_STRING_FIELDS {
            let valid = object
                .get(*field)
                .and_then(Value::as_str)
                .is_some_and(|value| !text::trim(value).is_empty());
            if !valid {
                return Err(format!("{label}.{field} must be a non-empty string"));
            }
        }
        for field in NULLABLE_STRING_FIELDS
            .iter()
            .chain(OPTIONAL_NULLABLE_STRING_FIELDS.iter())
        {
            let Some(value) = object.get(*field) else {
                continue;
            };
            if value.is_null() {
                continue;
            }
            if !value
                .as_str()
                .is_some_and(|value| !text::trim(value).is_empty())
            {
                return Err(format!(
                    "{label}.{field} must be null or a non-empty string"
                ));
            }
        }
        if let Some(screenshot_url) = object.get("screenshotUrl").and_then(Value::as_str) {
            if !screenshot_url.is_empty() && !valid_screenshot_url(screenshot_url) {
                return Err(format!(
                    "{label}.screenshotUrl must use https://media.pollinations.ai/"
                ));
            }
        }
        if !object
            .get("repositoryStars")
            .is_some_and(|value| value.is_null() || is_non_negative_integer(value))
        {
            return Err(format!(
                "{label}.repositoryStars must be null or a non-negative integer"
            ));
        }
        if !matches!(object.get("byop"), Some(Value::Bool(_))) {
            return Err(format!("{label}.byop must be a boolean"));
        }
        if !object
            .get("requests24h")
            .is_some_and(is_non_negative_integer)
        {
            return Err(format!(
                "{label}.requests24h must be a non-negative integer"
            ));
        }
    }

    // One row per submission: duplicate issue/name rows split metrics.
    let mut submissions: HashMap<String, usize> = HashMap::new();
    for (index, app) in entries.iter().enumerate() {
        let object = app.as_object().expect("validated app must be an object");
        let issue_url = object.get("issueUrl").and_then(Value::as_str).unwrap_or("");
        if issue_url.is_empty() {
            continue;
        }
        let name = object.get("name").and_then(Value::as_str).unwrap_or("");
        let identity = format!("{issue_url}::{}", text::trim(name).to_lowercase());
        if let Some(first) = submissions.get(&identity) {
            return Err(format!(
                "{file_path}[{index}] duplicates {file_path}[{first}]: {name} is already listed for {issue_url}"
            ));
        }
        submissions.insert(identity, index);
    }

    Ok(apps)
}

pub fn parse_apps(input: &str, file_path: &str) -> Result<Value, String> {
    let apps: Value = serde_json::from_str(input).map_err(|error| error.to_string())?;
    validate_apps(&apps, file_path)?;
    Ok(apps)
}

pub fn stringify_apps(apps: &Value, file_path: &str) -> Result<String, String> {
    validate_apps(apps, file_path)?;
    let mut output = serde_json::to_string_pretty(apps).map_err(|error| error.to_string())?;
    output.push('\n');
    Ok(output)
}

pub fn prepend_app(apps: &Value, app: Value, file_path: &str) -> Result<Value, String> {
    validate_apps(apps, file_path)?;
    let mut entries = apps
        .as_array()
        .cloned()
        .ok_or_else(|| format!("{file_path} must contain an array"))?;
    entries.insert(0, app);
    let result = Value::Array(entries);
    validate_apps(&result, file_path)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn valid_app() -> Value {
        json!({
            "emoji": "💬",
            "name": "Example",
            "url": "https://example.com",
            "description": "An example app.",
            "language": "en",
            "category": "chat",
            "platform": "web",
            "githubUsername": "octocat",
            "githubUserId": "42",
            "repositoryUrl": "https://github.com/octocat/example",
            "repositoryStars": null,
            "discordUsername": null,
            "other": null,
            "submittedDate": "2026-01-01",
            "issueUrl": "https://github.com/pollinations/pollinations/issues/1",
            "approvedDate": "2026-01-02",
            "byop": false,
            "requests24h": 0,
            "screenshotUrl": "https://media.pollinations.ai/abc"
        })
    }

    #[test]
    fn accepts_and_round_trips_a_valid_catalog() {
        let apps = json!([valid_app()]);
        assert!(validate_apps(&apps, "app.json").is_ok());
        let serialized = stringify_apps(&apps, "app.json").unwrap();
        assert!(serialized.ends_with('\n'));
        assert_eq!(parse_apps(&serialized, "app.json").unwrap(), apps);
    }

    #[test]
    fn rejects_unknown_missing_and_invalid_fields() {
        let mut unknown = valid_app();
        unknown
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), json!(true));
        assert_eq!(
            validate_apps(&json!([unknown]), "app.json").unwrap_err(),
            "app.json[0].extra is not a catalog field"
        );

        let mut missing = valid_app();
        missing.as_object_mut().unwrap().remove("name");
        assert_eq!(
            validate_apps(&json!([missing]), "app.json").unwrap_err(),
            "app.json[0].name is required"
        );

        let mut empty = valid_app();
        empty
            .as_object_mut()
            .unwrap()
            .insert("description".into(), json!("  "));
        assert_eq!(
            validate_apps(&json!([empty]), "app.json").unwrap_err(),
            "app.json[0].description must be a non-empty string"
        );

        let mut screenshot = valid_app();
        screenshot
            .as_object_mut()
            .unwrap()
            .insert("screenshotUrl".into(), json!("https://example.com/a.png"));
        assert_eq!(
            validate_apps(&json!([screenshot]), "app.json").unwrap_err(),
            "app.json[0].screenshotUrl must use https://media.pollinations.ai/"
        );
    }

    #[test]
    fn validates_nullable_and_numeric_fields() {
        let mut app = valid_app();
        {
            let object = app.as_object_mut().unwrap();
            object.insert("repositoryStars".into(), json!(1.0));
            object.insert("requests24h".into(), json!(2.0));
            object.insert("screenshotUrl".into(), Value::Null);
        }
        assert!(validate_apps(&json!([app.clone()]), "app.json").is_ok());

        app.as_object_mut()
            .unwrap()
            .insert("repositoryStars".into(), json!(-1));
        assert_eq!(
            validate_apps(&json!([app.clone()]), "app.json").unwrap_err(),
            "app.json[0].repositoryStars must be null or a non-negative integer"
        );
        {
            let object = app.as_object_mut().unwrap();
            object.insert("repositoryStars".into(), Value::Null);
            object.insert("requests24h".into(), json!(1.5));
        }
        assert_eq!(
            validate_apps(&json!([app]), "app.json").unwrap_err(),
            "app.json[0].requests24h must be a non-negative integer"
        );
    }

    #[test]
    fn rejects_duplicate_issue_and_name_rows() {
        let mut second = valid_app();
        second
            .as_object_mut()
            .unwrap()
            .insert("name".into(), json!("  example  "));
        assert_eq!(
            validate_apps(&json!([valid_app(), second]), "app.json").unwrap_err(),
            "app.json[1] duplicates app.json[0]:   example   is already listed for https://github.com/pollinations/pollinations/issues/1"
        );
    }

    #[test]
    fn prepend_validates_the_new_catalog() {
        let apps = json!([valid_app()]);
        let mut new_app = valid_app();
        new_app
            .as_object_mut()
            .unwrap()
            .insert("name".into(), json!("New app"));
        new_app
            .as_object_mut()
            .unwrap()
            .insert("issueUrl".into(), Value::Null);
        let result = prepend_app(&apps, new_app, "app.json").unwrap();
        assert_eq!(result[0]["name"], "New app");
        assert_eq!(result.as_array().unwrap().len(), 2);
    }
}
