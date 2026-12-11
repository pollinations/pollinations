import { UpstreamError } from "@shared/error.ts";
import { createMiddleware } from "hono/factory";

const LARGE_UPLOAD_BYTES = 1024 * 1024;
/** Body bytes of large uploads one isolate works on at once. */
const MAX_ISOLATE_UPLOAD_BYTES = 16 * 1024 * 1024;
/** How long a claim outlives its request's last sign of life. */
export const UPLOAD_CLAIM_MS = 1000;

/**
 * Refuses a large upload while this isolate is busy with others. The isolate's
 * 128 MB is shared by every request in it, and exceeding it fails all of them
 * with no chance to release what they set aside. Each gate keeps its own
 * tally, so a request counted on the way in is not counted against itself
 * when it is replayed.
 */
export function largeUploadGate() {
    const claims = new Set<{ bytes: number; until: number }>();
    return createMiddleware(async (c, next) => {
        // Cloudflare buffers a streamed upload and hands it over with its
        // length (measured on staging, HTTP/1.1 and HTTP/2), so a body with
        // no declared length only arrives from inside this Worker.
        const bytes = Number(c.req.header("content-length")) || 0;
        if (bytes < LARGE_UPLOAD_BYTES) return next();
        const now = Date.now();
        let busy = 0;
        for (const claim of claims) {
            if (claim.until <= now) claims.delete(claim);
            else busy += claim.bytes;
        }
        if (busy && busy + bytes > MAX_ISOLATE_UPLOAD_BYTES) {
            c.header("Retry-After", "5");
            throw new UpstreamError(503, {
                message:
                    "Busy with other large uploads. Retry in a few seconds.",
            });
        }
        const claim = { bytes, until: now + UPLOAD_CLAIM_MS };
        claims.add(claim);
        // A request cancelled by a disconnect never reaches `finally`, but
        // its timers stop with it, so its claim lapses on its own.
        const alive = setInterval(() => {
            claim.until = Date.now() + UPLOAD_CLAIM_MS;
        }, UPLOAD_CLAIM_MS / 4);
        try {
            await next();
        } finally {
            clearInterval(alive);
            claims.delete(claim);
        }
    });
}
