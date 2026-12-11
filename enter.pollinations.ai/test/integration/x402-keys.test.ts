import { createExecutionContext, env, SELF } from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import {
    decodePaymentRequiredHeader,
    encodePaymentSignatureHeader,
} from "@x402/core/http";
import type { PaymentPayload } from "@x402/core/types";
import { Hono } from "hono";
import { describe, expect, vi } from "vitest";
import type { Env } from "../../src/env.ts";
import { logger } from "../../src/middleware/logger.ts";
import { x402KeysRoutes } from "../../src/routes/x402-keys.ts";
import {
    creditPurchase,
    getPurchase,
    legacyPaymentId,
    paymentId,
    preparePurchase,
} from "../../src/services/x402-key-purchases.ts";
import { test } from "../fixtures.ts";

const randomHex = (bytes: number) =>
    `0x${Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("")}`;

// Every purchase creates one account, whose key carries the x402 source.
const x402Accounts = async () =>
    (await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM apikey WHERE json_extract(metadata, '$.createdVia') = 'x402'",
    ).first<number>("n")) ?? 0;

describe("x402 prepaid API keys", () => {
    test("documents the responses of every x402 key route", async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/docs/open-api/generate-schema",
        );
        const spec = (await response.json()) as {
            paths: Record<string, Record<string, { responses?: object }>>;
        };
        const operations = Object.entries(spec.paths)
            .filter(([path]) => path.includes("/x402/keys"))
            .flatMap(([path, methods]) =>
                Object.entries(methods).map(([method, operation]) => ({
                    route: `${method} ${path}`,
                    statuses: Object.keys(operation.responses ?? {}),
                })),
            );
        expect(operations).toHaveLength(3);
        for (const { route, statuses } of operations) {
            // An empty Responses Object makes the whole document invalid
            // OpenAPI, which strict validators and generators reject.
            expect(statuses.length, route).toBeGreaterThan(0);
            if (route.includes("{packKey}"))
                expect(statuses, route).toEqual(
                    expect.arrayContaining(["400", "402", "404", "409"]),
                );
        }
    });

    test("lists the existing fixed credit packs", async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/x402/keys",
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
            docs: string;
            amountUrl: string;
            packs: { packKey: string; priceUsd: number; method: string }[];
        };
        expect(body.docs).toContain("section=x402");
        expect(body.amountUrl).toBe(
            "http://localhost:3000/api/x402/keys/{amountUsd}",
        );
        expect(body.packs).toContainEqual(
            expect.objectContaining({
                packKey: "p2",
                priceUsd: 2,
                method: "POST",
            }),
        );
    });

    test("lists the payable key URLs for x402 discovery", async () => {
        const response = await SELF.fetch(
            "https://enter.pollinations.ai/.well-known/x402",
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
            version: number;
            resources: string[];
        };
        expect(body.version).toBe(1);
        expect(body.resources.slice(0, 2)).toEqual([
            "https://enter.pollinations.ai/api/x402/keys/1",
            "https://enter.pollinations.ai/api/x402/keys/p2",
        ]);
    });

    test("documents both purchase methods", async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/docs/open-api/generate-schema",
        );
        expect(response.status).toBe(200);
        const schema = (await response.json()) as {
            paths: Record<string, Record<string, unknown>>;
        };
        const purchase = Object.entries(schema.paths).find(
            ([path]) => path.includes("x402/keys") && path.includes("packKey"),
        )?.[1];
        if (!purchase) {
            throw new Error(
                `Missing x402 purchase route: ${Object.keys(schema.paths)
                    .filter((path) => path.includes("x402"))
                    .join(", ")}`,
            );
        }
        expect(purchase).toHaveProperty("get");
        expect(purchase).toHaveProperty("post");
    });

    test("does not advertise payment terms before the seller is configured", async () => {
        for (const method of ["GET", "POST"]) {
            const response = await SELF.fetch(
                "http://localhost:3000/api/x402/keys/p2",
                { method },
            );
            expect(response.status).toBe(503);
            expect(response.headers.get("payment-required")).toBeNull();
        }
    });

    test("rejects invalid purchase amounts", async () => {
        for (const method of ["GET", "POST"]) {
            for (const value of ["0", "0.50", "0.99", "10000.01", "1e2"]) {
                const response = await SELF.fetch(
                    `http://localhost:3000/api/x402/keys/${value}`,
                    { method },
                );
                expect(response.status).toBe(404);
            }
        }
    });

    test("offers an exact x402 challenge", async () => {
        // The SDK needs facilitator capabilities to build the challenge.
        const originalFetch = globalThis.fetch;
        vi.stubGlobal(
            "fetch",
            (input: RequestInfo | URL, init?: RequestInit) => {
                const url = new URL(
                    input instanceof Request ? input.url : String(input),
                );
                if (
                    url.href === "https://x402.staging.weft.network/supported"
                ) {
                    return Promise.resolve(
                        Response.json({
                            kinds: [
                                {
                                    x402Version: 2,
                                    scheme: "exact",
                                    network: "eip155:84532",
                                },
                            ],
                            extensions: [],
                            signers: {},
                        }),
                    );
                }
                return originalFetch(input, init);
            },
        );
        for (const method of ["GET", "POST"]) {
            for (const [value, atomicAmount] of [
                ["p2", "2000000"],
                ["1.50", "1500000"],
            ]) {
                const response = await x402KeysRoutes.request(
                    `http://localhost/${value}`,
                    { method },
                    {
                        ...env,
                        WEFT_SELLER_API_KEY: "ax_test",
                        WEFT_FACILITATOR_URL:
                            "https://x402.staging.weft.network",
                        WEFT_NETWORK: "eip155:84532",
                        WEFT_PAY_TO:
                            "0x3b0b371ae3cb08f272b87319684f6518b3b313a0",
                    },
                );
                expect(response.status).toBe(402);
                const terms = response.headers.get("payment-required");
                if (!terms) throw new Error("Missing x402 payment terms");
                const challenge = decodePaymentRequiredHeader(terms);
                expect(challenge.x402Version).toBe(2);
                expect(challenge.accepts).toContainEqual(
                    expect.objectContaining({
                        scheme: "exact",
                        network: "eip155:84532",
                        amount: atomicAmount,
                        payTo: "0x3b0b371ae3cb08f272b87319684f6518b3b313a0",
                    }),
                );
                expect(challenge.resource.mimeType).toBe("application/json");
                // Bazaar's query-style discovery only describes GET.
                expect(Boolean(challenge.extensions?.bazaar)).toBe(
                    method === "GET",
                );
            }
        }
    });

    test("credits a purchase's own account only once", async () => {
        const id = crypto.randomUUID();
        const issued = await preparePurchase(env, undefined, id, "1.50");
        expect(issued.key).toMatch(/^sk_/);
        const pending = await getPurchase(env.DB, id);
        expect(pending?.credited_at).toBeNull();
        expect(pending?.user_id).toBe(issued.userId);
        expect(pending?.encrypted_key).not.toContain(issued.key);
        const accounts = await x402Accounts();
        await expect(
            preparePurchase(env, undefined, id, "1.50"),
        ).rejects.toThrow("already used");
        // The refused replay leaves no account or key behind.
        expect(await x402Accounts()).toBe(accounts);
        expect((await getPurchase(env.DB, id))?.key_id).toBe(issued.id);

        const before = await SELF.fetch(
            "http://localhost:3000/api/account/balance",
            { headers: { Authorization: `Bearer ${issued.key}` } },
        );
        expect(before.status).toBe(200);
        expect(await before.json()).toMatchObject({ balance: 0 });

        await Promise.all([
            creditPurchase(env.DB, id, issued.userId, issued.id),
            creditPurchase(env.DB, id, issued.userId, issued.id),
        ]);
        await creditPurchase(env.DB, id, issued.userId, issued.id);

        const keyBalance = await SELF.fetch(
            "http://localhost:3000/api/account/balance",
            { headers: { Authorization: `Bearer ${issued.key}` } },
        );
        expect(keyBalance.status).toBe(200);
        expect(await keyBalance.json()).toMatchObject({ balance: 1.5 });
        const account = await env.DB.prepare(
            "SELECT pack_balance, quest_pollen_restricted FROM user WHERE id = ?",
        )
            .bind(issued.userId)
            .first<{ pack_balance: number; quest_pollen_restricted: number }>();
        expect(account).toEqual({
            pack_balance: 1.5,
            quest_pollen_restricted: 1,
        });

        const delegated = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: issued.id,
            parentRequestId: crypto.randomUUID(),
        });
        for (const key of [issued.key, delegated]) {
            const headers = { Authorization: `Bearer ${key}` };
            const status = await SELF.fetch(
                "http://localhost:3000/api/account/key",
                { headers },
            );
            expect(status.status).toBe(200);
            expect(await status.json()).toMatchObject({
                id: issued.id,
                // No owner, so media lets it upload but not list or manage.
                userId: null,
                pollenBudget: null,
            });
            for (const path of [
                "account/profile",
                "account/apps",
                "account/usage",
                "account/integrations",
                "oauth/userinfo",
                "device/userinfo",
            ]) {
                const response = await SELF.fetch(
                    `http://localhost:3000/api/${path}`,
                    { headers },
                );
                expect(response.status, path).toBe(403);
            }
        }

        const listKeys = await SELF.fetch(
            "http://localhost:3000/api/account/keys",
            { headers: { Authorization: `Bearer ${issued.key}` } },
        );
        expect(listKeys.status).toBe(403);
        const createChild = await SELF.fetch(
            "http://localhost:3000/api/account/keys",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${issued.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    name: "child",
                    type: "secret",
                    pollenBudget: 0.1,
                }),
            },
        );
        expect(createChild.status).toBe(403);
        expect((await getPurchase(env.DB, id))?.credited_at).not.toBeNull();
    });

    test("rejects reusing one payment for a different pack", async () => {
        const id = crypto.randomUUID();
        await preparePurchase(env, undefined, id, "p2");
        await expect(preparePurchase(env, undefined, id, "p5")).rejects.toThrow(
            "already used",
        );
    });

    test("answers a settled payment replayed for another pack with 409", async () => {
        const signature = encodePaymentSignatureHeader({
            x402Version: 2,
            accepted: {
                network: "eip155:84532",
                asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            },
            payload: {
                authorization: { from: randomHex(20), nonce: randomHex(32) },
            },
        } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0]);
        const id = await paymentId(signature);
        const issued = await preparePurchase(env, undefined, id, "p2");
        await creditPurchase(env.DB, id, issued.userId, issued.id);

        const response = await x402KeysRoutes.request(
            "http://localhost/p5",
            { method: "POST", headers: { "payment-signature": signature } },
            {
                ...env,
                WEFT_SELLER_API_KEY: "ax_test",
                WEFT_FACILITATOR_URL: "https://x402.staging.weft.network",
                WEFT_NETWORK: "eip155:84532",
                WEFT_PAY_TO: "0x3b0b371ae3cb08f272b87319684f6518b3b313a0",
            },
            createExecutionContext(),
        );
        expect(response.status).toBe(409);
    });

    describe("replays and races", () => {
        const facilitator = "https://x402.staging.weft.network";
        // Mounted with the app logger, which the credit-failure branch uses.
        const app = new Hono<Env>().use("*", logger).route("/", x402KeysRoutes);
        const send = (pack: string, headers: Record<string, string> = {}) =>
            app.request(
                `http://localhost/${pack}`,
                { method: "POST", headers },
                {
                    ...env,
                    WEFT_SELLER_API_KEY: "ax_test",
                    WEFT_FACILITATOR_URL: facilitator,
                    WEFT_NETWORK: "eip155:84532",
                    WEFT_PAY_TO: "0x3b0b371ae3cb08f272b87319684f6518b3b313a0",
                },
                createExecutionContext(),
            );

        // Totals across every purchase's own account.
        const ledger = async () =>
            (await env.DB.prepare(
                `SELECT
                    (SELECT COALESCE(SUM(pack_balance), 0) FROM user WHERE id LIKE 'x402\\_%' ESCAPE '\\') AS paid,
                    (SELECT COUNT(*) FROM apikey WHERE json_extract(metadata, '$.createdVia') = 'x402') AS keys,
                    (SELECT COUNT(*) FROM x402_key_purchase) AS purchases`,
            ).first()) as Record<"paid" | "keys" | "purchases", number>;

        const payer = "0x1111111111111111111111111111111111111111";

        // Facilitator stand-in that logs every call. Unless told to refuse,
        // it verifies and settles everything, so the route alone must keep
        // payments single-use.
        function stubFacilitator(
            onVerify?: () => Promise<void>,
            refusals: Record<string, unknown> = {},
        ) {
            const calls: string[] = [];
            const originalFetch = globalThis.fetch;
            vi.stubGlobal(
                "fetch",
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    const url = new URL(
                        input instanceof Request ? input.url : String(input),
                    );
                    if (url.origin !== facilitator)
                        return originalFetch(input, init);
                    calls.push(url.pathname);
                    if (url.pathname === "/verify") await onVerify?.();
                    const body = {
                        "/supported": {
                            kinds: [
                                {
                                    x402Version: 2,
                                    scheme: "exact",
                                    network: "eip155:84532",
                                },
                            ],
                            extensions: [],
                            signers: {},
                        },
                        "/verify": { isValid: true, payer },
                        "/settle": {
                            success: true,
                            transaction: `0x${"ab".repeat(32)}`,
                            network: "eip155:84532",
                            payer,
                        },
                        ...refusals,
                    }[url.pathname];
                    return body
                        ? Response.json(body)
                        : Response.json({}, { status: 500 });
                },
            );
            return calls;
        }

        // A payment for the route's own terms. The facilitator is stubbed,
        // so the transfer needs no real signature.
        async function payment(pack: string) {
            stubFacilitator();
            const terms = (await send(pack)).headers.get("payment-required");
            vi.unstubAllGlobals();
            if (!terms) throw new Error("Missing x402 payment terms");
            const challenge = decodePaymentRequiredHeader(terms);
            const accepted = challenge.accepts[0];
            const payload: PaymentPayload = {
                x402Version: 2,
                resource: challenge.resource,
                accepted,
                payload: {
                    authorization: {
                        from: randomHex(20),
                        to: accepted.payTo,
                        value: accepted.amount,
                        validAfter: "0",
                        validBefore: "9999999999",
                        nonce: randomHex(32),
                    },
                    signature: randomHex(65),
                },
            };
            const signature = encodePaymentSignatureHeader(payload);
            return { payload, signature, id: await paymentId(signature) };
        }

        // Same signed transfer, other unsigned metadata.
        const variant = ({ payload }: { payload: PaymentPayload }) =>
            encodePaymentSignatureHeader({
                ...payload,
                resource: {
                    url: payload.resource?.url ?? "",
                    description: "Same transfer, other description",
                },
            });

        test("independent purchases get separate accounts and read only their own key usage", async ({
            mocks,
        }) => {
            const purchases: { id: string; key: string }[] = [];
            const fixtureFetch = globalThis.fetch;
            for (const pack of ["p2", "p5"]) {
                const buyer = await payment(pack);
                stubFacilitator();
                const response = await send(pack, {
                    "payment-signature": buyer.signature,
                });
                vi.unstubAllGlobals();
                expect(response.status).toBe(200);
                purchases.push(
                    await response.json<{ id: string; key: string }>(),
                );
            }
            expect(purchases[0].id).not.toBe(purchases[1].id);
            const owners = await Promise.all(
                purchases.map(({ id }) =>
                    env.DB.prepare("SELECT user_id FROM apikey WHERE id = ?")
                        .bind(id)
                        .first<string>("user_id"),
                ),
            );
            expect(owners[0]).toMatch(/^x402_/);
            expect(owners[1]).toMatch(/^x402_/);
            expect(owners[0]).not.toBe(owners[1]);
            // The facilitator fixture swaps global fetch. Route usage through
            // this test's Tinybird fixture for both authenticated reads.
            globalThis.fetch = fixtureFetch;
            await mocks.enable("tinybird");
            for (const { key } of purchases) {
                const response = await SELF.fetch(
                    "http://localhost:3000/api/account/key/usage",
                    { headers: { Authorization: `Bearer ${key}` } },
                );
                expect(response.status).toBe(200);
            }
            const calls = mocks.tinybird.state.pipeCalls.filter((call) =>
                call.url.includes("activity_usage_transactions.json"),
            );
            expect(calls.map((call) => call.query.api_key_ids)).toEqual(
                purchases.map((purchase) => purchase.id),
            );
        });

        test("never returns a key for a recorded payment", async () => {
            const pending = await payment("p2");
            await preparePurchase(env, undefined, pending.id, "p2");
            const done = await payment("p5");
            const issued = await preparePurchase(env, undefined, done.id, "p5");
            await creditPurchase(env.DB, done.id, issued.userId, issued.id);
            expect(await paymentId(variant(done))).toBe(done.id);
            const before = await ledger();
            const calls = stubFacilitator();

            const responses = await Promise.all(
                [
                    [pending.signature, "p2"],
                    [done.signature, "p5"],
                    [variant(done), "p5"],
                    [done.signature, "p2"],
                ].map(([signature, pack]) =>
                    send(pack, { "payment-signature": signature }),
                ),
            );
            vi.unstubAllGlobals();

            for (const response of responses) {
                expect(response.status).toBe(409);
                const body = await response.text();
                expect(body).not.toContain("sk_");
                expect(body).toContain(
                    "billing@pollinations.ai with the transaction hash",
                );
            }
            expect(calls).not.toContain("/verify");
            expect(calls).not.toContain("/settle");
            expect(await ledger()).toEqual(before);
            expect(
                (await getPurchase(env.DB, pending.id))?.credited_at,
            ).toBeNull();
        });

        // Purchases recorded before transfer ids are stored under the hash of
        // the whole envelope.
        async function oldPurchase() {
            const buyer = await payment("p2");
            const oldId = await legacyPaymentId(buyer.signature);
            expect(oldId).not.toBe(buyer.id);
            const issued = await preparePurchase(env, undefined, oldId, "p2");
            await creditPurchase(env.DB, oldId, issued.userId, issued.id);
            return buyer;
        }

        test("an old purchase replayed as recorded gets 409 before verify", async () => {
            const buyer = await oldPurchase();
            const before = await ledger();
            const calls = stubFacilitator();

            const response = await send("p2", {
                "payment-signature": buyer.signature,
            });
            vi.unstubAllGlobals();

            expect(response.status).toBe(409);
            expect(await response.text()).not.toContain("sk_");
            expect(calls).not.toContain("/verify");
            expect(calls).not.toContain("/settle");
            expect(await ledger()).toEqual(before);
        });

        // Other unsigned fields give another old id, so only the facilitator
        // refusing the spent nonce stops this replay.
        test("an old purchase in another envelope gets no key when its nonce is refused", async () => {
            const reason = "invalid_exact_evm_nonce_already_used";
            for (const refusal of [
                { "/verify": { isValid: false, invalidReason: reason, payer } },
                {
                    "/settle": {
                        success: false,
                        errorReason: reason,
                        transaction: "",
                        network: "eip155:84532",
                        payer,
                    },
                },
            ]) {
                const buyer = await oldPurchase();
                const before = await ledger();
                const calls = stubFacilitator(undefined, refusal);

                const response = await send("p2", {
                    "payment-signature": variant(buyer),
                });
                vi.unstubAllGlobals();

                expect(response.status).toBe(402);
                expect(await response.text()).not.toContain("sk_");
                expect(calls).toContain("/verify");
                const after = await ledger();
                expect(after.paid).toBe(before.paid);
                expect(
                    (await getPurchase(env.DB, buyer.id))?.credited_at ?? null,
                ).toBeNull();
            }
        });

        test("one transfer in two envelopes verified at once is one purchase", async () => {
            const buyer = await payment("p2");
            const before = await ledger();
            let verified = 0;
            let release = () => {};
            const bothVerified = new Promise<void>((resolve) => {
                release = resolve;
            });
            const calls = stubFacilitator(async () => {
                if (++verified === 2) release();
                await bothVerified;
            });

            const responses = await Promise.all(
                [buyer.signature, variant(buyer)].map((signature) =>
                    send("p2", { "payment-signature": signature }),
                ),
            );
            vi.unstubAllGlobals();

            expect(verified).toBe(2);
            expect(
                responses
                    .map((response) => response.status)
                    .sort((a, b) => a - b),
            ).toEqual([200, 409]);
            expect(calls.filter((path) => path === "/settle")).toHaveLength(1);
            expect(await ledger()).toEqual({
                paid: before.paid + 2,
                keys: before.keys + 1,
                purchases: before.purchases + 1,
            });
        });

        test("credits a racing payment once", async () => {
            const buyer = await payment("p2");
            const before = await ledger();
            const calls = stubFacilitator();

            const responses = await Promise.all(
                Array.from({ length: 4 }, () =>
                    send("p2", { "payment-signature": buyer.signature }),
                ),
            );
            vi.unstubAllGlobals();

            expect(
                responses
                    .map((response) => response.status)
                    .sort((a, b) => a - b),
            ).toEqual([200, 409, 409, 409]);
            expect(calls.filter((path) => path === "/settle")).toHaveLength(1);
            expect(await ledger()).toEqual({
                paid: before.paid + 2,
                keys: before.keys + 1,
                purchases: before.purchases + 1,
            });
        });

        test("a failed credit answers 503 without a key", async () => {
            const buyer = await payment("p2");
            const before = await ledger();
            const calls = stubFacilitator();
            const batch = env.DB.batch.bind(env.DB);
            let failed = false;
            const failCredit = vi
                .spyOn(env.DB, "batch")
                .mockImplementation((statements) => {
                    if (!calls.includes("/settle") || failed)
                        return batch(statements);
                    failed = true;
                    return Promise.reject(new Error("Injected credit failure"));
                });
            try {
                const headers = { "payment-signature": buyer.signature };
                const first = await send("p2", headers);
                expect(failed).toBe(true);
                expect(first.status).toBe(503);
                const body = await first.text();
                expect(body).not.toContain("sk_");
                expect(body).toContain(
                    "billing@pollinations.ai with the transaction hash",
                );
                expect(
                    (await getPurchase(env.DB, buyer.id))?.credited_at,
                ).toBeNull();
                expect((await send("p2", headers)).status).toBe(409);
                expect(calls.filter((path) => path === "/settle")).toHaveLength(
                    1,
                );
                expect((await ledger()).paid).toBe(before.paid);
            } finally {
                failCredit.mockRestore();
                vi.unstubAllGlobals();
            }
        });
    });
});
