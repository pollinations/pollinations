import { readResponseText } from "../../../shared/response-bytes.ts";
import { validateUserMediaUrl } from "../../../shared/user-media-url.ts";

const MAX_BYTES = 512 * 1024;
const USER_AGENT =
    "Pollinations-News/0.1 (+https://pollinations.ai; hello@pollinations.ai)";

export function publicUrl(value) {
    const url = new URL(value);
    url.hostname = url.hostname.replace(/\.$/, "");
    const checked = validateUserMediaUrl(url.href);
    if (!checked.ok)
        throw new Error(
            "Use a public HTTP(S) URL without credentials or an IP address.",
        );
    return checked.url;
}

// The first MAX_BYTES of a body of any size, for HTML pages whose <head> is
// all that is needed.
async function readStart(response) {
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks = [];
    let total = 0;
    try {
        while (total < MAX_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    return new Blob(chunks).slice(0, MAX_BYTES).text();
}

// This Worker has no private-network bindings. Revalidate every redirect and
// let Workers route strictly over the public Internet, as for media fetches.
// `partial` returns the first 512 KiB instead of rejecting a larger body.
export async function getText(
    value,
    signal = AbortSignal.timeout(10_000),
    partial = false,
) {
    let url = publicUrl(value);
    for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await fetch(url, {
            redirect: "manual",
            signal,
            headers: {
                "User-Agent": USER_AGENT,
                // Feed discovery reads an HTML page, and strict servers answer
                // 406 without text/html; q=0.9 keeps feeds and JSON preferred.
                Accept: "application/json, application/atom+xml, application/rss+xml, text/xml, text/html;q=0.9",
            },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            const location = response.headers.get("location");
            if (!location)
                throw new Error("Upstream redirect has no location.");
            url = publicUrl(new URL(location, url).href);
            continue;
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw Object.assign(
                new Error(
                    `${url.hostname} returned HTTP ${response.status}${response.status === 429 ? "; rate limited, try later" : ""}.`,
                ),
                { status: response.status },
            );
        }
        try {
            return {
                text: partial
                    ? await readStart(response)
                    : await readResponseText(
                          response,
                          MAX_BYTES,
                          () => new Error("Upstream response exceeds 512 KiB."),
                      ),
                url: url.href,
            };
        } finally {
            await response.body?.cancel().catch(() => undefined);
        }
    }
    throw new Error("Upstream redirected more than three times.");
}

export async function getJson(url, signal) {
    const { text } = await getText(url, signal);
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(
            `${new URL(url).hostname} returned non-JSON: ${text.replace(/\s+/g, " ").slice(0, 200)}`,
        );
    }
}
