use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use crate::adapters::{AdapterError, PrivacyAdapter, PrivacyOptions};

pub use crate::privacy_codec::{
    strip_jpeg_metadata, strip_metadata_bytes, strip_png_metadata, LocalPrivacyAdapter,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivacyCall {
    pub content_type: String,
    pub size: usize,
    pub options: PrivacyOptions,
}

/// Deterministic local privacy processor. It can return configured bytes or an
/// error and records the exact options requested by the upload path.
#[derive(Clone, Default)]
pub struct MockPrivacyAdapter {
    calls: Arc<Mutex<Vec<PrivacyCall>>>,
    result: Arc<Mutex<Option<Result<Vec<u8>, AdapterError>>>>,
}

impl MockPrivacyAdapter {
    pub fn with_output(bytes: impl Into<Vec<u8>>) -> Self {
        let mock = Self::default();
        *mock.result.lock().expect("privacy mock lock") = Some(Ok(bytes.into()));
        mock
    }

    pub fn with_error(message: impl Into<String>) -> Self {
        let mock = Self::default();
        *mock.result.lock().expect("privacy mock lock") = Some(Err(AdapterError(message.into())));
        mock
    }

    pub fn calls(&self) -> Vec<PrivacyCall> {
        self.calls.lock().expect("privacy mock lock").clone()
    }

    async fn process(
        &self,
        content_type: &str,
        bytes: &[u8],
        options: PrivacyOptions,
    ) -> Result<Vec<u8>, AdapterError> {
        self.calls
            .lock()
            .expect("privacy mock lock")
            .push(PrivacyCall {
                content_type: content_type.to_string(),
                size: bytes.len(),
                options,
            });
        self.result
            .lock()
            .expect("privacy mock lock")
            .clone()
            .unwrap_or_else(|| Ok(bytes.to_vec()))
    }
}

pub use MockPrivacyAdapter as LoopbackPrivacyAdapter;

#[async_trait]
impl PrivacyAdapter for MockPrivacyAdapter {
    async fn strip_metadata(
        &self,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Vec<u8>, AdapterError> {
        self.process(content_type, bytes, PrivacyOptions::default())
            .await
    }

    async fn strip_metadata_with_options(
        &self,
        content_type: &str,
        bytes: &[u8],
        options: PrivacyOptions,
    ) -> Result<Vec<u8>, AdapterError> {
        self.process(content_type, bytes, options).await
    }
}
