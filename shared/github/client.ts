/** Minimal GitHub API client for GitHub App installation tokens. */

import { readResponseText } from "../response-bytes.ts";

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "pollinations-enter";
// A stalled api.github.com must never pin the calling isolate; 10 s is the
// house deadline for GitHub API fetches.
const GITHUB_API_TIMEOUT_MS = 10_000;
// Error bodies are logged, never parsed: cap what a hostile or broken peer
// can make us buffer into the thrown message.
const MAX_ERROR_BODY_BYTES = 4 * 1024;

/** A bounded error-body snippet; large or unreadable bodies yield a marker. */
async function errorSnippet(res: Response): Promise<string> {
    try {
        return await readResponseText(
            res,
            MAX_ERROR_BODY_BYTES,
            (total) => new Error(`error body ${total} bytes exceeds cap`),
        );
    } catch {
        // Drop the rest of an oversized body instead of pinning it.
        await res.body?.cancel().catch(() => undefined);
        return "<error body unavailable>";
    }
}

/** Run a single GraphQL query. Throws if the response carries `errors`. */
export async function graphql<T>(
    token: string,
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const res = await fetch(`${GITHUB_API}/graphql`, {
        method: "POST",
        headers: {
            Authorization: `token ${token}`,
            "User-Agent": USER_AGENT,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
        // 3xx is a failure here, not a redirect to follow with the token.
        redirect: "manual",
        signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(
            `GitHub GraphQL -> ${res.status}: ${await errorSnippet(res)}`,
        );
    }
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors) {
        throw new Error(
            `GitHub GraphQL errors: ${JSON.stringify(body.errors)}`,
        );
    }
    if (!body.data) {
        throw new Error("GitHub GraphQL returned no data");
    }
    return body.data;
}

/** GET a REST endpoint. Throws on a non-OK response. */
export async function rest<T>(token: string, path: string): Promise<T> {
    const res = await fetch(`${GITHUB_API}${path}`, {
        headers: {
            Authorization: `token ${token}`,
            "User-Agent": USER_AGENT,
            Accept: "application/vnd.github+json",
        },
        // 3xx is a failure here, not a redirect to follow with the token.
        redirect: "manual",
        signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(
            `GitHub ${path} -> ${res.status}: ${await errorSnippet(res)}`,
        );
    }
    return (await res.json()) as T;
}
