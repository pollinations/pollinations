import { COMMUNITY_ENDPOINT_TIMEOUT_MS } from "@shared/community-endpoints.ts";
import { MAX_COMMUNITY_MEDIA_RESPONSE_BYTES } from "@shared/community-media.ts";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";

// Keep only the numeric Cloudflare subcode. The body can contain private data.
export function cloudflare530Code(error: UpstreamError): string | undefined {
    if (error.upstreamStatus !== 530 || !error.responseBody) return;
    const text = error.responseBody.replace(/<[^>]*>/g, " ");
    // Preserve the pool's existing 1033 detection even on a page with multiple codes.
    let first: string | undefined;
    for (const match of text.matchAll(
        /(?:error code:\s*|\berror\s+)(1\d{3})\b/gi,
    )) {
        if (match[1] === "1033") return "1033";
        first ??= match[1];
    }
    return first;
}

export function assertStreamContentType(
    c: Context<Env>,
    response: Response,
    upstreamRequestUrl: URL | undefined,
): void {
    if (!c.var.track.streamRequested) return;

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream")) {
        throw new UpstreamError(502, {
            message: `Stream requested for model ${c.var.model.resolved} but upstream returned content-type: ${contentType}`,
            requestUrl: upstreamRequestUrl,
            responseBody: contentType,
        });
    }
}

/**
 * POST to an OpenAI-compatible endpoint; a failure status throws the
 * provider's error. Untrusted (community) endpoints also get no redirects and
 * a bounded wait.
 */
export async function postUpstream(
    url: string,
    init: RequestInit,
    label: string,
    untrusted = false,
): Promise<Response> {
    let response: Response;
    try {
        response = await fetch(url, {
            ...init,
            method: "POST",
            ...(untrusted && {
                redirect: "manual",
                signal: AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
            }),
        });
    } catch (error) {
        throw new UpstreamError(502, {
            message: `${label} timed out or could not connect`,
            requestUrl: new URL(url),
            cause: error,
        });
    }
    return ensureUpstreamOk(response, url);
}

/** A size-capped JSON body, or null when it is not JSON. */
export async function readUpstreamJson(
    response: Response,
    url: string,
    label: string,
): Promise<unknown> {
    const text = await readResponseText(
        response,
        MAX_COMMUNITY_MEDIA_RESPONSE_BYTES,
        () =>
            new UpstreamError(502, {
                message: `${label} response is too large`,
                requestUrl: new URL(url),
            }),
    ).catch((error) => {
        // A body cut off mid-read is the provider's failure, not ours.
        if (error instanceof UpstreamError) throw error;
        throw new UpstreamError(502, {
            message: `${label} response could not be read`,
            requestUrl: new URL(url),
            cause: error,
        });
    });
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}
