import { UpstreamError } from "@shared/error.ts";
import { createMiddleware } from "hono/factory";

const LARGE_UPLOAD_BYTES = 1024 * 1024;
/** Body bytes of large uploads one isolate works on at once. */
const MAX_ISOLATE_UPLOAD_BYTES = 16 * 1024 * 1024;
/** How long a claim outlives its request's last sign of life. */
export const UPLOAD_CLAIM_MS = 1000;

/** Reads a body that declares no length, counting each chunk before keeping it. */
async function measuredBody(
    request: Request,
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    count: (bytes: number) => void,
) {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const reader = body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        count(value.length);
        chunks.push(value);
    }
    const measured = new Blob(chunks);
    const headers = new Headers(request.headers);
    headers.set("content-length", String(measured.size));
    headers.delete("transfer-encoding");
    return new Request(request, { headers, body: measured });
}

/**
 * Refuses a large upload while this isolate is busy with others. The isolate's
 * 128 MB is shared by every request in it, and exceeding it fails all of them
 * with no chance to release what they set aside. Each gate keeps its own
 * tally, so a request counted on the way in is not counted against itself
 * when it is replayed.
 *
 * A body that declares no length is counted as it arrives and passed on with
 * its measured length, so the replay is counted too.
 */
export function largeUploadGate() {
    const claims = new Set<{ bytes: number; until: number }>();
    return createMiddleware(async (c, next) => {
        const claim = { bytes: 0, until: 0 };
        let alive: ReturnType<typeof setInterval> | undefined;
        /** Counts more of this upload, or refuses it while others fill the isolate. */
        const count = (bytes: number) => {
            claim.bytes += bytes;
            if (claim.bytes < LARGE_UPLOAD_BYTES) return;
            const now = Date.now();
            let busy = 0;
            for (const other of claims) {
                if (other === claim) continue;
                if (other.until <= now) claims.delete(other);
                else busy += other.bytes;
            }
            if (busy && busy + claim.bytes > MAX_ISOLATE_UPLOAD_BYTES) {
                c.header("Retry-After", "5");
                throw new UpstreamError(503, {
                    message:
                        "Busy with other large uploads. Retry in a few seconds.",
                });
            }
            claim.until = now + UPLOAD_CLAIM_MS;
            claims.add(claim);
            // A request cancelled by a disconnect never reaches `finally`, but
            // its timers stop with it, so its claim lapses on its own.
            alive ??= setInterval(() => {
                claim.until = Date.now() + UPLOAD_CLAIM_MS;
            }, UPLOAD_CLAIM_MS / 4);
        };
        try {
            const declared = Number(c.req.header("content-length"));
            if (declared && !c.req.header("transfer-encoding")) count(declared);
            else if (c.req.raw.body)
                c.req.raw = await measuredBody(
                    c.req.raw,
                    c.req.raw.body,
                    (bytes) => {
                        count(bytes);
                        if (claim.bytes > MAX_ISOLATE_UPLOAD_BYTES)
                            throw new UpstreamError(413, {
                                message:
                                    "Uploads over 16 MiB must declare their size in a Content-Length header.",
                            });
                    },
                );
            await next();
        } finally {
            clearInterval(alive);
            claims.delete(claim);
        }
    });
}
