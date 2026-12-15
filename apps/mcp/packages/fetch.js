import { readResponseText } from "../../../shared/response-bytes.ts";
import { validateUserMediaUrl } from "../../../shared/user-media-url.ts";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function assertSafeRedirectTarget(rawLocation, currentUrl) {
    let next;
    try {
        next = new URL(rawLocation, currentUrl);
    } catch {
        throw new Error("Upstream returned an invalid redirect URL");
    }
    const checked = validateUserMediaUrl(next.href);
    const host = next.hostname.replace(/\.+$/, "").toLowerCase();
    if (
        !checked.ok ||
        next.protocol !== "https:" ||
        (next.port !== "" && next.port !== "443") ||
        host.endsWith(".internal") ||
        host.endsWith(".local")
    ) {
        throw new Error("Upstream redirected to a disallowed URL");
    }
    return next.href;
}

// Only tool-owned fixed endpoints reach this helper, never caller URLs/headers.
export async function fetchText(url, body) {
    const signal = AbortSignal.timeout(25000);
    const method = body === undefined ? "GET" : "POST";
    const headers = {
        Accept: "application/json",
        "User-Agent": "Pollinations-Packages/0.1 (hello@pollinations.ai)",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    };
    const serializedBody =
        body === undefined ? undefined : JSON.stringify(body);
    let currentUrl = url;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const response = await fetch(currentUrl, {
            method,
            headers,
            body: serializedBody,
            redirect: "manual",
            // OSV may take 20 seconds before returning a continuation token.
            signal,
        });
        if (REDIRECT_STATUSES.has(response.status)) {
            const location = response.headers.get("location");
            await response.body?.cancel().catch(() => {});
            if (body !== undefined) {
                throw new Error(
                    `${new URL(currentUrl).hostname} redirected a POST request (HTTP ${response.status})`,
                );
            }
            if (!location) {
                throw new Error(
                    `${new URL(currentUrl).hostname} returned HTTP ${response.status} without Location`,
                );
            }
            if (hop === MAX_REDIRECTS) {
                throw new Error(
                    `${new URL(currentUrl).hostname} exceeded maximum redirects (${MAX_REDIRECTS})`,
                );
            }
            currentUrl = assertSafeRedirectTarget(location, currentUrl);
            continue;
        }
        try {
            if (!response.ok)
                throw new Error(
                    `${new URL(currentUrl).hostname} returned HTTP ${response.status}`,
                );
            return await readResponseText(
                response,
                8 * 1024 * 1024,
                () =>
                    new Error(
                        "Upstream response exceeds 8 MiB; request a specific version or narrower query",
                    ),
            );
        } finally {
            await response.body?.cancel().catch(() => {});
        }
    }
    throw new Error("Upstream exceeded maximum redirects");
}
export async function fetchJson(url, body) {
    return JSON.parse(await fetchText(url, body));
}
