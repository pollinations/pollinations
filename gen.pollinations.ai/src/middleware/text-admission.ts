import { extractApiKey } from "@shared/auth/api-key.ts";
import { bytesToHex } from "@shared/client-ip.ts";
import { createErrorResponse } from "@shared/error.ts";
import { createMiddleware } from "hono/factory";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../env.ts";
import { messagesError } from "../text/messages/translate.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const LARGE_BODY = 128 * KiB;
// Raw input is only one of several live copies during validation and routing.
const ISOLATE_INPUT_BUDGET = 8 * MiB;
const UNITS_PER_MINUTE = 64;
let reservedBytes = 0;
let probingBytes = 0;

// Messages translates its already-admitted request into Chat on the same Worker.
export const admittedMessages = new WeakSet<Request>();

// A chunked SDK request may still be tiny. Peek only up to the threshold;
// canceling a tee branch must not wait for the caller's branch to drain.
async function isLargeUnframed(request: Request): Promise<boolean> {
    const reader = request.clone().body?.getReader();
    if (!reader) return false;
    let read = 0;
    try {
        while (read < LARGE_BODY) {
            const chunk = await reader.read();
            if (chunk.done) return false;
            read += chunk.value.byteLength;
        }
        return true;
    } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export const textAdmission = createMiddleware<Env>(async (c, next) => {
    // Opt in on local Miniflare only, even if remote environments have the flag set.
    if (
        c.env.LOCAL_TEXT_BURST_LIMITS !== "true" ||
        (c.env.ENVIRONMENT !== "development" && c.env.ENVIRONMENT !== "test")
    )
        return next();
    const request = c.req.raw;
    if (admittedMessages.has(request)) return next();
    const length = request.headers.get("content-length");
    const declared =
        length !== null && /^\d+$/.test(length) ? Number(length) : undefined;

    const reject = (status: 429 | 503, message: string, seconds: number) => {
        c.header("Retry-After", String(seconds));
        if (c.req.path === "/v1/messages")
            return c.json(messagesError(status, message), status);
        // The caller has not been admitted. A 503 thrown to the normal error
        // handler would collect the body we just declined to buffer.
        return c.json(
            createErrorResponse(
                new Error(message),
                status,
                new Date().toISOString(),
            ),
            status,
        );
    };
    let large = declared !== undefined && declared >= LARGE_BODY;
    if (declared === undefined && request.body) {
        if (probingBytes + LARGE_BODY > MiB) {
            return reject(
                503,
                "Large text requests are at capacity. Retry with backoff.",
                1,
            );
        }
        probingBytes += LARGE_BODY;
        try {
            large = await isLargeUnframed(request);
        } finally {
            probingBytes -= LARGE_BODY;
        }
    }
    const bytes = declared ?? ISOLATE_INPUT_BUDGET;
    const reserve = large
        ? Math.max(MiB, Math.min(bytes, ISOLATE_INPUT_BUDGET))
        : 0;
    if (reservedBytes + reserve > ISOLATE_INPUT_BUDGET) {
        return reject(
            503,
            "Large text requests are at capacity. Retry with backoff.",
            1,
        );
    }
    reservedBytes += reserve;
    let streamOwnsReservation = false;
    try {
        // A global bucket per source catches rotating keys; the key bucket
        // catches the same credential arriving from multiple network locations.
        const ip = request.headers.get("cf-connecting-ip");
        const key = extractApiKey(request);
        const sources: string[] = [];
        if (ip && (large || !key)) sources.push(`ip:${ip}`);
        if (key) sources.push(`key:${key}`);
        const buckets = c.env.COMMUNITY_MODEL_RATE_LIMITER;
        for (const source of sources) {
            const hash = await crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(source),
            );
            const id = buckets.idFromName(
                `text-ingress:${large ? "large" : "small"}:${bytesToHex(hash)}`,
            );
            const bucket = buckets.get(
                id,
            ) as DurableObjectStub<CommunityModelRateLimiter>;
            // Ordinary keyed calls retain the edge limit's sustained 600/10s
            // rate, with a smaller global burst before authorization reaches D1.
            const result = large
                ? await bucket.check(
                      UNITS_PER_MINUTE,
                      Math.ceil(bytes / (256 * KiB)),
                  )
                : await bucket.check(3600, 1, 32);
            if (!result.allowed) {
                return reject(
                    429,
                    "Text requests are arriving too quickly. Retry with backoff.",
                    result.retryAfterSeconds,
                );
            }
        }

        await next();
        if (
            reserve > 0 &&
            c.res.body &&
            c.res.headers.get("content-type")?.startsWith("text/event-stream")
        ) {
            const stream = new IdentityTransformStream();
            const finished = c.res.body.pipeTo(stream.writable);
            c.res = new Response(stream.readable, c.res);
            streamOwnsReservation = true;
            c.executionCtx.waitUntil(
                finished
                    .catch(() => {})
                    .finally(() => {
                        reservedBytes -= reserve;
                    }),
            );
        }
    } finally {
        if (!streamOwnsReservation) reservedBytes -= reserve;
    }
});
