use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Command,
    time::Duration,
};

use clap::Args;
use serde_json::{json, Value};

use crate::{output::OutputMode, CliError, CliResult};

const PACKAGE_NAME: &str = "@pollinations/cli";
const REGISTRY_URL: &str = "https://registry.npmjs.org/@pollinations%2Fcli/latest";

#[derive(Args)]
pub struct UpdateArgs;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallKind {
    Global,
    Npx,
    Local,
}

impl InstallKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Npx => "npx",
            Self::Local => "local",
        }
    }
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

/// Classify an installation without changing it. Only a direct global npm
/// package is eligible for a global update; nested dependencies stay local.
pub fn detect_install_kind(dir: &Path, global_root: Option<&Path>) -> InstallKind {
    let resolved = absolute(dir);
    if resolved
        .components()
        .any(|component| component.as_os_str() == "_npx")
    {
        return InstallKind::Npx;
    }
    if let Some(global_root) = global_root {
        let package = absolute(&global_root.join("@pollinations").join("cli"));
        if resolved == package {
            return InstallKind::Global;
        }
    }
    InstallKind::Local
}

type LatestFuture<'a> = Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;

/// External update effects are injectable; tests use a mock and never invoke
/// npm or the registry.
pub trait UpdateAdapter {
    fn install_kind(&self) -> InstallKind;
    fn current_version(&self) -> &str;
    fn latest_version(&self) -> LatestFuture<'_>;
    fn install(&self) -> Result<String, String>;
}

pub struct SystemUpdateAdapter {
    directory: PathBuf,
    current_version: String,
    kind: InstallKind,
}

impl SystemUpdateAdapter {
    pub fn new() -> Self {
        let directory = std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        let npm_managed = directory.components().any(|component| {
            let component = component.as_os_str();
            component == "_npx" || component == "@pollinations"
        });
        let kind = if npm_managed {
            let global_root = npm_global_root();
            detect_install_kind(&directory, global_root.as_deref())
        } else {
            InstallKind::Local
        };
        Self {
            directory,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            kind,
        }
    }
}

fn npm_global_root() -> Option<PathBuf> {
    let output = Command::new("npm").args(["root", "-g"]).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let root = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!root.is_empty()).then(|| PathBuf::from(root))
}

impl UpdateAdapter for SystemUpdateAdapter {
    fn install_kind(&self) -> InstallKind {
        self.kind
    }

    fn current_version(&self) -> &str {
        &self.current_version
    }

    fn latest_version(&self) -> LatestFuture<'_> {
        Box::pin(async {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()
                .map_err(|error| error.to_string())?;
            let response = client
                .get(REGISTRY_URL)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            let status = response.status();
            let bytes = response.bytes().await.map_err(|error| error.to_string())?;
            if !status.is_success() {
                return Err(format!("{status}"));
            }
            let value: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            value
                .get("version")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "registry response missing a version".to_string())
        })
    }

    fn install(&self) -> Result<String, String> {
        let output = Command::new("npm")
            .args(["install", "-g", &format!("{PACKAGE_NAME}@latest")])
            .output()
            .map_err(|error| error.to_string())?;
        if !output.status.success() {
            let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if message.is_empty() {
                format!("npm exited with code {}", output.status)
            } else {
                message
            });
        }
        let package = self.directory.join("package.json");
        let installed = std::fs::read_to_string(package)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| {
                value
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        Ok(installed.unwrap_or_else(|| "latest".to_string()))
    }
}

fn advice(kind: InstallKind) -> &'static str {
    match kind {
        InstallKind::Npx => {
            "Run the latest version with: npx @pollinations/cli@latest <command>"
        }
        InstallKind::Local => {
            "Not a global npm install. Update the dependency where it's declared, or install globally with: npm install -g @pollinations/cli"
        }
        InstallKind::Global => "",
    }
}

fn emit_update(mode: OutputMode, value: &Value) -> CliResult<()> {
    if mode == OutputMode::Json {
        crate::emit_json(value)
    } else {
        if let Some(message) = value.get("message").and_then(Value::as_str) {
            eprintln!("{message}");
        } else if value.get("updated").and_then(Value::as_bool) == Some(true) {
            eprintln!(
                "Updated to v{}.",
                value
                    .get("latest")
                    .and_then(Value::as_str)
                    .unwrap_or("latest")
            );
        } else if let Some(latest) = value.get("latest").and_then(Value::as_str) {
            eprintln!("Already up to date (v{latest}).");
        }
        Ok(())
    }
}

pub(crate) async fn update_with_adapter(
    _args: UpdateArgs,
    mode: OutputMode,
    adapter: &dyn UpdateAdapter,
) -> CliResult<()> {
    let kind = adapter.install_kind();
    let current = adapter.current_version().to_string();
    if kind != InstallKind::Global {
        let message = advice(kind);
        return emit_update(
            mode,
            &json!({
                "current": current,
                "updated": false,
                "installType": kind.as_str(),
                "message": message,
            }),
        );
    }
    let latest = adapter
        .latest_version()
        .await
        .map_err(|error| CliError::new(format!("Failed to update: {error}")))?;
    if current == latest {
        return emit_update(
            mode,
            &json!({
                "current": current,
                "latest": latest,
                "updated": false,
                "installType": kind.as_str(),
            }),
        );
    }
    let installed = adapter
        .install()
        .map_err(|error| CliError::new(format!("Failed to update: npm install failed: {error}")))?;
    emit_update(
        mode,
        &json!({
            "current": current,
            "latest": installed,
            "updated": true,
            "installType": kind.as_str(),
        }),
    )
}

pub(crate) async fn update(args: UpdateArgs, mode: OutputMode) -> CliResult<()> {
    update_with_adapter(args, mode, &SystemUpdateAdapter::new()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn install_kind_only_accepts_direct_global_package() {
        let root = Path::new("/usr/local/lib/node_modules");
        assert_eq!(
            detect_install_kind(&root.join("@pollinations/cli"), Some(root)),
            InstallKind::Global
        );
        assert_eq!(
            detect_install_kind(
                Path::new("/home/user/.npm/_npx/abc/node_modules/@pollinations/cli"),
                Some(root)
            ),
            InstallKind::Npx
        );
        assert_eq!(
            detect_install_kind(
                &root.join("other/node_modules/@pollinations/cli"),
                Some(root)
            ),
            InstallKind::Local
        );
        assert_eq!(
            detect_install_kind(&root.join("@pollinations/cli"), None),
            InstallKind::Local
        );
    }

    struct MockUpdate {
        kind: InstallKind,
        installed: Arc<Mutex<bool>>,
    }

    impl UpdateAdapter for MockUpdate {
        fn install_kind(&self) -> InstallKind {
            self.kind
        }

        fn current_version(&self) -> &str {
            "1.0.0"
        }

        fn latest_version(&self) -> LatestFuture<'_> {
            Box::pin(async { Ok("2.0.0".to_string()) })
        }

        fn install(&self) -> Result<String, String> {
            *self.installed.lock().unwrap() = true;
            Ok("2.0.0".to_string())
        }
    }

    #[tokio::test]
    async fn local_update_never_calls_install_adapter() {
        let installed = Arc::new(Mutex::new(false));
        let adapter = MockUpdate {
            kind: InstallKind::Local,
            installed: Arc::clone(&installed),
        };
        update_with_adapter(UpdateArgs, OutputMode::Json, &adapter)
            .await
            .unwrap();
        assert!(!*installed.lock().unwrap());
    }

    #[tokio::test]
    async fn global_update_uses_injected_install() {
        let installed = Arc::new(Mutex::new(false));
        let adapter = MockUpdate {
            kind: InstallKind::Global,
            installed: Arc::clone(&installed),
        };
        update_with_adapter(UpdateArgs, OutputMode::Json, &adapter)
            .await
            .unwrap();
        assert!(*installed.lock().unwrap());
    }
}
