import { validateUserMediaUrl } from "../../../../shared/user-media-url.ts";

export const MAX_EGRESS_REDIRECTS = 5;
export const EGRESS_TIMEOUT_MS = 30_000;
const INTERNAL_TLD =
    /\.(?:local|internal|localhost|test|invalid|example|onion|arpa|alt)$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isAllowedEgressUrl(value: string): URL | null {
    const checked = validateUserMediaUrl(value);
    if (!checked.ok) return null;
    const host = checked.url.hostname.replace(/\.+$/, "");
    if (!host.includes(".") || INTERNAL_TLD.test(host)) return null;
    return checked.url;
}

export async function fetchEgress(
    request: Request,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = EGRESS_TIMEOUT_MS,
): Promise<Response> {
    let current = isAllowedEgressUrl(request.url);
    if (!current) {
        return new Response("Forbidden egress URL", { status: 403 });
    }

    const signal = AbortSignal.timeout(timeoutMs);
    let method = request.method;
    let body: BodyInit | null =
        method === "GET" || method === "HEAD" ? null : request.body;
    const headers = new Headers(request.headers);
    if (!headers.has("user-agent")) {
        headers.set(
            "user-agent",
            "pollinations-computer (+https://pollinations.ai)",
        );
    }

    for (let hop = 0; hop <= MAX_EGRESS_REDIRECTS; hop++) {
        const response = await fetchImpl(
            new Request(current.href, {
                method,
                headers,
                body,
                redirect: "manual",
                signal,
            }),
        );
        const location = response.headers.get("location");
        if (!REDIRECT_STATUSES.has(response.status) || !location) {
            return response;
        }
        await response.body?.cancel();
        if (hop === MAX_EGRESS_REDIRECTS) {
            return new Response("Too many redirects", { status: 502 });
        }
        const next = isAllowedEgressUrl(new URL(location, current).href);
        if (!next) {
            return new Response("Forbidden redirect target", { status: 403 });
        }
        if (next.origin !== current.origin) {
            headers.delete("authorization");
            headers.delete("cookie");
        }
        if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) &&
                method === "POST")
        ) {
            method = "GET";
            body = null;
        }
        current = next;
    }
    return new Response("Too many redirects", { status: 502 });
}
