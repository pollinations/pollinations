//! Mock adapters and temporary fixture helpers shared by the data-sync tests.

use super::{FilesystemAdapter, HttpResponse, NetworkAdapter, Sleeper, TokenAdapter};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

/// One recorded outbound request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

/// A network mock: every request is recorded, and the handler closure decides
/// the response (or error) for each call.
pub struct MockNetwork {
    pub requests: RefCell<Vec<RecordedRequest>>,
    handler: Box<dyn Fn(&RecordedRequest) -> Result<HttpResponse, String>>,
}

impl MockNetwork {
    pub fn new(
        handler: impl Fn(&RecordedRequest) -> Result<HttpResponse, String> + 'static,
    ) -> Self {
        Self {
            requests: RefCell::new(Vec::new()),
            handler: Box::new(handler),
        }
    }

    /// A mock that always answers with the same response.
    pub fn responding(status: u16, body: &str) -> Self {
        let body = body.to_string();
        Self::new(move |_| {
            Ok(HttpResponse {
                status,
                body: body.clone(),
            })
        })
    }

    pub fn recorded(&self) -> Vec<RecordedRequest> {
        self.requests.borrow().clone()
    }
}

impl NetworkAdapter for MockNetwork {
    fn request(
        &self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> Result<HttpResponse, String> {
        let request = RecordedRequest {
            method: method.to_string(),
            url: url.to_string(),
            headers: headers
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
            body: body.map(str::to_string),
        };
        self.requests.borrow_mut().push(request.clone());
        (self.handler)(&request)
    }
}

/// A token mock backed by a fixed map; anything not in the map is absent.
pub struct MockTokens {
    pub tokens: HashMap<String, String>,
}

impl MockTokens {
    pub fn new(pairs: &[(&str, &str)]) -> Self {
        Self {
            tokens: pairs
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
        }
    }

    pub fn empty() -> Self {
        Self {
            tokens: HashMap::new(),
        }
    }
}

impl TokenAdapter for MockTokens {
    fn token(&self, name: &str) -> Option<String> {
        self.tokens.get(name).cloned()
    }
}

/// A sleeper mock that records delays without waiting.
#[derive(Default)]
pub struct MockSleeper {
    pub slept: RefCell<Vec<u64>>,
}

impl Sleeper for MockSleeper {
    fn sleep(&self, millis: u64) {
        self.slept.borrow_mut().push(millis);
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A temporary fixture directory removed when the test ends.
pub struct TempDir {
    pub path: PathBuf,
}

impl TempDir {
    pub fn new(tag: &str) -> Self {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "pollinations-data-sync-{tag}-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temporary fixture directory");
        Self { path }
    }

    /// A fixture file path inside the directory.
    pub fn join(&self, name: &str) -> String {
        self.path.join(name).to_string_lossy().into_owned()
    }

    pub fn write_fixture(&self, name: &str, contents: &str) -> String {
        let path = self.join(name);
        std::fs::write(&path, contents).expect("write fixture file");
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// The real filesystem adapter, for tests that use temporary fixture files.
pub fn local_fs() -> impl FilesystemAdapter {
    super::LocalFilesystem
}
