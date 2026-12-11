import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test } from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, vi } from "vitest";
import worker from "../src/index.ts";
import {
    reportZeroClickUsage,
    withZeroClick,
    zeroClickRefusal,
} from "../src/zeroclick.ts";

const ORIGIN = "https://staging.gen.pollinations.ai";
const SECRET = "zcsec_test_secret";

const zeroClickEnv = (houseKey: string) =>
    ({
        ...env,
        ZEROCLICK_SIGNING_SECRETS: `hsec_test:${SECRET}`,
        ZEROCLICK_USAGE_READ_KEY: "zc_read",
        ZEROCLICK_USAGE_WRITE_KEY: "zc_write",
        ZEROCLICK_HOUSE_KEY: houseKey,
    }) as CloudflareBindings;

const hex = (bytes: ArrayBuffer) =>
    [...new Uint8Array(bytes)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");

/** Signs as ZeroClick's signature spec describes, independently of the SDK. */
async function signed(
    path: string,
    {
        agentId,
        secret = SECRET,
        body,
    }: { agentId?: string; secret?: string; body?: string } = {},
): Promise<Request> {
    const method = body === undefined ? "GET" : "POST";
    const encode = (text: string) => new TextEncoder().encode(text);
    const t = Math.floor(Date.now() / 1000);
    const bodyHash = hex(
        await crypto.subtle.digest("SHA-256", encode(body ?? "")),
    );
    const key = await crypto.subtle.importKey(
        "raw",
        encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const v1 = hex(
        await crypto.subtle.sign(
            "HMAC",
            key,
            encode(
                [t, method, path, bodyHash, "zcreq_test", agentId ?? ""].join(
                    "\n",
                ),
            ),
        ),
    );
    return new Request(`${ORIGIN}${path}`, {
        method,
        body,
        headers: {
            "zc-signature": `t=${t},kid=hsec_test,v1=${v1}`,
            "zc-request-id": "zcreq_test",
            ...(agentId && { "zc-agent-id": agentId }),
            ...(body && { "content-type": "application/json" }),
        },
    });
}

async function fetchWorker(
    request: Request,
    bindings: CloudflareBindings,
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, bindings, ctx);
    await waitOnExecutionContext(ctx);
    return response;
}

afterEach(() => {
    vi.restoreAllMocks();
});

const bearer = (init?: RequestInit) =>
    new Headers(init?.headers).get("authorization");

describe("ZeroClick storefront requests", () => {
    test("a signed model list shows prices with the markup", async ({
        paidApiKey,
    }) => {
        const bindings = zeroClickEnv(paidApiKey);
        const plain = await fetchWorker(
            new Request(`${ORIGIN}/text/models`),
            bindings,
        );
        const marked = await fetchWorker(
            await signed("/text/models"),
            bindings,
        );
        expect(marked.status).toBe(200);

        type Model = { name: string; pricing: Record<string, string> };
        const base = ((await plain.json()) as Model[]).find(
            (model) => model.pricing.promptTextTokens,
        ) as Model;
        const sold = ((await marked.json()) as Model[]).find(
            (model) => model.name === base.name,
        ) as Model;
        expect(Number(sold.pricing.promptTextTokens)).toBeCloseTo(
            Number(base.pricing.promptTextTokens) * 1.1,
            15,
        );
        expect(sold.pricing.currency).toBe(base.pricing.currency);
    });

    test("a wrong signature is refused", async ({ paidApiKey }) => {
        const response = await fetchWorker(
            await signed("/text/models", { secret: "zcsec_someone_else" }),
            zeroClickEnv(paidApiKey),
        );
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({
            error: "invalid_zeroclick_signature",
        });
    });

    test("a signed request reaches only storefront routes", async ({
        paidApiKey,
    }) => {
        const response = await fetchWorker(
            await signed("/account/balance"),
            zeroClickEnv(paidApiKey),
        );
        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toEqual({ error: "not_found" });
    });

    test("an unsigned request cannot claim to come from ZeroClick", async () => {
        let served: Request | undefined;
        await withZeroClick(
            new Request(`${ORIGIN}/image/cat`, {
                headers: {
                    authorization: "Bearer sk_own",
                    "zc-service": "image-generation",
                    "zc-request-id": "zcreq_forged",
                    "zc-agent-id": "agt_forged",
                },
            }),
            zeroClickEnv("sk_house"),
            (request) => {
                served = request;
                return new Response("ok");
            },
        );
        expect(
            [...(served as Request).headers.keys()].filter((name) =>
                name.startsWith("zc-"),
            ),
        ).toEqual([]);
        expect(served?.headers.get("authorization")).toBe("Bearer sk_own");
    });

    test("a probe of a paid route gets its price", async ({ paidApiKey }) => {
        const response = await fetchWorker(
            await signed("/image/zeroclick-probe-cache-miss?model=zimage"),
            zeroClickEnv(paidApiKey),
        );
        expect(response.status).toBe(402);
        const body = (await response.json()) as {
            usage: { maxQuantity: number }[];
        };
        expect(body).toMatchObject({
            error: "payment_required",
            serviceSlug: "image-generation",
            usage: [{ meterSlug: "pollen_micros" }],
        });
        expect(body.usage[0].maxQuantity).toBeGreaterThan(0);
    });

    test("a signed body is verified and still reaches the route", async ({
        paidApiKey,
    }) => {
        const response = await fetchWorker(
            await signed("/v1/chat/completions", {
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    messages: [{ role: "user", content: "zeroclick probe" }],
                }),
            }),
            zeroClickEnv(paidApiKey),
        );
        expect(response.status).toBe(402);
        await expect(response.json()).resolves.toMatchObject({
            error: "payment_required",
            serviceSlug: "text-generation",
        });
    });

    test("a buyer without funds is refused before generation", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
                Response.json({ allowed: false, reason: "usage_exhausted" }),
            );
        const refusal = await zeroClickRefusal(
            new Headers({
                "zc-service": "text-generation",
                "zc-request-id": "zcreq_test",
                "zc-agent-id": "agt_test",
            }),
            zeroClickEnv("sk_house"),
            0.002,
        );
        expect(refusal?.status).toBe(402);
        expect(bearer(fetchSpy.mock.calls[0][1])).toBe("Bearer zc_read");
    });

    test("a request without a price estimate still needs a buyer", async () => {
        const refusal = await zeroClickRefusal(
            new Headers({
                "zc-service": "text-generation",
                "zc-request-id": "zcreq_test",
            }),
            zeroClickEnv("sk_house"),
            0,
        );
        expect(refusal?.status).toBe(402);
        await expect(refusal?.json()).resolves.toMatchObject({
            usage: [{ maxQuantity: 1 }],
        });
    });

    test("usage is reported at our cost in millionths of a dollar", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                recorded: true,
                duplicate: false,
                usageEvent: {
                    id: "use_test",
                    zcAgentId: "agt_test",
                    zcRequestId: null,
                    idempotencyKey: "zcreq_test",
                    meterSlug: "pollen_micros",
                    quantity: 12346,
                    totalCostUsd: "0.013581",
                    source: "async",
                    occurredAt: "2026-12-11T00:00:00.000Z",
                },
            }),
        );
        await reportZeroClickUsage(
            new Headers({
                "zc-service": "text-generation",
                "zc-request-id": "zcreq_test",
                "zc-agent-id": "agt_test",
            }),
            zeroClickEnv("sk_house"),
            0.0123456,
        );
        const [url, init] = fetchSpy.mock.calls[0];
        expect(String(url)).toBe("https://api.zeroclick.io/v1/usage");
        expect(bearer(init)).toBe("Bearer zc_write");
        expect(JSON.parse(String(init?.body))).toEqual({
            zcAgentId: "agt_test",
            idempotencyKey: "zcreq_test",
            serviceSlug: "text-generation",
            meterSlug: "pollen_micros",
            quantity: 12346,
        });
    });
});
