use std::{
    env, fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

pub const DEFAULT_BASE_URL: &str = "https://gen.pollinations.ai";
pub const DEFAULT_ENTER_URL: &str = "https://enter.pollinations.ai";
pub const DEFAULT_MEDIA_URL: &str = "https://media.pollinations.ai";
const LOGIN_CLIENT_ID: &str = "pk_VZF38YW4tQX36SEn";

#[derive(Debug, Clone)]
pub struct Config {
    pub environment: String,
    pub base_url: String,
    pub enter_url: String,
    pub media_url: String,
    pub config_dir: PathBuf,
    pub credentials_file: PathBuf,
    pub env_api_key: Option<String>,
    pub login_client_id: Option<String>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub struct Credentials {
    #[serde(rename = "apiKey", default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AuthTarget {
    pub environment: String,
    pub host: String,
    pub login_host: String,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let environment = env::var("POLLINATIONS_ENV").unwrap_or_default();
        if environment == "staging" {
            return Err(
                "POLLINATIONS_ENV=staging is retired. Use POLLINATIONS_ENV=isolated-staging."
                    .to_string(),
            );
        }
        let isolated = environment == "isolated-staging";
        let home =
            home_dir().ok_or_else(|| "Could not determine the home directory".to_string())?;
        let config_dir = home.join(".pollinations");
        let credentials_file = config_dir.join(if isolated {
            "credentials.isolated-staging.json"
        } else {
            "credentials.json"
        });

        let (base_url, enter_url, media_url, env_api_key, target_environment) = if isolated {
            (
                "https://gen.pollinations.dev".to_string(),
                "https://enter.pollinations.dev".to_string(),
                "https://media.pollinations.dev".to_string(),
                None,
                "isolated-staging".to_string(),
            )
        } else {
            let base_override = env_string("POLLINATIONS_BASE_URL");
            let enter_override = env_string("POLLINATIONS_ENTER_URL");
            let target_environment = if base_override.is_some() || enter_override.is_some() {
                "custom"
            } else {
                "production"
            };
            (
                base_override.unwrap_or_else(|| DEFAULT_BASE_URL.to_string()),
                enter_override.unwrap_or_else(|| DEFAULT_ENTER_URL.to_string()),
                env_string("POLLINATIONS_MEDIA_URL")
                    .unwrap_or_else(|| DEFAULT_MEDIA_URL.to_string()),
                env_string("POLLINATIONS_API_KEY"),
                target_environment.to_string(),
            )
        };

        Ok(Self {
            environment: target_environment,
            base_url,
            enter_url,
            media_url,
            config_dir,
            credentials_file,
            env_api_key,
            login_client_id: (!isolated).then(|| LOGIN_CLIENT_ID.to_string()),
        })
    }

    /// Flag > environment > saved credentials. Isolated staging deliberately
    /// does not inherit production environment credentials or URL overrides.
    pub fn resolve_api_key(&self, flag: Option<&str>) -> Option<String> {
        flag.filter(|key| !key.is_empty())
            .map(str::to_string)
            .or_else(|| self.env_api_key.clone())
            .or_else(|| self.load_credentials().api_key)
    }

    pub fn load_credentials(&self) -> Credentials {
        let Ok(bytes) = fs::read(&self.credentials_file) else {
            return Credentials::default();
        };
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    pub fn save_credentials(&self, api_key: &str) -> Result<(), String> {
        fs::create_dir_all(&self.config_dir)
            .map_err(|error| format!("Could not create configuration directory: {error}"))?;
        set_private_directory(&self.config_dir)?;

        let credentials = Credentials {
            api_key: Some(api_key.to_string()),
        };
        let bytes = serde_json::to_vec_pretty(&credentials)
            .map_err(|error| format!("Could not encode credentials: {error}"))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

            if self.credentials_file.exists() {
                fs::set_permissions(&self.credentials_file, fs::Permissions::from_mode(0o600))
                    .map_err(|error| format!("Could not protect credentials file: {error}"))?;
            }
            let mut options = fs::OpenOptions::new();
            options.write(true).create(true).truncate(true).mode(0o600);
            let mut file = options
                .open(&self.credentials_file)
                .map_err(|error| format!("Could not open credentials file: {error}"))?;
            use std::io::Write;
            file.write_all(&bytes)
                .map_err(|error| format!("Could not write credentials file: {error}"))?;
        }
        #[cfg(not(unix))]
        {
            fs::write(&self.credentials_file, bytes)
                .map_err(|error| format!("Could not write credentials file: {error}"))?;
        }
        Ok(())
    }

    pub fn clear_credentials(&self) -> Result<(), String> {
        match fs::remove_file(&self.credentials_file) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("Could not clear credentials: {error}")),
        }
    }

    pub fn auth_target(&self) -> AuthTarget {
        AuthTarget {
            environment: self.environment.clone(),
            host: url_host(&self.base_url),
            login_host: url_host(&self.enter_url),
        }
    }
}

fn env_string(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn home_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
    } else {
        env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    };
    home.filter(|value| !value.is_empty()).map(PathBuf::from)
}

fn set_private_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Could not protect configuration directory: {error}"))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn url_host(value: &str) -> String {
    let Ok(url) = url::Url::parse(value) else {
        return "invalid".to_string();
    };
    let Some(host) = url.host_str() else {
        return "invalid".to_string();
    };
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config_at(directory: &Path) -> Config {
        Config {
            environment: "custom".to_string(),
            base_url: "http://localhost:8788".to_string(),
            enter_url: "http://localhost:3000".to_string(),
            media_url: "http://localhost:8788".to_string(),
            config_dir: directory.to_path_buf(),
            credentials_file: directory.join("credentials.json"),
            env_api_key: None,
            login_client_id: None,
        }
    }

    #[test]
    fn credentials_round_trip_and_invalid_shapes_are_ignored() {
        let directory = tempfile::tempdir().unwrap();
        let config = config_at(directory.path());
        for contents in ["null", "[]", "42", "{}", "{\"apiKey\":123}", "{"] {
            fs::write(&config.credentials_file, contents).unwrap();
            assert!(config.load_credentials().api_key.is_none());
        }

        config.save_credentials("sk_fixture").unwrap();
        assert_eq!(
            config.load_credentials().api_key.as_deref(),
            Some("sk_fixture")
        );
        assert_eq!(
            config.resolve_api_key(Some("sk_flag")).as_deref(),
            Some("sk_flag")
        );
        config.clear_credentials().unwrap();
        assert!(config.load_credentials().api_key.is_none());
    }

    #[test]
    fn url_host_never_includes_url_credentials() {
        assert_eq!(
            url_host("https://example:fixture@localhost:8788"),
            "localhost:8788"
        );
        assert_eq!(url_host("bad URL"), "invalid");
    }
}
