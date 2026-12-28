import { UpstreamError } from "@shared/error.ts";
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
