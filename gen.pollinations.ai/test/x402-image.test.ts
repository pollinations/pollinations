import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

const ENTER_TERMS = {
    x402Version: 2,
    error: "Payment required",
    resource: { url: "https://enter.pollinations.ai/api/x402/keys/0.01" },
    accepts: [
        {
            scheme: "exact",
            network: "eip155:84532",
            amount: "10000",
            asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            payTo: "0x0000000000000000000000000000000000000001",
            maxTimeoutSeconds: 300,
            extra: { name: "USDC", version: "2" },
        },
    ],
    extensions: { bazaar: { info: {} } },
};

// Enter answers the unpaid key purchase with its terms and a paid one with
// the given response, and records the requests gen sends it.
function enterStub(paid = new Response("{}", { status: 402 })) {
    const requests: Request[] = [];
    const fetch = async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.headers.has("payment-signature")) return paid;
        return new Response("{}", {
            status: 402,
            headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(ENTER_TERMS)) },
        });
    };
    return { requests, ENTER: { fetch } as unknown as Fetcher };
}

async function fetchGen(
    path: string,
    ENTER: Fetcher,
    init: RequestInit = {},
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://staging.gen.pollinations.ai${path}`, init),
        { ...env, ENTER } as CloudflareBindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

describe("x402 per-image payment", () => {
    // Runs first: a cached challenge from a later test would skip Enter.
    it("keeps the 401 when Enter cannot be reached", async () => {
        const fetch = async () => {
            throw new Error("Network connection lost");
        };
        for (let i = 0; i < 2; i++) {
            const response = await fetchGen(
                "/image/a%20red%20fox?model=zimage",
                { fetch } as unknown as Fetcher,
            );
            expect(response.status).toBe(401);
            await response.body?.cancel();
        }
    });

    it("asks a keyless default-model image request for Enter's terms on this image", async () => {
        const enter = enterStub();
        const path = "/image/a%20red%20fox?model=zimage";
        const response = await fetchGen(path, enter.ENTER);

        expect(response.status).toBe(402);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        const terms = JSON.parse(
            atob(response.headers.get("PAYMENT-REQUIRED") ?? ""),
        );
        expect(terms.accepts).toEqual(ENTER_TERMS.accepts);
        expect(terms.resource.url).toBe(
            `https://staging.gen.pollinations.ai${path}`,
        );
        expect(terms.extensions).toBeUndefined();
        await expect(response.json()).resolves.toMatchObject({
            status: 402,
            error: {
                code: "PAYMENT_REQUIRED",
                message: expect.stringContaining("x402"),
            },
        });
        expect(new URL(enter.requests[0].url).pathname).toBe(
            "/api/x402/keys/0.01",
        );
    });

    it("keeps the 401 for other models, POST without a model and other methods", async () => {
        const enter = enterStub();
        const response = await fetchGen(
            "/image/a%20red%20fox?model=flux",
            enter.ENTER,
        );
        expect(response.status).toBe(401);
        await response.body?.cancel();

        // POST defaults to another model, so it must name the pilot model.
        const unnamed = await fetchGen("/v1/images/generations", enter.ENTER, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: "a red fox" }),
        });
        expect(unnamed.status).toBe(401);
        await unnamed.body?.cancel();

        // Only the method each route serves can pay.
        const wrongMethod = await fetchGen(
            "/v1/images/generations?model=zimage",
            enter.ENTER,
        );
        expect(wrongMethod.status).not.toBe(402);
        await wrongMethod.body?.cancel();
        expect(enter.requests).toHaveLength(0);
    });

    it("returns Enter's refusal when the payment does not go through", async () => {
        const enter = enterStub(
            Response.json({ error: "Payment already used" }, { status: 409 }),
        );
        const response = await fetchGen("/v1/images/generations", enter.ENTER, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "payment-signature": "signed",
            },
            body: JSON.stringify({ prompt: "a red fox", model: "zimage" }),
        });

        expect(response.status).toBe(409);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        await expect(response.json()).resolves.toEqual({
            error: "Payment already used",
        });
        expect(enter.requests[0].headers.get("payment-signature")).toBe(
            "signed",
        );
    });
});

describe("x402 pilot body gate", () => {
    // The pilot check runs before auth, so it must never buffer more than a
    // pilot-sized body: an unauthenticated caller streaming a sizeless POST
    // would otherwise pin isolate memory and CPU in the clone and JSON parse
    // before the request reaches auth.
    function jsonStream(json: string, chunkBytes = 64 * 1024) {
        const bytes = new TextEncoder().encode(json);
        let sent = 0;
        return new ReadableStream<Uint8Array>({
            pull(controller) {
                if (sent >= bytes.byteLength) {
                    controller.close();
                    return;
                }
                const end = Math.min(sent + chunkBytes, bytes.byteLength);
                controller.enqueue(bytes.slice(sent, end));
                sent = end;
            },
        });
    }

    async function postStream(
        enter: ReturnType<typeof enterStub>,
        json: string,
        headers: Record<string, string> = {},
    ) {
        const request = new Request(
            "https://staging.gen.pollinations.ai/v1/images/generations",
            {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: jsonStream(json),
                duplex: "half",
            } as RequestInit,
        );
        // A streamed body carries no content-length header unless set.
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            request,
            { ...env, ENTER: enter.ENTER } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    }

    it("never parses a sizeless body larger than the pilot bound", async () => {
        const enter = enterStub();
        // The model sits at the very end: recognizing it requires reading
        // the whole body, which the pre-auth gate must refuse to do. The
        // padding is a passthrough key, so the route's schema accepts the
        // body once the gate hands it back.
        const json = JSON.stringify({
            prompt: "a red fox",
            padding: "a".repeat(256 * 1024),
            model: "zimage",
        });
        const response = await postStream(enter, json);
        // Unpatched, the pilot clones and parses all 256 KiB before auth and
        // offers payment (402); bounded, the gate stops reading after the
        // first byte past 64 KiB and the request settles without the pilot.
        expect(response.status).toBe(401);
        await response.body?.cancel();
    });

    it("still offers payment for a small sizeless body", async () => {
        const enter = enterStub();
        const json = JSON.stringify({
            prompt: "a red fox",
            model: "zimage",
        });
        const response = await postStream(enter, json);
        expect(response.status).toBe(402);
        expect(response.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
        await response.body?.cancel();
    });

    it("skips a body whose declared size exceeds the bound", async () => {
        const enter = enterStub();
        const json = JSON.stringify({
            prompt: "a red fox",
            padding: "a".repeat(128 * 1024),
            model: "zimage",
        });
        const response = await postStream(enter, json, {
            "content-length": String(json.length),
        });
        expect(response.status).toBe(401);
        await response.body?.cancel();
    });
});
