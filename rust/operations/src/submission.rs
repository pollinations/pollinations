use crate::text;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

pub const CATEGORIES: &[&str] = &[
    "image",
    "video_audio",
    "writing",
    "chat",
    "games",
    "learn",
    "bots",
    "build",
    "business",
];

// The form's platforms; a subset of the frontend APP_PLATFORMS list.
pub const PLATFORMS: &[&str] = &[
    "web",
    "android",
    "ios",
    "desktop",
    "cli",
    "discord",
    "telegram",
    "browser-ext",
    "library",
    "api",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Submission {
    pub name: String,
    pub description: String,
    pub app_url: String,
    pub repo_url: String,
    pub category: String,
    pub language: String,
    pub discord: String,
    pub quest: String,
    pub screenshot_url: String,
    pub platform: String,
    pub emoji: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMetadata {
    pub github_username: Option<String>,
    // Keep the JSON value so numeric and string GitHub IDs both follow
    // the JavaScript String(metadata.githubUserId) conversion.
    pub github_user_id: Value,
    pub submitted_date: Option<String>,
    pub issue_url: Option<String>,
    pub approved_date: Option<String>,
}

fn category_emoji(category: &str) -> &'static str {
    match category {
        "image" => "🖼️",
        "video_audio" => "🎬",
        "writing" => "✍️",
        "chat" => "💬",
        "games" => "🎮",
        "learn" => "📚",
        "bots" => "🤖",
        "build" => "🛠️",
        "business" => "💼",
        _ => "🚀",
    }
}

fn heading_content_start(body: &str, line_start: usize, label: &str) -> Option<usize> {
    let newline = body[line_start..].find('\n')?;
    let newline = line_start + newline;
    let line = &body[line_start..newline];
    let line = line.strip_suffix('\r').unwrap_or(line);
    let rest = line.strip_prefix("### ")?;
    let actual_label = rest.get(..label.len())?;
    if !actual_label.eq_ignore_ascii_case(label) {
        return None;
    }
    let trailing = &rest[label.len()..];
    if !trailing
        .chars()
        .all(|character| character == ' ' || character == '\t')
    {
        return None;
    }
    Some(newline + 1)
}

fn section(body: &str, label: &str) -> String {
    let mut line_start = 0;
    loop {
        if let Some(content_start) = heading_content_start(body, line_start, label) {
            let content_end = body[content_start..]
                .find("\n### ")
                .map(|offset| content_start + offset)
                .unwrap_or(body.len());
            return text::trim(&body[content_start..content_end]).to_string();
        }
        let Some(newline) = body[line_start..].find('\n') else {
            break;
        };
        line_start += newline + 1;
    }
    String::new()
}

fn is_separator(value: &str) -> bool {
    let compact: String = value
        .chars()
        .filter(|character| !text::is_whitespace(*character))
        .collect();
    let mut characters = compact.chars();
    let Some(first) = characters.next() else {
        return false;
    };
    if !matches!(first, '-' | '*' | '_') {
        return false;
    }
    let mut count = 1;
    for character in characters {
        if character != first {
            return false;
        }
        count += 1;
    }
    count >= 3
}

fn line(body: &str, label: &str) -> String {
    let contents = section(body, label);
    for candidate in contents.split('\n') {
        let candidate = candidate.strip_suffix('\r').unwrap_or(candidate);
        if text::trim(candidate).is_empty() {
            continue;
        }
        return if is_separator(candidate) {
            String::new()
        } else {
            candidate.to_string()
        };
    }
    String::new()
}

fn normalize_url(value: &str) -> String {
    let input = text::clean(value, 500);
    if input.is_empty() {
        return String::new();
    }
    let Ok(mut url) = Url::parse(&input) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https") {
        return String::new();
    }
    url.set_fragment(None);
    let normalized = url.to_string();
    normalized
        .strip_suffix('/')
        .unwrap_or(&normalized)
        .to_string()
}

fn normalize_language(value: &str) -> String {
    let cleaned = text::clean(value, 15);
    let language = if cleaned.is_empty() {
        "en"
    } else {
        cleaned.as_str()
    };
    let mut parts = language.split('-');
    let base = parts.next().unwrap_or("");
    let region = parts.next();
    let valid_base =
        (2..=3).contains(&base.len()) && base.bytes().all(|byte| byte.is_ascii_lowercase());
    let valid_region = match region {
        None => true,
        Some(region) => {
            parts.next().is_none()
                && (2..=4).contains(&region.len())
                && region.bytes().all(|byte| byte.is_ascii_alphabetic())
        }
    };
    if valid_base && valid_region {
        language.to_string()
    } else {
        String::new()
    }
}

fn parse_screenshot_url(value: &str) -> String {
    let candidates = Regex::new(r#"https://[^\s<>"')]+"#).expect("valid URL candidate regex");
    let attachment =
        Regex::new(r"^/user-attachments/(?:assets|files)/[^/]+").expect("valid attachment regex");
    let repository_image =
        Regex::new(r"^/[^/]+/[^/]+/[^/]+/.+").expect("valid repository image regex");

    for candidate in candidates.find_iter(value) {
        let Ok(url) = Url::parse(candidate.as_str()) else {
            continue;
        };
        if !url.username().is_empty()
            || !url.password().unwrap_or("").is_empty()
            || url.port().is_some()
        {
            continue;
        }
        let hostname = url.host_str().unwrap_or("");
        let path = url.path();
        let is_attachment = hostname == "github.com" && attachment.is_match(path);
        let is_repository_image =
            hostname == "raw.githubusercontent.com" && repository_image.is_match(path);
        if is_attachment || is_repository_image {
            return url.to_string();
        }
    }
    String::new()
}

pub fn parse_submission(body: &str) -> Submission {
    let name = text::clean(&line(body, "App Name"), 80);
    let description = text::clean(&section(body, "App Description"), 2000);
    let app_url = normalize_url(&line(body, "App URL"));
    let repo_url = normalize_url(&line(body, "GitHub Repository URL"));
    let category = text::clean(&line(body, "App Category"), 30).to_lowercase();
    let platform = text::clean(&line(body, "Platform"), 30).to_lowercase();
    let language = normalize_language(&line(body, "App Language"));
    let discord = text::clean(&line(body, "Discord Username"), 80);
    let quest = text::clean(&line(body, "Quest"), 20);
    let quest = match quest.strip_prefix('#') {
        Some(rest) => rest.trim_start_matches(text::is_whitespace).to_string(),
        None => quest,
    };
    let screenshot_url = parse_screenshot_url(&section(body, "Screenshot"));
    let emoji = category_emoji(&category).to_string();

    Submission {
        name,
        description,
        app_url,
        repo_url,
        category,
        language,
        discord,
        quest,
        screenshot_url,
        platform,
        emoji,
    }
}

pub fn validate_submission(submission: &Submission) -> Vec<String> {
    let mut errors = Vec::new();
    let closing_reference = Regex::new(
        r"(?i)(?-u:\b)(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?-u:\b)\s*:?\s*(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+|#[0-9]+|gh-[0-9]+|https://github\.com/)",
    )
    .expect("valid closing reference regex");
    for (field, value) in [
        ("App Name", &submission.name),
        ("App Description", &submission.description),
    ] {
        if closing_reference.is_match(value) {
            errors.push(format!(
                "{field} can't contain an issue-closing phrase such as \"fixes #123\"; reword it."
            ));
        }
    }
    if submission.name.is_empty() {
        errors.push("App Name is required.".to_string());
    }
    let description_length = text::len(&submission.description);
    if description_length < 20 {
        errors.push(
            "App Description must explain what the app does and how it uses Pollinations."
                .to_string(),
        );
    }
    if description_length > 200 {
        errors.push(format!(
            "App Description is {description_length} characters; the catalog shows 200. Shorten it."
        ));
    }
    if submission.app_url.is_empty() && submission.repo_url.is_empty() {
        errors
            .push("Provide a valid public App URL, a GitHub Repository URL, or both.".to_string());
    }
    if submission.screenshot_url.is_empty() {
        errors.push(
            "Screenshot needs a supported GitHub image URL: upload an image in the Screenshot field or link to a raw.githubusercontent.com repository image."
                .to_string(),
        );
    }
    if !CATEGORIES.contains(&submission.category.as_str()) {
        errors.push("App Category must be selected from the submission form.".to_string());
    }
    if !PLATFORMS.contains(&submission.platform.as_str()) {
        errors.push("Platform must be selected from the submission form.".to_string());
    }
    if submission.language.is_empty() {
        errors.push("App Language must be an ISO language code such as en or pt-BR.".to_string());
    }
    let github_repository =
        Regex::new(r"(?i)^https://github\.com/[^/]+/[^/]+").expect("valid GitHub repository regex");
    if !submission.repo_url.is_empty() && !github_repository.is_match(&submission.repo_url) {
        errors.push("GitHub Repository URL must point to a GitHub repository.".to_string());
    }
    if !submission.quest.is_empty() && !submission.quest.bytes().all(|byte| byte.is_ascii_digit()) {
        errors.push("Quest must be a quest issue number such as #15600.".to_string());
    }
    errors
}

fn normalize_comparable(value: &str) -> String {
    let mut normalized = value.to_lowercase();
    if normalized.ends_with(".git") {
        normalized.truncate(normalized.len() - 4);
    }
    if normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

fn catalog_string<'a>(app: &'a Value, field: &str) -> &'a str {
    app.get(field).and_then(Value::as_str).unwrap_or("")
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Number(number)) => {
            if let Some(value) = number.as_i64() {
                value.to_string()
            } else if let Some(value) = number.as_u64() {
                value.to_string()
            } else if let Some(value) = number.as_f64() {
                if value == 0.0 {
                    "0".to_string()
                } else if value.is_finite() && value.fract() == 0.0 {
                    format!("{value:.0}")
                } else {
                    value.to_string()
                }
            } else {
                number.to_string()
            }
        }
        Some(Value::String(value)) => value.clone(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_string(Some(value))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

pub fn find_catalog_duplicate<'a>(
    submission: &Submission,
    apps: &'a [Value],
    github_user_id: impl ToString,
) -> Option<&'a Value> {
    let app_url = normalize_comparable(&submission.app_url);
    let repo_url = normalize_comparable(&submission.repo_url);
    let name = normalize_comparable(&submission.name);
    let github_user_id = github_user_id.to_string();

    apps.iter().find(|app| {
        let url_matches =
            !app_url.is_empty() && normalize_comparable(catalog_string(app, "url")) == app_url;
        let repo_matches = !repo_url.is_empty()
            && normalize_comparable(catalog_string(app, "repositoryUrl")) == repo_url;
        let name_matches = !name.is_empty()
            && !github_user_id.is_empty()
            && normalize_comparable(catalog_string(app, "name")) == name
            && js_string(app.get("githubUserId")) == github_user_id;
        url_matches || repo_matches || name_matches
    })
}

fn null_if_empty(value: &str) -> Value {
    if value.is_empty() {
        Value::Null
    } else {
        Value::String(value.to_string())
    }
}

pub fn build_app(submission: &Submission, metadata: &AppMetadata) -> Value {
    json!({
        "emoji": submission.emoji.clone(),
        "name": submission.name.clone(),
        "url": null_if_empty(&submission.app_url),
        "description": submission.description.clone(),
        "language": submission.language.clone(),
        "category": submission.category.clone(),
        "platform": submission.platform.clone(),
        "githubUsername": metadata.github_username.clone(),
        "githubUserId": js_string(Some(&metadata.github_user_id)),
        "repositoryUrl": null_if_empty(&submission.repo_url),
        "repositoryStars": null,
        "discordUsername": null_if_empty(&submission.discord),
        "other": null,
        "submittedDate": metadata.submitted_date.clone(),
        "issueUrl": metadata.issue_url.clone(),
        "approvedDate": metadata.approved_date.clone(),
        "byop": false,
        "requests24h": 0
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_submission() -> Submission {
        Submission {
            name: "Example".to_string(),
            description: "An example app that uses Pollinations.".to_string(),
            app_url: "https://example.com".to_string(),
            repo_url: "https://github.com/octocat/example".to_string(),
            category: "chat".to_string(),
            language: "en".to_string(),
            discord: String::new(),
            quest: String::new(),
            screenshot_url: "https://github.com/user-attachments/assets/abc/image.png".to_string(),
            platform: "web".to_string(),
            emoji: "💬".to_string(),
        }
    }

    #[test]
    fn parses_markdown_and_normalizes_fields() {
        let body = r#"### App Name
Example | App
### App Description
A useful app for Pollinations users.
### App URL
https://example.com/path/#fragment
### GitHub Repository URL
https://github.com/octocat/example.git
### App Category
CHAT
### Platform
WEB
### App Language
pt-BR
### Discord Username
_No response_
### Quest

---

notes
### Screenshot
![shot](https://github.com/user-attachments/assets/abc/image.png)
"#;
        let parsed = parse_submission(body);
        assert_eq!(parsed.name, "Example App");
        assert_eq!(parsed.description, "A useful app for Pollinations users.");
        assert_eq!(parsed.app_url, "https://example.com/path");
        assert_eq!(parsed.repo_url, "https://github.com/octocat/example.git");
        assert_eq!(parsed.category, "chat");
        assert_eq!(parsed.platform, "web");
        assert_eq!(parsed.language, "pt-BR");
        assert_eq!(parsed.discord, "");
        assert_eq!(parsed.quest, "");
        assert_eq!(parsed.emoji, "💬");
        assert_eq!(
            parsed.screenshot_url,
            "https://github.com/user-attachments/assets/abc/image.png"
        );
    }

    #[test]
    fn validates_submission_errors() {
        assert!(validate_submission(&valid_submission()).is_empty());

        let mut closing = valid_submission();
        closing.name = "Fixes #123".to_string();
        assert_eq!(
            validate_submission(&closing),
            vec![
                "App Name can't contain an issue-closing phrase such as \"fixes #123\"; reword it."
                    .to_string()
            ]
        );

        let mut unicode_boundary = valid_submission();
        unicode_boundary.name = "éFixes #123".to_string();
        assert_eq!(
            validate_submission(&unicode_boundary),
            vec![
                "App Name can't contain an issue-closing phrase such as \"fixes #123\"; reword it."
                    .to_string()
            ]
        );

        let mut long = valid_submission();
        long.description = "x".repeat(201);
        assert!(validate_submission(&long).contains(
            &"App Description is 201 characters; the catalog shows 200. Shorten it.".to_string()
        ));

        let mut invalid = valid_submission();
        invalid.name.clear();
        invalid.description = "short".to_string();
        invalid.app_url.clear();
        invalid.repo_url.clear();
        invalid.screenshot_url.clear();
        invalid.category = "invalid".to_string();
        invalid.platform = "invalid".to_string();
        invalid.language.clear();
        invalid.quest = "abc".to_string();
        assert_eq!(
            validate_submission(&invalid),
            vec![
                "App Name is required.".to_string(),
                "App Description must explain what the app does and how it uses Pollinations."
                    .to_string(),
                "Provide a valid public App URL, a GitHub Repository URL, or both.".to_string(),
                "Screenshot needs a supported GitHub image URL: upload an image in the Screenshot field or link to a raw.githubusercontent.com repository image."
                    .to_string(),
                "App Category must be selected from the submission form.".to_string(),
                "Platform must be selected from the submission form.".to_string(),
                "App Language must be an ISO language code such as en or pt-BR.".to_string(),
                "Quest must be a quest issue number such as #15600.".to_string(),
            ]
        );

        let mut bad_repo = valid_submission();
        bad_repo.repo_url = "https://example.com/repo".to_string();
        assert!(validate_submission(&bad_repo)
            .contains(&"GitHub Repository URL must point to a GitHub repository.".to_string()));
    }

    #[test]
    fn finds_catalog_duplicates_by_url_repo_and_owner_name() {
        let apps = vec![json!({
            "name": "Example",
            "url": "https://example.com",
            "repositoryUrl": "https://github.com/octocat/example",
            "githubUserId": "42"
        })];
        let mut submission = valid_submission();
        submission.app_url = "https://example.com/".to_string();
        assert!(find_catalog_duplicate(&submission, &apps, 42).is_some());

        submission.app_url.clear();
        submission.repo_url = "https://github.com/octocat/example.git".to_string();
        assert!(find_catalog_duplicate(&submission, &apps, 42).is_some());

        submission.repo_url.clear();
        submission.name = "example".to_string();
        assert!(find_catalog_duplicate(&submission, &apps, 42).is_some());
        assert!(find_catalog_duplicate(&submission, &apps, 43).is_none());
    }

    #[test]
    fn builds_the_catalog_shape() {
        let metadata = AppMetadata {
            github_username: Some("octocat".to_string()),
            github_user_id: json!(123),
            submitted_date: Some("2026-01-01".to_string()),
            issue_url: Some("https://github.com/pollinations/pollinations/issues/1".to_string()),
            approved_date: None,
        };
        assert_eq!(
            build_app(&valid_submission(), &metadata),
            json!({
                "emoji": "💬",
                "name": "Example",
                "url": "https://example.com",
                "description": "An example app that uses Pollinations.",
                "language": "en",
                "category": "chat",
                "platform": "web",
                "githubUsername": "octocat",
                "githubUserId": "123",
                "repositoryUrl": "https://github.com/octocat/example",
                "repositoryStars": null,
                "discordUsername": null,
                "other": null,
                "submittedDate": "2026-01-01",
                "issueUrl": "https://github.com/pollinations/pollinations/issues/1",
                "approvedDate": null,
                "byop": false,
                "requests24h": 0
            })
        );
    }
}
