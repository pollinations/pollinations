use serde_json::{json, Value};
use std::{
    env, fs,
    path::PathBuf,
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT_CATALOG: AtomicUsize = AtomicUsize::new(0);

struct CatalogFile {
    path: PathBuf,
}

impl CatalogFile {
    fn new(contents: String) -> Self {
        let id = NEXT_CATALOG.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!(
            "pollinations-operations-cli-{}-{id}.json",
            std::process::id()
        ));
        fs::write(&path, contents).expect("write temporary catalog");
        Self { path }
    }

    fn arg(&self) -> &str {
        self.path.to_str().expect("UTF-8 temporary path")
    }

    fn contents(&self) -> String {
        fs::read_to_string(&self.path).expect("read temporary catalog")
    }
}

impl Drop for CatalogFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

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

fn app_with_identity(name: &str, issue: &str) -> Value {
    let mut app = valid_app();
    let object = app.as_object_mut().unwrap();
    object.insert("name".into(), json!(name));
    object.insert("issueUrl".into(), json!(issue));
    app
}

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_pollinations-operations"))
        .args(args)
        .env_remove("NEW_APP")
        .output()
        .expect("run CLI")
}

fn run_with_new_app(args: &[&str], new_app: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_pollinations-operations"))
        .args(args)
        .env("NEW_APP", new_app)
        .output()
        .expect("run CLI with NEW_APP")
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn validate_accepts_a_valid_catalog() {
    let catalog = CatalogFile::new(json!([valid_app()]).to_string());
    let output = run(&["validate", catalog.arg()]);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        stdout(&output),
        format!("Validated 1 apps in {}\n", catalog.path.display())
    );
    assert!(output.stderr.is_empty());
}

#[test]
fn validate_rejects_an_invalid_catalog() {
    let catalog = CatalogFile::new(json!([{ "name": "Broken" }]).to_string());
    let output = run(&["validate", catalog.arg()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(stderr(&output).contains("emoji is required"));
    assert!(stderr(&output).contains(catalog.arg()));
}

#[test]
fn validate_rejects_a_duplicate_catalog() {
    let mut second = valid_app();
    second
        .as_object_mut()
        .unwrap()
        .insert("name".into(), json!("  example  "));
    let catalog = CatalogFile::new(json!([valid_app(), second]).to_string());
    let output = run(&["validate", catalog.arg()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(stderr(&output).contains("duplicates"));
    assert!(stderr(&output).contains("already listed"));
}

#[test]
fn validate_reports_json_and_filesystem_errors() {
    let malformed = CatalogFile::new("{not json".to_string());
    let output = run(&["validate", malformed.arg()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(!stderr(&output).is_empty());

    let missing = env::temp_dir().join(format!(
        "pollinations-operations-cli-missing-{}.json",
        std::process::id()
    ));
    let _ = fs::remove_file(&missing);
    let output = run(&["validate", missing.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(stderr(&output).contains("missing"));
}

#[test]
fn validate_rejects_invalid_commands() {
    for output in [
        run(&[]),
        run(&["unknown"]),
        run(&["validate", "one", "two"]),
    ] {
        assert_eq!(output.status.code(), Some(1));
        assert!(stdout(&output).is_empty());
        assert!(stderr(&output).contains("Expected validate [CATALOG_PATH]"));
    }
}

#[test]
fn prepend_writes_valid_app_with_reference_formatting() {
    let catalog = CatalogFile::new(json!([valid_app()]).to_string());
    let new_app = app_with_identity(
        "New app",
        "https://github.com/pollinations/pollinations/issues/2",
    );
    let output = run_with_new_app(&["prepend", catalog.arg()], &new_app.to_string());
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        stdout(&output),
        format!("Prepended new entry to {}\n", catalog.path.display())
    );
    assert!(output.stderr.is_empty());

    let written = catalog.contents();
    assert!(written.starts_with("[\n  {\n    \"emoji\":"));
    assert!(written.ends_with('\n'));
    let apps: Value = serde_json::from_str(&written).unwrap();
    let apps = apps.as_array().unwrap();
    assert_eq!(apps.len(), 2);
    assert_eq!(apps[0]["name"], "New app");
    assert_eq!(apps[1]["name"], "Example");
}

#[test]
fn prepend_rejects_invalid_new_app_without_writing() {
    let catalog = CatalogFile::new(json!([valid_app()]).to_string());
    let before = catalog.contents();
    let output = run_with_new_app(
        &["prepend", catalog.arg()],
        &json!({ "name": "Broken" }).to_string(),
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(stderr(&output).contains("NEW_APP[0].emoji is required"));
    assert_eq!(catalog.contents(), before);
}

#[test]
fn prepend_rejects_duplicate_without_writing() {
    let catalog = CatalogFile::new(json!([valid_app()]).to_string());
    let before = catalog.contents();
    let duplicate = app_with_identity(
        "  example  ",
        "https://github.com/pollinations/pollinations/issues/1",
    );
    let output = run_with_new_app(&["prepend", catalog.arg()], &duplicate.to_string());
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).is_empty());
    assert!(stderr(&output).contains("duplicates"));
    assert_eq!(catalog.contents(), before);
}

#[test]
fn prepend_requires_explicit_path_and_new_app() {
    let output = run(&["prepend"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("Expected prepend CATALOG_PATH"));

    let catalog = CatalogFile::new(json!([valid_app()]).to_string());
    let before = catalog.contents();
    let output = run(&["prepend", catalog.arg()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("NEW_APP environment variable is required"));
    assert_eq!(catalog.contents(), before);

    let output = run_with_new_app(&["prepend", catalog.arg()], "");
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("NEW_APP environment variable is required"));
    assert_eq!(catalog.contents(), before);

    let output = run_with_new_app(
        &["prepend", catalog.arg(), "extra"],
        &valid_app().to_string(),
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("Expected prepend CATALOG_PATH"));
    assert_eq!(catalog.contents(), before);
}

#[test]
fn prepend_rejects_invalid_existing_catalog_without_writing() {
    let catalog = CatalogFile::new(json!([{ "name": "Broken" }]).to_string());
    let before = catalog.contents();
    let new_app = app_with_identity(
        "New app",
        "https://github.com/pollinations/pollinations/issues/2",
    );
    let output = run_with_new_app(&["prepend", catalog.arg()], &new_app.to_string());
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("emoji is required"));
    assert_eq!(catalog.contents(), before);
}
