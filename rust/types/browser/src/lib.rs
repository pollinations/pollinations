//! Separate inventory for browser-only source that is not part of the native
//! serde crate. This target intentionally contains no React or DOM runtime.

pub const REACT_BROWSER_FILES: &[&str] = &[
    "packages/sdk/src/react/PolliProvider.test.tsx",
    "packages/sdk/src/react/PolliProvider.tsx",
    "packages/sdk/src/react/chat-transport.test.tsx",
    "packages/sdk/src/react/chat-transport.ts",
    "packages/sdk/src/react/contexts.ts",
    "packages/sdk/src/react/hooks.test.tsx",
    "packages/sdk/src/react/hooks.ts",
    "packages/sdk/src/react/index.ts",
    "packages/sdk/src/react/oauth.test.ts",
    "packages/sdk/src/react/oauth.ts",
    "packages/sdk/src/react/storage.ts",
];

pub const RUNTIME_ONLY_BOUNDARIES: &[&str] = &[
    "AbortSignal",
    "device poll()",
    "browser Blob/ArrayBuffer handles",
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn browser_inventory_is_explicit_and_complete() {
        assert_eq!(REACT_BROWSER_FILES.len(), 11);
        assert_eq!(
            REACT_BROWSER_FILES.iter().collect::<BTreeSet<_>>().len(),
            REACT_BROWSER_FILES.len()
        );
        assert_eq!(RUNTIME_ONLY_BOUNDARIES.len(), 3);
    }
}
