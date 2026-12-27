//! Origin-bound AES-256-GCM encryption for OAuth access tokens.

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use sha2::{Digest, Sha256};

use crate::{
    util::{b64_decode, b64_encode, random_bytes, validate_secret},
    AuthError, Result,
};

const NONCE_LENGTH: usize = 12;
const GCM_TAG_LENGTH: usize = 16;

#[derive(Clone)]
pub struct TokenCipher {
    cipher: Aes256Gcm,
}

impl TokenCipher {
    /// Derive the same key as `dashboard-token:${sessionSecret}` in server.ts.
    pub fn new(session_secret: &str) -> Result<Self> {
        validate_secret(session_secret)?;
        let key = Sha256::digest(format!("dashboard-token:{session_secret}").as_bytes());
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| AuthError::Crypto)?;
        Ok(Self { cipher })
    }

    /// Encrypt with a fresh 96-bit nonce. The output is
    /// `base64url(nonce).base64url(ciphertext_and_tag)`.
    pub fn encrypt(&self, token: &str, origin: &str) -> Result<String> {
        self.encrypt_with_nonce(token, origin, random_bytes::<NONCE_LENGTH>()?)
    }

    /// Encrypt with an explicit nonce for deterministic vectors or a caller
    /// that manages nonce uniqueness. Reusing a nonce with this key is unsafe.
    pub fn encrypt_with_nonce(
        &self,
        token: &str,
        origin: &str,
        nonce: [u8; NONCE_LENGTH],
    ) -> Result<String> {
        let encrypted = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: token.as_bytes(),
                    aad: origin.as_bytes(),
                },
            )
            .map_err(|_| AuthError::Crypto)?;
        Ok(format!("{}.{}", b64_encode(&nonce), b64_encode(&encrypted)))
    }

    /// Authenticate and decrypt a token, binding it to the exact origin AAD.
    pub fn decrypt(&self, encoded: &str, origin: &str) -> Result<String> {
        let mut parts = encoded.split('.');
        let iv = parts.next().ok_or(AuthError::InvalidToken)?;
        let ciphertext = parts.next().ok_or(AuthError::InvalidToken)?;
        if parts.next().is_some() || iv.is_empty() || ciphertext.is_empty() {
            return Err(AuthError::InvalidToken);
        }
        let nonce_bytes = b64_decode(iv).map_err(|_| AuthError::InvalidToken)?;
        let nonce: [u8; NONCE_LENGTH] = nonce_bytes
            .try_into()
            .map_err(|_| AuthError::InvalidToken)?;
        let ciphertext = b64_decode(ciphertext).map_err(|_| AuthError::InvalidToken)?;
        if ciphertext.len() < GCM_TAG_LENGTH {
            return Err(AuthError::InvalidToken);
        }
        let plaintext = self
            .cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: origin.as_bytes(),
                },
            )
            .map_err(|_| AuthError::InvalidToken)?;
        String::from_utf8(plaintext).map_err(|_| AuthError::InvalidToken)
    }
}
