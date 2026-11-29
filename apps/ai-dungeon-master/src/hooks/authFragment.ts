/**
 * The consent redirect hands the API key back in the URL fragment
 * (`#api_key=sk_...&state=...`). A fragment is visible to anyone who crafts a
 * link, so the key is only accepted when it carries the state this tab started
 * before leaving for enter.pollinations.ai. Without that binding a link such
 * as `https://<app>/#api_key=sk_attacker` silently signs the visitor into the
 * attacker's account: the app then runs the visitor's game on the attacker's
 * key and saves the visitor's story under it.
 */
export const AUTH_STATE_STORAGE_KEY = "pollinations_auth_state";

/** A fresh, unguessable state for one consent round-trip. */
export function beginAuthState(store: Storage = sessionStorage): string {
    const state = crypto.randomUUID();
    store.setItem(AUTH_STATE_STORAGE_KEY, state);
    return state;
}

/**
 * The key in a consent redirect, only when it carries the state this tab
 * started. The pending state is consumed either way, so it cannot be replayed.
 */
export function consumeFragmentKey(
    hash: string,
    store: Storage = sessionStorage,
): string | null {
    const params = new URLSearchParams(hash.replace(/^#/, ""));
    const key = params.get("api_key");
    const state = params.get("state");
    const expected = store.getItem(AUTH_STATE_STORAGE_KEY);
    store.removeItem(AUTH_STATE_STORAGE_KEY);
    if (!key || !state || !expected || state !== expected) return null;
    return key;
}
