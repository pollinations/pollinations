import { COMMUNITY_ENDPOINT_TIMEOUT_MS } from "@shared/community-endpoints.ts";
import { MAX_COMMUNITY_MEDIA_RESPONSE_BYTES } from "@shared/community-media.ts";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";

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
 * POST to an OpenAI-compatible endpoint, first-party or community: no
 * redirects, a bounded wait, and a failure status throws the provider's error.
 */
export async function postUpstream(
    url: string,
    init: RequestInit,
    label: string,
): Promise<Response> {
    let response: Response;
    try {
        response = await fetch(url, {
            ...init,
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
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
    );
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}
