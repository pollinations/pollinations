/// <reference types="vite/client" />
import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import {
    releaseWalletHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import {
    createTestApiKey,
    createTestUser,
} from "@shared/test/fixtures/index.ts";
import {
    decodePaymentRequiredHeader,
    encodePaymentSignatureHeader,
} from "@x402/core/http";
import { drizzle } from "drizzle-orm/d1";
import type { Hono } from "hono";
import { expect, test, vi } from "vitest";
import worker from "../src/index.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

// Exercise the real Enter route while keeping each Worker's binding types local.
const [x402KeysRoutes] = Object.values(
    import.meta.glob<Pick<Hono, "request">>(
        "../../enter.pollinations.ai/src/routes/x402-keys.ts",
        { eager: true, import: "x402KeysRoutes" },
    ),
);
const facilitator = "https://facilitator.test";
const chain = "eip155:84532";
const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lPFCAAAAAABJRU5ErkJggg==";

test("two prepaid purchases can each authorize only their own funded, bounded work", async () => {
    const userId = await createTestUser({ tierBalance: 1 });
    const calls: string[] = [];
    const billed: TinybirdEvent[] = [];
    let paymentsSettled = 0;
    let imageResponse = Promise.resolve(
        Response.json({ error: "temporarily unavailable" }, { status: 503 }),
    );
    const transport = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (url.origin === facilitator) {
                if (url.pathname === "/supported")
                    return Response.json({
                        kinds: [
                            { x402Version: 2, scheme: "exact", network: chain },
                        ],
                        extensions: [],
                        signers: {},
                    });
                const { paymentPayload } = (await request.json()) as {
                    paymentPayload: {
                        payload: {
                            authorization: { from: string; nonce: string };
                        };
                    };
                };
                const { from: payer, nonce } =
                    paymentPayload.payload.authorization;
                if (url.pathname === "/verify")
                    return Response.json({ isValid: true, payer });
                if (url.pathname === "/settle") {
                    paymentsSettled++;
                    return Response.json({
                        success: true,
                        transaction: nonce,
                        network: chain,
                        payer,
                    });
                }
            }
            if (url.hostname.endsWith(".amazonaws.com")) {
                calls.push("bedrock");
                return (await imageResponse).clone();
            }
            if (url.hostname === "api.stability.ai") {
                calls.push("stability");
                return new Response(null, { status: 503 });
            }
            if (request.headers.has("x-portkey-azure-resource-name")) {
                calls.push("chat");
                return Response.json({
                    id: "local",
                    object: "chat.completion",
                    model: "openai/gpt-5.4-nano",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 10,
                        completion_tokens: 5,
                        total_tokens: 15,
                    },
                });
            }
            if (url.pathname === "/v0/events") {
                const row = await request.json<TinybirdEvent>();
                if (row.isBilledUsage) billed.push(row);
                return Response.json({ successful_rows: 1 });
            }
            if (url.hostname.endsWith("tinybird.co"))
                return Response.json({ data: [] });
            throw new Error(
                `Unexpected fixture request to ${url.host}${url.pathname}`,
            );
        });

    const computerFetch = vi.fn(async () => Response.json({ tools: [] }));
    const bindings = withInlineGenerationCoordinator({
        ...env,
        COMPUTER_MCP: { ...env.COMPUTER_MCP, fetch: computerFetch },
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        STABILITY_API_KEY: "test",
        AZURE_MYCELI_PROD_API_KEY: "test",
    });
    const purchaseEnv = {
        ...env,
        BETTER_AUTH_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "a-local-only-32-byte-test-secret-value",
        WEFT_FACILITATOR_URL: facilitator,
        WEFT_NETWORK: chain,
        WEFT_SELLER_API_KEY: "ax_test",
        WEFT_PAY_TO: `0x${"ab".repeat(20)}`,
        X402_HOLDING_USER_ID: userId,
    };
    async function purchase(amount: string, buyer: string) {
        const path = `http://localhost/${amount}`;
        const ctx = createExecutionContext();
        const terms = await x402KeysRoutes.request(
            path,
            { method: "POST" },
            purchaseEnv,
            ctx,
        );
        expect(terms.status).toBe(402);
        const termsHeader = terms.headers.get("payment-required");
        if (!termsHeader) throw new Error("Missing test payment terms");
        const challenge = decodePaymentRequiredHeader(termsHeader);
        const accepted = challenge.accepts[0];
        const signature = encodePaymentSignatureHeader({
            x402Version: 2,
            resource: challenge.resource,
            accepted,
            payload: {
                authorization: {
                    from: `0x${buyer.repeat(20)}`,
                    to: accepted.payTo,
                    value: accepted.amount,
                    validAfter: "0",
                    validBefore: "9999999999",
                    nonce: `0x${buyer.repeat(32)}`,
                },
                signature: `0x${"00".repeat(65)}`,
            },
        });
        const response = await x402KeysRoutes.request(
            path,
            { method: "POST", headers: { "payment-signature": signature } },
            purchaseEnv,
            ctx,
        );
        expect(response.status).toBe(200);
        const issued = await response.json<{
            id: string;
            key: string;
            pollen: number;
        }>();
        await waitOnExecutionContext(ctx);
        expect(issued.pollen).toBe(Number(amount));
        return issued;
    }

    async function spend(key: string, product: "image" | "chat") {
        const ctx = createExecutionContext();
        const prompt = crypto.randomUUID();
        const request =
            product === "image"
                ? new Request(
                      `https://gen.pollinations.ai/image/${prompt}?model=stable-image-core`,
                      { headers: { authorization: `Bearer ${key}` } },
                  )
                : new Request(
                      "https://gen.pollinations.ai/v1/chat/completions",
                      {
                          method: "POST",
                          headers: {
                              authorization: `Bearer ${key}`,
                              "content-type": "application/json",
                          },
                          body: JSON.stringify({
                              model: "openai/gpt-5.4-nano",
                              messages: [{ role: "user", content: prompt }],
                          }),
                      },
                  );
        const response = await worker.fetch(request, bindings, ctx);
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
        return response.status;
    }

    try {
        const first = await purchase("0.01", "11");
        const second = await purchase("0.04", "22");
        expect(paymentsSettled).toBe(2);
        expect(first.id).not.toBe(second.id);
        for (const purchase of [first, second]) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/mcp/computer", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${purchase.key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/list",
                    }),
                }),
                bindings,
                ctx,
            );
            expect(response.status).toBe(403);
            await waitOnExecutionContext(ctx);
        }
        expect(computerFetch).not.toHaveBeenCalled();
        expect(await spend(first.key, "image")).toBe(402);
        expect(await spend(second.key, "chat")).toBe(403);
        const db = drizzle(env.DB);
        const holdId = crypto.randomUUID();
        const keyBudget = (id: string) =>
            env.DB.prepare("SELECT pollen_balance FROM apikey WHERE id = ?")
                .bind(id)
                .first<number>("pollen_balance");
        expect(
            await reserveWalletHold(db, {
                id: holdId,
                userId,
                bucket: "pack",
                amount: 0.05,
            }),
        ).toBe(true);
        try {
            expect(await spend(second.key, "image")).toBe(402);
            expect(await keyBudget(second.id)).toBe(0.04);
        } finally {
            await releaseWalletHold(db, userId, holdId);
        }
        expect(calls).toEqual([]);
        expect(await spend(second.key, "image")).toBeGreaterThanOrEqual(500);
        expect(calls).toEqual(["bedrock"]);

        let finishImage = (_response: Response) => {};
        imageResponse = new Promise((resolve) => {
            finishImage = resolve;
        });
        const admitted = spend(second.key, "image");
        try {
            await vi.waitFor(() =>
                expect(calls).toEqual(["bedrock", "bedrock"]),
            );
            const image = Response.json({ images: [png] });
            imageResponse = Promise.resolve(image);
            expect(await spend(second.key, "image")).toBe(402);
        } finally {
            finishImage(Response.json({ images: [png] }));
        }
        expect(await admitted).toBe(200);
        expect(await spend(second.key, "image")).toBe(402);
        expect(calls).toEqual(["bedrock", "bedrock"]);
        expect(billed).toMatchObject([
            { apiKeyId: second.id, totalPrice: 0.04 },
        ]);
        const balances = await env.DB.prepare(
            "SELECT u.pack_balance AS wallet, a.pollen_balance AS budget FROM apikey a JOIN user u ON a.user_id = u.id WHERE a.id = ?",
        )
            .bind(first.id)
            .first();
        expect(balances).toEqual({ wallet: 0.01, budget: 0.01 });
        expect(await keyBudget(second.id)).toBe(0);

        const ordinary = await createTestApiKey({ userId, pollenBudget: 0.5 });
        expect(await spend(ordinary.key, "chat")).toBe(200);
        expect(calls).toEqual(["bedrock", "bedrock", "chat"]);
    } finally {
        transport.mockRestore();
    }
});
