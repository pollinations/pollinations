import { readResponseText } from "../../../shared/response-bytes.ts";
import { validateUserMediaUrl } from "../../../shared/user-media-url.ts";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function assertSafeRedirectTarget(rawLocation, currentUrl) {
    let next;
    try {
        next = new URL(rawLocation, currentUrl);
    } catch {
        throw new Error("Source returned an invalid redirect URL.");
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
        throw new Error("Source redirected to a disallowed URL.");
    }
    return next.href;
}

// URLs are constructed by tools from fixed public API origins, never caller headers.
export async function fetchText(
    url,
    accept = "application/json",
    maxBytes = 512 * 1024,
) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let response;
    let currentUrl = url;
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            response = await fetch(currentUrl, {
                headers: {
                    "User-Agent":
                        "Pollinations-Research/0.1 (hello@pollinations.ai)",
                    Accept: accept,
                },
                redirect: "manual",
                signal: controller.signal,
            });
            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location");
                await response.body?.cancel().catch(() => {});
                if (!location) {
                    throw new Error(
                        `${new URL(currentUrl).hostname} returned HTTP ${response.status} without Location.`,
                    );
                }
                if (hop === MAX_REDIRECTS) {
                    throw new Error(
                        `${new URL(currentUrl).hostname} exceeded maximum redirects (${MAX_REDIRECTS}).`,
                    );
                }
                currentUrl = assertSafeRedirectTarget(location, currentUrl);
                continue;
            }
            if (!response.ok)
                throw new Error(
                    `${new URL(currentUrl).hostname} returned HTTP ${response.status}${response.status === 429 ? "; rate limited, retry later" : ""}.`,
                );
            return await readResponseText(
                response,
                maxBytes,
                () =>
                    new Error(
                        `Source response exceeds ${maxBytes / 1024} KiB; narrow the query.`,
                    ),
            );
        }
        throw new Error("Source exceeded maximum redirects.");
    } finally {
        controller.abort();
        clearTimeout(timer);
        await response?.body?.cancel().catch(() => {});
    }
}
export async function fetchJson(url) {
    return JSON.parse(await fetchText(url));
}
