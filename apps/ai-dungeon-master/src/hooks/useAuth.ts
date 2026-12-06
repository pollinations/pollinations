import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "pollinations_api_key";
const STATE_KEY = "pollinations_auth_state";
const ENTER_URL = "https://enter.pollinations.ai";
const APP_KEY = "pk_eEwhBUcGgIODbazu";

// Use sessionStorage to avoid persisting credentials beyond the browser session.
// Fallback helper keeps read/write in one place.
const credentialStore = {
    get: () => sessionStorage.getItem(STORAGE_KEY),
    set: (v: string) => sessionStorage.setItem(STORAGE_KEY, v),
    remove: () => sessionStorage.removeItem(STORAGE_KEY),
};

/** Validates Pollinations API key format */
const isValidApiKey = (token: string): boolean =>
    typeof token === "string" && token.startsWith("sk_");

/**
 * BYOP authentication hook for AI Dungeon Master.
 * Manages the /authorize redirect flow with enter.pollinations.ai.
 */
export function useAuth() {
    const [apiKey, setApiKey] = useState<string | null>(() => {
        if (typeof window === "undefined") return null;
        return credentialStore.get();
    });

    // On mount: parse #api_key=... from URL fragment (redirect callback)
    useEffect(() => {
        if (typeof window === "undefined") return;

        const hash = window.location.hash.substring(1);
        if (!hash) return;

        try {
            const params = new URLSearchParams(hash);
            const key = params.get("api_key");
            const state = params.get("state");

            // Accept only a key from the sign-in this tab started.
            if (
                key &&
                isValidApiKey(key) &&
                state &&
                state === sessionStorage.getItem(STATE_KEY)
            ) {
                sessionStorage.removeItem(STATE_KEY);
                credentialStore.set(key);
                setApiKey(key);
                // Clean the fragment from the URL
                window.history.replaceState(
                    {},
                    "",
                    window.location.pathname + window.location.search,
                );
            } else if (key) {
                console.error(
                    "Ignored an API key in the URL fragment that this tab's sign-in did not request.",
                );
            }
        } catch (error) {
            console.error("Error parsing URL fragment for API key:", error);
        }
    }, []);

    const login = useCallback(() => {
        const currentUrl = window.location.href.split("#")[0];
        const state = crypto.randomUUID();
        sessionStorage.setItem(STATE_KEY, state);
        const authUrl = `${ENTER_URL}/authorize?redirect_url=${encodeURIComponent(currentUrl)}&app_key=${APP_KEY}&permissions=profile,usage&state=${state}`;
        window.location.href = authUrl;
    }, []);

    const logout = useCallback(() => {
        credentialStore.remove();
        setApiKey(null);
    }, []);

    return {
        apiKey,
        isLoggedIn: !!apiKey,
        login,
        logout,
    };
}
