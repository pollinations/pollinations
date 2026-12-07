import { extractApiKey } from "@shared/auth/api-key.ts";
import { PUBLIC_URLS } from "@shared/public-urls.ts";
import { DEFAULT_IMAGE_MODEL, IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AuthEnv } from "./auth.ts";

// Pilot: a keyless request for one image from the default model can pay for
// it over x402 instead of getting a 401. The payment buys a prepaid key from
// Enter's x402 key route, and the request then runs with that key, so Enter
// keeps verifying, settling and crediting, and billing works as for any key.
const PRICE_USD = "0.01";
const PILOT_MODELS = new Set<string>([
    DEFAULT_IMAGE_MODEL,
    ...IMAGE_SERVICES[DEFAULT_IMAGE_MODEL].aliases,
]);
const KEY_URL = `${PUBLIC_URLS.enter.production}/api/x402/keys/${PRICE_USD}`;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

// Enter reads D1 to answer an unpaid request, so each isolate asks once per
// TTL instead of once per keyless image request. Concurrent requests share
// the pending fetch.
let challenge:
    | { header: Promise<string | undefined>; expires: number }
    | undefined;

function enterChallenge(env: CloudflareBindings) {
    if (challenge && challenge.expires > Date.now()) return challenge.header;
    const header = env.ENTER.fetch(KEY_URL, {
        headers: { accept: "application/json" },
    })
        .then((response) => {
            response.body?.cancel();
            return response.status === 402
                ? (response.headers.get("payment-required") ?? undefined)
                : undefined;
        })
        .catch(() => undefined);
    challenge = { header, expires: Date.now() + CHALLENGE_TTL_MS };
    header.then((value) => {
        if (!value) challenge = undefined;
    });
    return header;
}

// Enter's terms with this image as the resource. The extensions describe the
// key purchase, so they are dropped; a payment without them still matches.
function imageChallenge(header: string, url: string): string {
    const { extensions: _, ...required } = JSON.parse(atob(header));
    return btoa(
        JSON.stringify({
            ...required,
            resource: {
                url,
                description: `One image from ${DEFAULT_IMAGE_MODEL} on Pollinations, no API key needed`,
                mimeType: "image/jpeg",
            },
        }),
    );
}

// GET /image/* defaults to the pilot model; POST /v1/images/generations
// defaults to another model, so it qualifies only when it names the pilot
// model. Any other method would settle the payment and then fail.
async function isPilotRequest(c: Context<AuthEnv>): Promise<boolean> {
    if (c.req.path.startsWith("/image/")) {
        return (
            c.req.method === "GET" &&
            PILOT_MODELS.has(c.req.query("model") ?? DEFAULT_IMAGE_MODEL)
        );
    }
    if (c.req.method !== "POST") return false;
    const model = await pilotBodyModel(c);
    return model !== undefined && PILOT_MODELS.has(model);
}

// A pilot body is a few hundred bytes, and this gate runs before auth, so it
// must never buffer more than a pilot-sized body: an unauthenticated caller
// could otherwise pin isolate memory and CPU with a body nobody has vouched
// for. A declared content-length beyond the bound skips the read early; the
// bounded read then covers bodies that stream without a length (chunked) or
// understate one. Whatever was read is replayed to the route, so the body
// the route sees is byte-for-byte the body the caller sent.
const MAX_PILOT_BODY_BYTES = 64 * 1024;

async function pilotBodyModel(
    c: Context<AuthEnv>,
): Promise<string | undefined> {
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > MAX_PILOT_BODY_BYTES) {
        return undefined;
    }
    const body = c.req.raw.body;
    if (!body) return undefined;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    const read: Uint8Array[] = [];
    let pilotSized = true;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        read.push(value);
        bytes += value.byteLength;
        if (bytes > MAX_PILOT_BODY_BYTES) {
            pilotSized = false;
            break;
        }
        text += decoder.decode(value, { stream: true });
    }
    // Serve the bytes already read, then whatever remains, only as the route
    // asks for them.
    let replayed = 0;
    const replay = new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (replayed < read.length) {
                controller.enqueue(read[replayed++]);
                return;
            }
            try {
                const { done, value } = await reader.read();
                if (done) controller.close();
                else controller.enqueue(value);
            } catch (error) {
                controller.error(error);
            }
        },
        cancel() {
            reader.cancel();
        },
    });
    c.req.raw = new Request(c.req.raw, {
        body: replay,
        duplex: "half",
    } as RequestInit);
    if (!pilotSized) return undefined;
    text += decoder.decode();
    try {
        return (JSON.parse(text) as { model?: string } | null)?.model;
    } catch {
        return undefined;
    }
}

export const x402ImagePayment = createMiddleware<AuthEnv>(async (c, next) => {
    if (extractApiKey(c.req.raw) || !(await isPilotRequest(c))) return next();

    const signature = c.req.header("payment-signature");
    if (!signature) {
        // Cached images stay free; only the 401 of a cache miss asks for
        // payment.
        await next();
        if (c.res.status !== 401) return;
        const header = await enterChallenge(c.env);
        if (!header) return;
        const body = await c.res.json<{
            error: { code: string; message: string };
        }>();
        c.res = Response.json(
            {
                ...body,
                status: 402,
                error: {
                    ...body.error,
                    code: "PAYMENT_REQUIRED",
                    message: `Pay $${PRICE_USD} in USDC on Base with x402 (retry with the PAYMENT-SIGNATURE header) to get this image without an account. ${body.error.message}`,
                },
            },
            {
                status: 402,
                headers: {
                    "PAYMENT-REQUIRED": imageChallenge(header, c.req.url),
                    "Cache-Control": "private, no-store",
                },
            },
        );
        return;
    }

    const purchase = await c.env.ENTER.fetch(KEY_URL, {
        headers: { accept: "application/json", "payment-signature": signature },
    });
    // Enter's 402, 409 or 503 says why the payment did not go through. A
    // dropped connection after Enter settles loses the cent: retrying the same
    // signature gets 409, since the signature is public once settled and
    // cannot safely hand out the key again.
    if (!purchase.ok) {
        const refusal = new Response(purchase.body, purchase);
        refusal.headers.set("Cache-Control", "private, no-store");
        return refusal;
    }
    const { key } = await purchase.json<{ key: string }>();

    const headers = new Headers(c.req.raw.headers);
    headers.delete("payment-signature");
    headers.set("authorization", `Bearer ${key}`);
    c.req.raw = new Request(c.req.raw, { headers });
    await next();

    c.res = new Response(c.res.body, c.res);
    c.res.headers.set(
        "PAYMENT-RESPONSE",
        purchase.headers.get("payment-response") ?? "",
    );
    c.res.headers.set("Cache-Control", "private, no-store");
    // Without an image in this response (an error, or a 202 async job that is
    // read back with a key), the buyer gets the key holding the payment.
    if (c.res.status !== 200) c.res.headers.set("X-Pollinations-Key", key);
});
