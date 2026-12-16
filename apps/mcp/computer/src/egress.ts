export const DEFAULT_USER_AGENT =
    "pollinations-computer (+https://pollinations.ai)";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOST_SUFFIXES = [
    "localhost",
    "local",
    "internal",
    "home.arpa",
    "lan",
    "localdomain",
    "pollinations.ai",
    "pollinations.dev",
    "pollinations.app",
    "myceli.ai",
    "workers.dev",
];

const BLOCKED_EXACT_HOSTS = new Set(["metadata", "metadata.google.internal"]);

const SENSITIVE_REDIRECT_HEADERS = [
    "authorization",
    "proxy-authorization",
    "cookie",
];

export const MAX_REDIRECTS = 5;
export const EGRESS_TIMEOUT_MS = 30_000;
export const EGRESS_RATE_WINDOW_MS = 10_000;
export const EGRESS_MAX_REQUESTS_PER_WINDOW = 15;

export class EgressBlockedError extends Error {
    readonly status: number;

    constructor(message: string, status = 403) {
        super(message);
        this.name = "EgressBlockedError";
        this.status = status;
    }
}

function isIpLiteral(hostname: string): boolean {
    // IPv6 literals contain colons; URL.hostname wraps them in brackets.
    if (hostname.includes(":")) return true;
    // Dotted-quad IPv4 (URL normalizes decimal/octal/hex IPv4 into dotted-quad).
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
    // Purely numeric hostname (e.g. integer IPv4 fallback).
    if (/^\d+$/.test(hostname)) return true;
    return false;
}

function matchesSuffix(hostname: string, suffix: string): boolean {
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
}

export function validateEgressUrl(rawUrl: string): URL {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new EgressBlockedError("Invalid outbound URL");
    }

    if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
        throw new EgressBlockedError("Outbound protocol is not allowed");
    }

    if (url.username || url.password) {
        throw new EgressBlockedError(
            "Outbound URLs with embedded credentials are not allowed",
        );
    }

    if (!ALLOWED_PORTS.has(url.port)) {
        throw new EgressBlockedError("Outbound port is not allowed");
    }

    const hostname = url.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");

    if (!hostname) {
        throw new EgressBlockedError("Outbound hostname is required");
    }

    if (isIpLiteral(hostname)) {
        throw new EgressBlockedError(
            "Direct IP address requests are not allowed",
        );
    }

    if (
        BLOCKED_EXACT_HOSTS.has(hostname) ||
        BLOCKED_HOST_SUFFIXES.some((suffix) => matchesSuffix(hostname, suffix))
    ) {
        throw new EgressBlockedError("Outbound destination is not allowed");
    }

    return url;
}

export function createEgressRateLimiter(
    maxRequests = EGRESS_MAX_REQUESTS_PER_WINDOW,
    windowMs = EGRESS_RATE_WINDOW_MS,
    now: () => number = () => Date.now(),
): () => boolean {
    const timestamps: number[] = [];
    return () => {
        const current = now();
        const cutoff = current - windowMs;
        while (timestamps.length > 0 && timestamps[0] <= cutoff) {
            timestamps.shift();
        }
        if (timestamps.length >= maxRequests) {
            return false;
        }
        timestamps.push(current);
        return true;
    };
}

function sanitizeHeaders(input: Headers, stripCredentials: boolean): Headers {
    const headers = new Headers();
    for (const [key, value] of input.entries()) {
        const lower = key.toLowerCase();
        if (lower.startsWith("x-pollinations-") || lower.startsWith("cf-")) {
            continue;
        }
        if (stripCredentials && SENSITIVE_REDIRECT_HEADERS.includes(lower)) {
            continue;
        }
        headers.append(key, value);
    }
    if (!headers.has("user-agent")) {
        headers.set("user-agent", DEFAULT_USER_AGENT);
    }
    return headers;
}

export type GuardedEgressOptions = {
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    checkRateLimit?: () => boolean;
    timeoutMs?: number;
    maxRedirects?: number;
};

export async function guardedEgressFetch(
    request: Request,
    options: GuardedEgressOptions = {},
): Promise<Response> {
    const {
        fetchImpl = fetch,
        checkRateLimit,
        timeoutMs = EGRESS_TIMEOUT_MS,
        maxRedirects = MAX_REDIRECTS,
    } = options;

    if (checkRateLimit && !checkRateLimit()) {
        return new Response("Too Many Requests", {
            status: 429,
            headers: {
                "Retry-After": String(Math.ceil(EGRESS_RATE_WINDOW_MS / 1000)),
            },
        });
    }

    let currentUrl: URL;
    try {
        currentUrl = validateEgressUrl(request.url);
    } catch (error) {
        if (error instanceof EgressBlockedError) {
            return new Response(error.message, { status: error.status });
        }
        throw error;
    }

    let method = request.method;
    let headers = sanitizeHeaders(request.headers, false);
    const hasBody = method !== "GET" && method !== "HEAD" && request.body;
    let body: ArrayBuffer | null = hasBody ? await request.arrayBuffer() : null;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const response = await fetchImpl(currentUrl.toString(), {
            method,
            headers,
            body: method === "GET" || method === "HEAD" ? undefined : body,
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (!REDIRECT_STATUSES.has(response.status)) {
            return response;
        }

        const location = response.headers.get("location");
        if (!location) {
            return response;
        }

        await response.body?.cancel();

        if (hop === maxRedirects) {
            return new Response("Too many redirects", { status: 502 });
        }

        try {
            currentUrl = validateEgressUrl(
                new URL(location, currentUrl).toString(),
            );
        } catch (error) {
            if (error instanceof EgressBlockedError) {
                return new Response(error.message, { status: error.status });
            }
            return new Response("Invalid redirect location", { status: 502 });
        }

        if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) &&
                method === "POST")
        ) {
            method = "GET";
            body = null;
            headers.delete("content-length");
            headers.delete("content-type");
        }

        // Never forward credentials across redirects (same-origin or cross-origin).
        headers = sanitizeHeaders(headers, true);
    }

    return new Response("Too many redirects", { status: 502 });
}
