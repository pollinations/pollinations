use pollinations_operations::catalog::{parse_apps, prepend_app, stringify_apps, validate_apps};
use serde_json::Value;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::atomic::{AtomicU64, Ordering},
};

const USAGE: &str = "Expected validate [CATALOG_PATH] or prepend CATALOG_PATH";
const PREPEND_USAGE: &str = "Expected prepend CATALOG_PATH";
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn default_catalog_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../operations/app-management/app.json")
}

fn read_catalog(path: &Path) -> Result<(String, Value), String> {
    let label = path.to_string_lossy().into_owned();
    let input = fs::read_to_string(path).map_err(|error| format!("{label}: {error}"))?;
    let apps = parse_apps(&input, &label)?;
    Ok((label, apps))
}

fn validate(path: &Path) -> Result<String, String> {
    let (label, apps) = read_catalog(path)?;
    let count = apps
        .as_array()
        .expect("parse_apps returns a catalog array")
        .len();
    Ok(format!("Validated {count} apps in {label}"))
}

fn new_app_from_environment() -> Result<Value, String> {
    let input = env::var("NEW_APP")
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "NEW_APP environment variable is required".to_string())?;
    let app: Value = serde_json::from_str(&input).map_err(|error| format!("NEW_APP: {error}"))?;
    validate_apps(&Value::Array(vec![app.clone()]), "NEW_APP")?;
    Ok(app)
}

fn atomic_write(path: &Path, contents: &str) -> Result<(), String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("{}: invalid catalog path", path.display()))?;

    for _ in 0..100 {
        let id = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temporary = parent.join(format!(".{file_name}.{}.{id}.tmp", std::process::id()));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
        {
            Ok(mut file) => {
                if let Err(error) = file
                    .write_all(contents.as_bytes())
                    .and_then(|_| file.sync_all())
                {
                    let message = format!("{}: {error}", temporary.display());
                    drop(file);
                    let _ = fs::remove_file(&temporary);
                    return Err(message);
                }
                drop(file);
                if let Err(error) = fs::rename(&temporary, path) {
                    let message = format!("{}: {error}", path.display());
                    let _ = fs::remove_file(&temporary);
                    return Err(message);
                }
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("{}: {error}", temporary.display())),
        }
    }
    Err(format!(
        "could not allocate a temporary file for {}",
        path.display()
    ))
}

fn prepend(path: &Path) -> Result<String, String> {
    let new_app = new_app_from_environment()?;
    let (label, apps) = read_catalog(path)?;
    let result = prepend_app(&apps, new_app, &label)?;
    let output = stringify_apps(&result, &label)?;
    atomic_write(path, &output)?;
    Ok(format!("Prepended new entry to {label}"))
}

fn run(mut args: impl Iterator<Item = String>) -> Result<String, String> {
    let command = args.next();
    match command.as_deref() {
        Some("validate") => {
            let path = args
                .next()
                .map(PathBuf::from)
                .unwrap_or_else(default_catalog_path);
            if args.next().is_some() {
                return Err(USAGE.to_string());
            }
            validate(&path)
        }
        Some("prepend") => {
            let Some(path) = args.next() else {
                return Err(PREPEND_USAGE.to_string());
            };
            if args.next().is_some() {
                return Err(PREPEND_USAGE.to_string());
            }
            prepend(&PathBuf::from(path))
        }
        _ => Err(USAGE.to_string()),
    }
}

fn main() -> ExitCode {
    match run(env::args().skip(1)) {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
