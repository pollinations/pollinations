import {
    type ReactNode,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import type { AccountPermission } from "../types.js";
import {
    AuthContext,
    type AuthContextValue,
    type AuthorizeRequest,
} from "./contexts.js";
import { consumeOAuthCallback } from "./oauth.js";
import {
    resolveStorage,
    type StorageAdapter,
    type StorageOption,
} from "./storage.js";

export type { AuthorizeRequest } from "./contexts.js";
export type { StorageAdapter, StorageOption } from "./storage.js";

export const DEFAULT_ENTER_URL = "https://enter.pollinations.ai";
const BYOP_DOCS_URL =
    "https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_POLLEN.md";

export interface PolliProviderProps {
    /**
     * Publishable key (`pk_...`): the app identifier, not a user's API key.
     * Optional: without one, the consent screen shows the page's hostname
     * and usage isn't attributed to an app. Changing it resets auth and
     * remounts children. Apps on one origin without an App Key share a
     * connection when their `models` are the same, unless they set `name`.
     */
    appKey?: string;
    /**
     * Names the saved connection of an app without an App Key, so it stays
     * separate from other apps on the origin and is kept when `models` change.
     * A saved key keeps the models it was granted: call `login()` again after
     * adding one. Changing the name resets auth and remounts children.
     */
    name?: string;
    children: ReactNode;
    /**
     * Saves the API key and OAuth state. Defaults to `"localStorage"`.
     * Also accepts `"sessionStorage"` or a custom synchronous adapter.
     */
    storage?: StorageOption;
    /** OAuth scopes to request at login. Defaults to no optional account scopes. */
    permissions?: AccountPermission[];
    /**
     * Allowed models; omit or pass [] for all models.
     * `login({ models })` overrides this default.
     */
    models?: string[];
    /** Budget for the key, in US dollars. `login({ budget })` overrides this default. */
    budget?: number;
    /** Key lifetime in days. `login({ expiry })` overrides this default. */
    expiry?: number;
    /** Auth host. Defaults to `https://enter.pollinations.ai`. */
    enterUrl?: string;
    /** Account API host. Derived from `enterUrl + "/api"` unless explicitly set. */
    apiBaseUrl?: string;
}

function buildAuthorizeUrl(args: {
    enterUrl: string;
    appKey: string;
    permissions: readonly AccountPermission[];
    redirectUrl: string;
    state: string;
    codeChallenge: string;
    models?: readonly string[];
    budget?: number;
    expiry?: number;
}): string {
    const params = new URLSearchParams();
    params.set("redirect_uri", args.redirectUrl);
    params.set("client_id", args.appKey);
    params.set("response_type", "code");
    params.set("state", args.state);
    params.set("code_challenge", args.codeChallenge);
    params.set("code_challenge_method", "S256");
    if (args.permissions.length > 0) {
        params.set("scope", args.permissions.join(" "));
    }
    if (args.models && args.models.length > 0) {
        params.set("models", args.models.join(","));
    }
    if (args.budget !== undefined) {
        params.set("budget", String(args.budget));
    }
    if (args.expiry !== undefined) {
        params.set("expiry", String(args.expiry));
    }
    return `${args.enterUrl}/authorize?${params.toString()}`;
}

function currentRedirectUrl(): string | null {
    if (typeof window === "undefined") return null;
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    return url.toString();
}

function currentReturnPath(): string | null {
    if (typeof window === "undefined") return null;
    return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function createPkceVerifier(): string {
    return `${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
}

async function createPkceChallenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier),
    );
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

async function exchangeAuthorizationCode(args: {
    enterUrl: string;
    appKey: string;
    redirectUrl: string;
    code: string;
    verifier: string;
}): Promise<string> {
    const response = await fetch(`${args.enterUrl}/api/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            code: args.code,
            client_id: args.appKey,
            redirect_uri: args.redirectUrl,
            code_verifier: args.verifier,
        }),
    });
    const body = (await response.json().catch(() => null)) as {
        access_token?: string;
        error?: string;
        error_description?: string;
    } | null;
    if (!response.ok || !body?.access_token) {
        throw new Error(
            body?.error_description ?? body?.error ?? "Token exchange failed",
        );
    }
    return body.access_token;
}

function isProductionRuntime(): boolean {
    return globalThis.process?.env?.NODE_ENV === "production";
}

function isLoopbackHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        if (url.protocol !== "http:") return false;
        const hostname = url.hostname
            .toLowerCase()
            .replace(/^\[(.*)\]$/, "$1")
            .replace(/\.$/, "");
        return (
            hostname === "localhost" ||
            hostname === "0.0.0.0" ||
            hostname === "::1" ||
            /^127\.\d+\.\d+\.\d+$/.test(hostname)
        );
    } catch {
        return false;
    }
}

function describeAppKey(appKey: string): string {
    if (appKey.length <= 8) return `${appKey.slice(0, 3)}...`;
    return `${appKey.slice(0, 3)}...${appKey.slice(-4)}`;
}

function warnAuthSetup(appKey: string, redirectUrl: string | null): void {
    if (isProductionRuntime()) return;

    if (appKey && !appKey.startsWith("pk_")) {
        console.warn(
            `[PolliProvider] appKey should be a publishable pk_ App Key. Received ${describeAppKey(
                appKey,
            )}. Create one in Enter and pass it to <PolliProvider appKey="pk_..." />. ${BYOP_DOCS_URL}`,
        );
    }

    if (appKey && redirectUrl && isLoopbackHttpUrl(redirectUrl)) {
        console.info(
            `[PolliProvider] Local auth redirect URI: ${redirectUrl}\nAdd this URI to your App Key redirectUris in Enter. ${BYOP_DOCS_URL}`,
        );
    }
}

/**
 * Names the saved connection. Apps without an App Key can share an origin
 * (GitHub Pages), so they are told apart by their `name`, or else by the models
 * their key allows.
 */
function connectionId({
    appKey = "",
    name,
    models = [],
}: Pick<PolliProviderProps, "appKey" | "name" | "models">): string {
    if (appKey) return appKey;
    if (name) return `app:${name}`;
    if (models.length === 0) return "";
    return `models:${[...models].sort().join(",")}`;
}

/**
 * Wrap your app to share login state. Account hooks fetch data separately.
 */
export function PolliProvider(props: PolliProviderProps) {
    return <AppPolliProvider key={connectionId(props)} {...props} />;
}

function trimTrailingSlashes(value: string): string {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
    return value.slice(0, end);
}

function AppPolliProvider({
    appKey = "",
    name,
    children,
    storage: storageOption,
    permissions,
    models: defaultModels,
    budget: defaultBudget,
    expiry: defaultExpiry,
    enterUrl: rawEnterUrl = DEFAULT_ENTER_URL,
    apiBaseUrl,
}: PolliProviderProps) {
    const enterUrl = trimTrailingSlashes(rawEnterUrl);
    const storage = useMemo<StorageAdapter>(
        () => resolveStorage(storageOption),
        [storageOption],
    );
    const resolvedApiBaseUrl = apiBaseUrl ?? `${enterUrl}/api`;
    const storagePrefix = `polli:${connectionId({ appKey, name, models: defaultModels })}`;
    const storageKey = `${storagePrefix}:token`;
    const stateStorageKey = `${storagePrefix}:oauth_state`;
    const verifierStorageKey = `${storagePrefix}:oauth_verifier`;
    const returnPathStorageKey = `${storagePrefix}:oauth_return_path`;
    // StrictMode replays effects; authorization codes can only be used once.
    const hydrationStarted = useRef(false);
    const loginStarted = useRef(false);

    const defaultPermissions = useMemo<readonly AccountPermission[]>(
        () => permissions ?? [],
        [permissions],
    );

    // SSR-safe: start null so server + client first paint agree.
    const [apiKey, setApiKey] = useState<string | null>(null);
    const [isHydrated, setIsHydrated] = useState(false);
    const [error, setError] = useState<Error | null>(null);

    useEffect(() => {
        warnAuthSetup(appKey, currentRedirectUrl());
    }, [appKey]);

    const updateApiKey = useCallback(
        (nextApiKey: string | null) => {
            let storageError: Error | null = null;
            try {
                if (nextApiKey) {
                    storage.setItem(storageKey, nextApiKey);
                } else {
                    storage.removeItem(storageKey);
                }
            } catch (cause) {
                storageError =
                    cause instanceof Error
                        ? cause
                        : new Error(
                              nextApiKey
                                  ? "Could not save app connection"
                                  : "Could not clear app connection",
                          );
            }
            setApiKey(nextApiKey);
            setError(storageError);
        },
        [storage, storageKey],
    );

    useEffect(() => {
        if (typeof window === "undefined" || hydrationStarted.current) return;
        hydrationStarted.current = true;

        void (async () => {
            setApiKey(storage.getItem(storageKey));
            const result = consumeOAuthCallback(
                window.location,
                storage,
                stateStorageKey,
            );
            const returnPath = storage.getItem(returnPathStorageKey);
            const callbackUrl = result.cleanedUrl
                ? (returnPath ?? result.cleanedUrl)
                : null;
            if (callbackUrl) window.history.replaceState({}, "", callbackUrl);

            if (result.invalidState) {
                console.warn(
                    "[PolliProvider] dropping auth response with missing or mismatched state",
                );
                setError(new Error("Invalid OAuth state"));
            }
            if (result.error) {
                console.warn(
                    `[PolliProvider] auth error: ${result.error}${
                        result.errorDescription
                            ? ` — ${result.errorDescription}`
                            : ""
                    }`,
                );
                setError(new Error(result.errorDescription ?? result.error));
                storage.removeItem(verifierStorageKey);
                storage.removeItem(returnPathStorageKey);
            }

            if (!result.code) return;

            const verifier = storage.getItem(verifierStorageKey);
            const redirectUrl = currentRedirectUrl();
            storage.removeItem(verifierStorageKey);
            storage.removeItem(returnPathStorageKey);
            if (!verifier || !redirectUrl) {
                setError(new Error("Missing PKCE verifier"));
                return;
            }

            updateApiKey(
                await exchangeAuthorizationCode({
                    enterUrl,
                    appKey,
                    redirectUrl,
                    code: result.code,
                    verifier,
                }),
            );
        })()
            .catch((cause) => {
                setError(
                    cause instanceof Error
                        ? cause
                        : new Error("Token exchange failed"),
                );
            })
            .finally(() => setIsHydrated(true));
    }, [
        appKey,
        enterUrl,
        returnPathStorageKey,
        stateStorageKey,
        storage,
        storageKey,
        updateApiKey,
        verifierStorageKey,
    ]);

    const login = useCallback(
        (request?: AuthorizeRequest) => {
            if (typeof window === "undefined" || loginStarted.current) return;
            const redirectUrl = currentRedirectUrl();
            const returnPath = currentReturnPath();
            if (!redirectUrl || !returnPath) return;
            loginStarted.current = true;
            setError(null);
            void (async () => {
                const extraPermissions = request?.permissions;
                const perms: AccountPermission[] =
                    extraPermissions && extraPermissions.length > 0
                        ? Array.from(
                              new Set([
                                  ...defaultPermissions,
                                  ...extraPermissions,
                              ]),
                          )
                        : [...defaultPermissions];
                const state = crypto.randomUUID();
                const verifier = createPkceVerifier();
                storage.setItem(stateStorageKey, state);
                storage.setItem(verifierStorageKey, verifier);
                storage.setItem(returnPathStorageKey, returnPath);
                const codeChallenge = await createPkceChallenge(verifier);
                window.location.href = buildAuthorizeUrl({
                    enterUrl,
                    appKey,
                    permissions: perms,
                    redirectUrl,
                    state,
                    codeChallenge,
                    models: request?.models ?? defaultModels,
                    budget: request?.budget ?? defaultBudget,
                    expiry: request?.expiry ?? defaultExpiry,
                });
            })().catch((cause) => {
                loginStarted.current = false;
                try {
                    storage.removeItem(stateStorageKey);
                    storage.removeItem(verifierStorageKey);
                    storage.removeItem(returnPathStorageKey);
                } catch {
                    // Keep the original error if cleanup also fails.
                }
                setError(
                    cause instanceof Error
                        ? cause
                        : new Error("Could not start authorization"),
                );
            });
        },
        [
            enterUrl,
            appKey,
            defaultPermissions,
            storage,
            stateStorageKey,
            verifierStorageKey,
            returnPathStorageKey,
            defaultModels,
            defaultBudget,
            defaultExpiry,
        ],
    );

    const logout = useCallback(() => {
        updateApiKey(null);
    }, [updateApiKey]);

    const authValue = useMemo<AuthContextValue>(
        () => ({
            apiKey,
            isLoggedIn: !!apiKey,
            isHydrated,
            error,
            login,
            logout,
            setApiKey: updateApiKey,
            enterUrl,
            apiBaseUrl: resolvedApiBaseUrl,
        }),
        [
            apiKey,
            isHydrated,
            error,
            login,
            logout,
            updateApiKey,
            enterUrl,
            resolvedApiBaseUrl,
        ],
    );

    return (
        <AuthContext.Provider value={authValue}>
            {children}
        </AuthContext.Provider>
    );
}
