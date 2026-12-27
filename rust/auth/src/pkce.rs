//! RFC 7636 PKCE with S256 only.

use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::{
    util::{b64_encode, constant_time_eq, random_bytes},
    AuthError, Result,
};

pub const PKCE_S256_CHALLENGE_LENGTH: usize = 43;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PkcePair {
    pub verifier: String,
    pub challenge: String,
}

/// RFC 7636 section 4.1 verifier syntax: 43–128 ASCII characters.
pub fn is_valid_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~'))
}

/// An unpadded base64url-encoded SHA-256 digest is exactly 43 characters.
pub fn is_valid_challenge(challenge: &str) -> bool {
    challenge.len() == PKCE_S256_CHALLENGE_LENGTH
        && challenge
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub fn pkce_s256_challenge(verifier: &str) -> Result<String> {
    if !is_valid_verifier(verifier) {
        return Err(AuthError::InvalidPkce);
    }
    Ok(challenge_unchecked(verifier))
}

pub fn pair_from_verifier(verifier: &str) -> Result<PkcePair> {
    Ok(PkcePair {
        verifier: verifier.to_owned(),
        challenge: pkce_s256_challenge(verifier)?,
    })
}

/// Generate a 32-byte random verifier and its S256 challenge.
pub fn generate_pkce_pair() -> Result<PkcePair> {
    pair_from_verifier(&random_value()?)
}

/// Deterministic variant for tests and applications supplying their own RNG.
pub fn generate_pkce_pair_with_rng<R: RngCore + ?Sized>(rng: &mut R) -> PkcePair {
    let mut bytes = [0_u8; 32];
    rng.fill_bytes(&mut bytes);
    let verifier = b64_encode(&bytes);
    let challenge = challenge_unchecked(&verifier);
    PkcePair {
        verifier,
        challenge,
    }
}

/// The dashboard uses the same 32-byte random value format for OAuth state.
pub fn random_value() -> Result<String> {
    Ok(b64_encode(&random_bytes::<32>()?))
}

/// Verify a verifier without leaking whether the computed challenge matched.
pub fn verify_pkce_s256(verifier: &str, challenge: &str) -> bool {
    if !is_valid_verifier(verifier) || !is_valid_challenge(challenge) {
        return false;
    }
    constant_time_eq(
        challenge_unchecked(verifier).as_bytes(),
        challenge.as_bytes(),
    )
}

fn challenge_unchecked(verifier: &str) -> String {
    b64_encode(&Sha256::digest(verifier.as_bytes()))
}
