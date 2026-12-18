import { hc } from "hono/client";
import type { ApiRoutes } from "./backend-types.ts";
import { config } from "./config.ts";
import { trackedFetch } from "./lib/outage.ts";

export const apiClient = hc<ApiRoutes>(config.apiBaseUrl, {
    fetch: trackedFetch,
    init: { credentials: "include" },
});

// Refresh a minute before the server-side expiry so a request never carries a
// token that lapses in flight.
const SESSION_TOKEN_REFRESH_MARGIN_MS = 60_000;

let session: { token: Promise<string>; expiresAt: number } | null = null;

// One mint request at a time: concurrent callers share the pending token.
function sessionToken(): Promise<string> {
    if (session && Date.now() < session.expiresAt) return session.token;
    const current: { token: Promise<string>; expiresAt: number } = {
        token: apiClient["session-token"].$post().then(async (response) => {
            if (!response.ok) {
                // An existing browser session can lose staging access. Keep
                // the API's 403 intact and reuse the sign-in refusal screen.
                if (
                    response.status === 403 &&
                    globalThis.location &&
                    globalThis.location.pathname !== "/error"
                ) {
                    const body = (await response.json().catch(() => null)) as {
                        error?: { message?: string };
                    } | null;
                    if (body?.error?.message === "staging is invite-only") {
                        globalThis.location.replace(
                            "/error?error=staging_is_invite-only",
                        );
                    }
                }
                throw new Error(`Failed to start session (${response.status})`);
            }
            const { token, expiresIn } = await response.json();
            current.expiresAt =
                Date.now() + expiresIn * 1000 - SESSION_TOKEN_REFRESH_MARGIN_MS;
            return token;
        }),
        expiresAt: Number.POSITIVE_INFINITY,
    };
    current.token.catch(() => {
        if (session === current) session = null;
    });
    session = current;
    return current.token;
}

/** Drops the cached token, so the next account call follows the current cookie. */
export function forgetSessionToken(): void {
    session = null;
}

// Signed out, requests go without a token and get the API's 401.
async function authorization(): Promise<Record<string, string>> {
    const token = await sessionToken().catch(() => null);
    return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Calls gen with the session token, for gen APIs outside the account API. */
export async function genFetch(
    path: string,
    { method = "GET", body }: { method?: string; body?: unknown } = {},
): Promise<Response> {
    return trackedFetch(`${config.genBaseUrl}${path}`, {
        method,
        headers: {
            ...(await authorization()),
            ...(body !== undefined && { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

/**
 * The public account API on gen.pollinations.ai, called with a short-lived
 * token minted from the dashboard session. Apps and agents call the same
 * routes with their API keys.
 */
export const accountClient = hc<ApiRoutes>(config.genBaseUrl, {
    fetch: trackedFetch,
    headers: authorization,
}).account;
