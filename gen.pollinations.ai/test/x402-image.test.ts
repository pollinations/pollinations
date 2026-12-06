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
