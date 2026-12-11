import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { test } from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, vi } from "vitest";
import worker from "../src/index.ts";
import { textAttemptCost } from "../src/utils/wallet-hold.ts";
import {
    reportZeroClickUsage,
    UNREPORTED_USAGE_PREFIX,
    withZeroClick,
    zeroClickRefusal,
} from "../src/zeroclick.ts";

const ORIGIN = "https://staging.gen.pollinations.ai";
const SECRET = "zcsec_test_secret";

const zeroClickEnv = (
    houseKey: string,
    signingSecrets = `hsec_test:${SECRET}`,
) =>
    ({
        ...env,
        ZEROCLICK_SIGNING_SECRETS: signingSecrets,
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
        kid = "hsec_test",
        body,
    }: { agentId?: string; secret?: string; kid?: string; body?: string } = {},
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
            "zc-signature": `t=${t},kid=${kid},v1=${v1}`,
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

/** The price a signed request without a buyer is told it needs. */
async function probePrice(
    path: string,
    houseKey: string,
    body?: string,
): Promise<number> {
    const response = await fetchWorker(
        await signed(path, { body }),
        zeroClickEnv(houseKey),
    );
    expect(response.status).toBe(402);
    const refusal = (await response.json()) as {
        usage: { maxQuantity: number }[];
    };
    return refusal.usage[0].maxQuantity;
}

const usageRecorded = () =>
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
    });

const buyerHeaders = () =>
    new Headers({
        "zc-service": "text-generation",
        "zc-request-id": "zcreq_test",
        "zc-agent-id": "agt_test",
    });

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

    test("an encoded path is the route the router serves", async ({
        paidApiKey,
    }) => {
        const response = await fetchWorker(
            await signed("/image/%6dodels"),
            zeroClickEnv(paidApiKey),
        );
        const plain = await fetchWorker(
            new Request(`${ORIGIN}/image/models`),
            zeroClickEnv(paidApiKey),
        );
        type Model = { name: string; pricing: Record<string, string> };
        const price = (models: Model[], name?: string) =>
            models.find((model) =>
                name
                    ? model.name === name
                    : Number(model.pricing.completionImageTokens) > 0,
            ) as Model;
        const base = price((await plain.json()) as Model[]);
        const sold = price((await response.json()) as Model[], base.name);
        expect(Number(sold.pricing.completionImageTokens)).toBeCloseTo(
            Number(base.pricing.completionImageTokens) * 1.1,
            15,
        );
    });

    test("an unknown key id is refused before the body is read", async () => {
        const request = await signed("/v1/chat/completions", {
            kid: "hsec_unknown",
            body: "{}",
        });
        const response = await withZeroClick(
            request,
            zeroClickEnv("sk_house"),
            () => new Response("served"),
        );
        expect(response.status).toBe(401);
        expect(request.bodyUsed).toBe(false);
    });

    test("a signed body over the cap is refused", async () => {
        const megabyte = new Uint8Array(1024 * 1024);
        let sent = 0;
        const request = new Request(`${ORIGIN}/v1/chat/completions`, {
            method: "POST",
            headers: (await signed("/v1/chat/completions", { body: "" }))
                .headers,
            body: new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (sent++ < 70) controller.enqueue(megabyte);
                    else controller.close();
                },
            }),
            duplex: "half",
        } as RequestInit);
        const response = await withZeroClick(
            request,
            zeroClickEnv("sk_house"),
            () => new Response("served"),
        );
        expect(response.status).toBe(400);
    });

    test("signing secrets that are not whole pairs switch the storefront off", async () => {
        for (const secrets of [
            `hsec_test:${SECRET},`,
            `hsec_test:${SECRET}, hsec_next:x`,
            "hsec_test",
            ":x",
        ]) {
            const response = await withZeroClick(
                await signed("/text/models"),
                zeroClickEnv("sk_house", secrets),
                () => new Response("served"),
            );
            expect(response.status).toBe(401);
        }
    });

    test("a signing secret may contain a colon", async () => {
        const response = await withZeroClick(
            await signed("/text/models", { secret: "zcsec:with:colons" }),
            zeroClickEnv("sk_house", "hsec_test:zcsec:with:colons"),
            () => Response.json([]),
        );
        expect(response.status).toBe(200);
    });

    test("a verified request runs as the internal account, never async", async () => {
        const request = await signed("/image/cat");
        request.headers.set("prefer", "respond-async");
        request.headers.set("authorization", "Bearer sk_buyer");
        let served: Request | undefined;
        await withZeroClick(request, zeroClickEnv("sk_house"), (request) => {
            served = request;
            return new Response("ok");
        });
        expect(served?.headers.get("authorization")).toBe("Bearer sk_house");
        expect(served?.headers.get("zc-service")).toBe("image-generation");
        expect(served?.headers.has("prefer")).toBe(false);
        expect(served?.headers.has("zc-signature")).toBe(false);
    });

    test("speech is priced from its text before any work", async ({
        paidApiKey,
    }) => {
        const short = await probePrice(
            "/audio/zeroclick-probe-short?model=openai/tts-1-hd",
            paidApiKey,
        );
        const long = await probePrice(
            `/audio/${"zeroclick-probe-long-".repeat(40)}?model=openai/tts-1-hd`,
            paidApiKey,
        );
        expect(long).toBeGreaterThan(short * 10);
    });

    test("a model list needs a buyer who can pay for its dearest model", async ({
        paidApiKey,
    }) => {
        const prices = await Promise.all(
            ["zimage", "sd3.5-large", "zimage,sd3.5-large"].map((model) =>
                probePrice(
                    `/image/zeroclick-probe-list?model=${model}`,
                    paidApiKey,
                ),
            ),
        );
        expect(prices[2]).toBe(Math.max(prices[0], prices[1]));
        expect(prices[1]).not.toBe(prices[0]);
    });

    test("a model's own backup provider does not raise the price", async ({
        paidApiKey,
    }) => {
        // GLM 5.3 falls back to a dearer provider and still bills its own price.
        const model = "z-ai/glm-5.3";
        const body = {
            model,
            messages: [{ role: "user", content: "zeroclick probe" }],
        };
        const micros = (id: keyof typeof TEXT_SERVICES) => {
            const cost = textAttemptCost(TEXT_SERVICES[id], body);
            const dollars = typeof cost === "number" ? cost : cost?.atLeast;
            return Math.round((dollars ?? 0) * 1e6);
        };
        const price = await probePrice(
            "/v1/chat/completions",
            paidApiKey,
            JSON.stringify(body),
        );
        // The route sizes the request with its defaults filled in, so the
        // price sits just above the bare body's and well below the backup's.
        expect(price).toBeGreaterThanOrEqual(micros(model));
        expect(price).toBeLessThan(micros(`${model}:azure:fireworks`));
    });

    test("media models are not sold through chat", async ({ paidApiKey }) => {
        const response = await fetchWorker(
            await signed("/v1/chat/completions", {
                body: JSON.stringify({
                    model: "zimage",
                    messages: [{ role: "user", content: "zeroclick probe" }],
                }),
            }),
            zeroClickEnv(paidApiKey),
        );
        expect(response.status).toBe(400);
    });

    test("the Messages API returns the price as ZeroClick reads it", async ({
        paidApiKey,
    }) => {
        const response = await fetchWorker(
            await signed("/v1/messages", {
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    max_tokens: 16,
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

    test("usage is reported at our price in millionths of a dollar", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(usageRecorded());
        await reportZeroClickUsage(
            buyerHeaders(),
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

    test("a usage report that fails is sent again as the same charge", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response("busy", { status: 503 }))
            .mockResolvedValueOnce(usageRecorded());
        await reportZeroClickUsage(
            buyerHeaders(),
            zeroClickEnv("sk_house"),
            0.0123456,
        );
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1][1]?.body).toBe(
            fetchSpy.mock.calls[0][1]?.body,
        );
    });

    test("a usage report with an unreadable reply is sent again", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response('{"recorded":'))
            .mockResolvedValueOnce(usageRecorded());
        await reportZeroClickUsage(
            buyerHeaders(),
            zeroClickEnv("sk_house"),
            0.0123456,
        );
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    test("a usage report ZeroClick rejects is not sent again", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
                Response.json({ error: "unknown_agent" }, { status: 404 }),
            );
        await expect(
            reportZeroClickUsage(
                buyerHeaders(),
                zeroClickEnv("sk_house"),
                0.0123456,
            ),
        ).rejects.toThrow();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // What is needed to send it again by hand is kept.
        await expect(
            env.KV.get(`${UNREPORTED_USAGE_PREFIX}zcreq_test`, "json"),
        ).resolves.toEqual({
            zcAgentId: "agt_test",
            idempotencyKey: "zcreq_test",
            serviceSlug: "text-generation",
            meterSlug: "pollen_micros",
            quantity: 12346,
        });
    });
});
