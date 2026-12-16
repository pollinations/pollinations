import { validateUserMediaUrl } from "@shared/user-media-url.ts";

export type CodeAgentOutboundContext = {
    authorization: string;
    origin: string;
};

const ALLOWED_SAME_ORIGIN_PREFIXES = [
    "/v1/",
    "/mcp/",
    "/image/",
    "/text/",
    "/audio/",
    "/video/",
    "/3d/",
    "/alpha/audio/",
] as const;

const ALLOWED_SAME_ORIGIN_EXACT = new Set([
    "/models",
    "/account/balance",
    "/account/profile",
    "/account/apps",
    "/account/key",
    "/account/key/usage",
]);

const BLOCKED_EXTERNAL_SUFFIXES = [
    ".pollinations.ai",
    ".pollinations.app",
    ".internal",
    ".local",
];

const BLOCKED_EXTERNAL_EXACT = new Set(["pollinations.ai", "pollinations.app"]);

function isAllowedSameOriginPath(pathname: string): boolean {
    if (ALLOWED_SAME_ORIGIN_EXACT.has(pathname)) return true;
    return ALLOWED_SAME_ORIGIN_PREFIXES.some((prefix) =>
        pathname.startsWith(prefix),
    );
}

function isBlockedExternalHost(hostname: string): boolean {
    const normalized = hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "")
        .toLowerCase();
    if (BLOCKED_EXTERNAL_EXACT.has(normalized)) return true;
    return BLOCKED_EXTERNAL_SUFFIXES.some((suffix) =>
        normalized.endsWith(suffix),
    );
}

/** Add caller-funded authority after the request has left untrusted code. */
export function handleCodeAgentOutbound(
    request: Request,
    context: CodeAgentOutboundContext,
): Promise<Response> {
    let url: URL;
    try {
        url = new URL(request.url);
    } catch {
        return Promise.resolve(
            new Response("Forbidden outbound URL", { status: 403 }),
        );
    }

    if (url.origin === context.origin) {
        if (!isAllowedSameOriginPath(url.pathname)) {
            return Promise.resolve(
                new Response("Forbidden Pollinations path for code agent", {
                    status: 403,
                }),
            );
        }
        const headers = new Headers(request.headers);
        headers.set("authorization", context.authorization);
        return fetch(new Request(request, { headers, redirect: "manual" }));
    }

    const validated = validateUserMediaUrl(request.url);
    if (
        !validated.ok ||
        validated.url.protocol !== "https:" ||
        (validated.url.port && validated.url.port !== "443") ||
        isBlockedExternalHost(validated.url.hostname)
    ) {
        return Promise.resolve(
            new Response("Forbidden outbound destination", { status: 403 }),
        );
    }

    return fetch(new Request(request, { redirect: "manual" }));
}
