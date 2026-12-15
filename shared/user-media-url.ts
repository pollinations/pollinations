export type UserMediaUrlValidation =
    | { ok: true; url: URL }
    | { ok: false; reason: "invalid" | "protocol" | "private" };

const BLOCKED_HOSTNAMES = /^localhost$/i;

function isBlockedUserMediaHost(hostname: string): boolean {
    // DNS ignores trailing dots, so "localhost." is still localhost.
    const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const normalized = host.toLowerCase();
    if (
        BLOCKED_HOSTNAMES.test(normalized) ||
        normalized.endsWith(".localhost")
    ) {
        return true;
    }

    if (normalized.includes(":")) return true;

    const parts = normalized.split(".").map(Number);
    return (
        parts.length === 4 &&
        parts.every(
            (part) => Number.isInteger(part) && part >= 0 && part <= 255,
        )
    );
}

/**
 * Apply the same URL policy to every user-supplied media fetch: HTTP(S) only,
 * with credentialed hosts, loopback names, and literal IP addresses refused.
 */
export function validateUserMediaUrl(
    value: string,
    base?: URL,
): UserMediaUrlValidation {
    let url: URL;
    try {
        url = new URL(value, base);
    } catch {
        return { ok: false, reason: "invalid" };
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { ok: false, reason: "protocol" };
    }

    if (url.username || url.password || isBlockedUserMediaHost(url.hostname)) {
        return { ok: false, reason: "private" };
    }

    return { ok: true, url };
}

/**
 * Fetch a URL that already passed `validateUserMediaUrl`, following up to 3
 * redirects by hand so each target is checked by the same policy. A redirect
 * it does not follow is returned for the caller to refuse.
 */
export async function fetchUserMedia(
    url: URL,
    signal?: AbortSignal,
): Promise<Response> {
    for (let hop = 0; ; hop++) {
        const response = await fetch(url, {
            redirect: "manual",
            headers: { "User-Agent": "Pollinations/1.0" },
            signal,
        });
        const location = response.headers.get("location");
        if (
            hop >= 3 ||
            ![301, 302, 303, 307, 308].includes(response.status) ||
            !location
        ) {
            return response;
        }
        const next = validateUserMediaUrl(location, url);
        if (!next.ok) return response;
        try {
            await response.body?.cancel();
        } catch {
            // A redirect body that refuses to cancel must not block following it.
        }
        url = next.url;
    }
}
