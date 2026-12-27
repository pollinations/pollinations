use std::process::Command;

/// Opens a URL without coupling CLI handlers to a platform browser command.
pub trait BrowserOpener {
    fn open(&self, url: &str) -> Result<(), String>;
}

#[derive(Debug, Default)]
pub struct SystemBrowser;

impl BrowserOpener for SystemBrowser {
    fn open(&self, url: &str) -> Result<(), String> {
        let mut command = if cfg!(target_os = "windows") {
            let mut command = Command::new("rundll32");
            command.args(["url.dll,FileProtocolHandler", url]);
            command
        } else if cfg!(target_os = "macos") {
            let mut command = Command::new("open");
            command.arg(url);
            command
        } else {
            let mut command = Command::new("xdg-open");
            command.arg(url);
            command
        };
        let status = command
            .status()
            .map_err(|error| format!("Could not launch browser: {error}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("Browser command exited with {status}"))
        }
    }
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct RecordingBrowser {
    urls: std::sync::Mutex<Vec<String>>,
    fail: bool,
}

#[cfg(test)]
impl RecordingBrowser {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn failing() -> Self {
        Self {
            urls: std::sync::Mutex::new(Vec::new()),
            fail: true,
        }
    }

    pub(crate) fn urls(&self) -> Vec<String> {
        self.urls.lock().unwrap().clone()
    }
}

#[cfg(test)]
impl BrowserOpener for RecordingBrowser {
    fn open(&self, url: &str) -> Result<(), String> {
        self.urls.lock().unwrap().push(url.to_string());
        if self.fail {
            Err("mock browser failure".to_string())
        } else {
            Ok(())
        }
    }
}
