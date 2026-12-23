import { env } from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { atomicCreditUserBalance } from "@shared/billing/deduction.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import {
    byopClientAllowsMarkup,
    computeDevCredit,
    MARKUP_PCT,
    withByopMarkup,
} from "@shared/billing/markup.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    handleBalanceDeduction,
    resolveDevMarkup,
} from "@shared/billing/track-helpers.ts";
import {
    COMMUNITY_MODEL_REWARD_RATE,
    communityEndpointPrices,
    communityModelDefinition,
} from "@shared/community-endpoints.ts";
import {
    apikey as apikeyTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import {
    getRegistryModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it, vi } from "vitest";
import { checkBalance } from "@/utils/generation-access.ts";
import {
    getDefinedRequestEstimate,
    getEstimatedPrice,
} from "@/utils/model-stats.ts";

const db = drizzle(env.DB);

function fakeStatsEnv(
    price: number,
    model = "openai/gpt-5.4-nano",
): CloudflareBindings {
    return {
        DB: env.DB,
        KV: {
            get: async () => ({
                value: {
                    data: [{ model, avg_cost_usd: price }],
                },
                ttl: 3600,
            }),
            put: async () => undefined,
        } as unknown as KVNamespace,
    } as CloudflareBindings;
}

function fakeLog() {
    return {
        trace: () => undefined,
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    };
}

function testModel(model: ModelName = "openai/gpt-5.4-nano") {
    return {
        requested: model,
        resolved: model,
        definition: getRegistryModelDefinition(model),
    };
}

async function setupPayerAndDev() {
    const suffix = crypto.randomUUID();
    const payerId = `payer-${suffix}`;
    const devId = `dev-${suffix}`;
    const pkId = `pk_markup_${suffix}`;

    await db.insert(userTable).values([
        {
            id: payerId,
            email: `${payerId}@test.local`,
            name: payerId,
            tierBalance: 2,
            packBalance: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: devId,
            email: `${devId}@test.local`,
            name: devId,
            tierBalance: 0,
            packBalance: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    ]);

    await db.insert(apikeyTable).values({
        id: pkId,
        referenceId: devId,
        name: "markup-app",
        prefix: "pk",
        key: `hashed-${pkId}`,
        enabled: true,
        metadata: JSON.stringify({ earningsEnabled: true }),
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    return { payerId, devId, pkId };
}

async function createBalanceUser(
    prefix: string,
    balances = { tier: 0, pack: 0 },
) {
    const userId = `${prefix}-${crypto.randomUUID()}`;
    await db.insert(userTable).values({
        id: userId,
        email: `${userId}@test.local`,
        name: userId,
        tierBalance: balances.tier,
        packBalance: balances.pack,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    return userId;
}

describe("BYOP markup", () => {
    it.each([
        "amazon/nova-2-lite-v1",
        "amazon/nova-micro-v1",
        "jaredpalmer/kev-4b",
        "typesafe/jev-1.14",
        "assemblyai/universal-3.5-pro",
        "assemblyai/universal-2",
        "microsoft/trellis-2",
    ] as const)(
        "requires paid balance for %s and its fallback routes",
        async (model) => {
            const userId = await createBalanceUser("paid-model", {
                tier: 100,
                pack: 0,
            });
            const vars = {
                auth: { user: { id: userId } },
                balance: { getBalance: (id: string) => getUserBalance(db, id) },
                model: testModel(model),
                log: fakeLog(),
            } as unknown as Parameters<typeof checkBalance>[0];

            for (const route of [
                model,
                ...(vars.model.definition.fallbacks ?? []),
            ]) {
                vars.model = testModel(route as ModelName);
                await expect(
                    checkBalance(vars, fakeStatsEnv(0, route)),
                ).rejects.toMatchObject({
                    status: 402,
                    errorCode: "INSUFFICIENT_BALANCE",
                    paidOnly: true,
                });
                await db
                    .update(userTable)
                    .set({ packBalance: 1 })
                    .where(sql`${userTable.id} = ${userId}`);
                await expect(
                    checkBalance(vars, fakeStatsEnv(0, route)),
                ).resolves.toBeUndefined();
                await db
                    .update(userTable)
                    .set({ packBalance: 0 })
                    .where(sql`${userTable.id} = ${userId}`);
            }
        },
    );

    it("checks a media request against its own price, not the model's average", async () => {
        const model = "google/veo-3.1-fast";
        const other = "alibaba/wan-2.7";
        const userId = await createBalanceUser("request-price", {
            tier: 0,
            pack: 1,
        });
        const prices: Record<string, number | undefined> = { [model]: 0.32 };
        const vars = {
            auth: { user: { id: userId } },
            balance: {
                getBalance: (id: string) => getUserBalance(db, id),
            },
            attemptCost: ({ id }: { id: string }) => prices[id],
            model: testModel(model),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];
        const refusedAt = (price: string) => ({
            status: 402,
            message: expect.stringContaining(
                `This request needs ${price} available.`,
            ),
        });

        // A short clip is affordable although the average request is not.
        await expect(
            checkBalance(vars, fakeStatsEnv(5, model), vars.model, true),
        ).resolves.toBeUndefined();

        // A long clip is refused although the average request is affordable.
        prices[model] = 2.8;
        await expect(
            checkBalance(vars, fakeStatsEnv(0.3, model), vars.model, true),
        ).rejects.toMatchObject(refusedAt("$2.8000"));

        // Another model in the caller's list is checked on its own price,
        prices[other] = 1.5;
        await expect(
            checkBalance(
                vars,
                fakeStatsEnv(0.3, other),
                testModel(other),
                true,
            ),
        ).rejects.toMatchObject(refusedAt("$1.5000"));

        // and needs only a positive balance when that price cannot be calculated.
        prices[other] = undefined;
        await expect(
            checkBalance(
                vars,
                fakeStatsEnv(0.3, other),
                testModel(other),
                true,
            ),
        ).resolves.toBeUndefined();
    });

    it("computes the dev credit from the baseline price", () => {
        expect(computeDevCredit(0)).toBe(0);
        expect(computeDevCredit(-1)).toBe(0);
        expect(computeDevCredit(4)).toBeCloseTo(4 * MARKUP_PCT, 10);
        expect(withByopMarkup(1, false)).toBe(1);
        expect(withByopMarkup(1, true)).toBe(1 + MARKUP_PCT);
        expect(withByopMarkup(0, true)).toBe(0);
    });

    it("allows BYOP markup only for a live pk_ with earnings, not self-spend", () => {
        const client = {
            userId: "dev",
            prefix: "pk",
            enabled: true,
            expiresAt: null,
            metadata: { earningsEnabled: true },
        };
        expect(byopClientAllowsMarkup(client, "payer")).toBe(true);
        expect(byopClientAllowsMarkup(client, "dev")).toBe(false);
        expect(
            byopClientAllowsMarkup(
                { ...client, metadata: { earningsEnabled: false } },
                "payer",
            ),
        ).toBe(false);
        expect(
            byopClientAllowsMarkup({ ...client, prefix: "sk" }, "payer"),
        ).toBe(false);
        expect(
            byopClientAllowsMarkup({ ...client, enabled: false }, "payer"),
        ).toBe(false);
        expect(
            byopClientAllowsMarkup(
                { ...client, expiresAt: new Date(0) },
                "payer",
            ),
        ).toBe(false);
    });

    it("resolves markup only for enabled publishable app keys with earnings enabled", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();

        const resolved = await resolveDevMarkup(db, pkId, 4, payerId);
        expect(resolved).toEqual({
            devUserId: devId,
            devCredit: 4 * MARKUP_PCT,
            markupRate: MARKUP_PCT,
        });

        expect(await resolveDevMarkup(db, pkId, 4, devId)).toBeNull();

        await db
            .update(apikeyTable)
            .set({ metadata: JSON.stringify({ earningsEnabled: false }) })
            .where(sql`${apikeyTable.id} = ${pkId}`);
        expect(await resolveDevMarkup(db, pkId, 4, payerId)).toBeNull();
    });

    it("pays the creator in quest credit when the payer spends quest credit", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();

        const { markup } = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 1,
            userId: payerId,
            byopClientKeyId: pkId,
        });

        expect(markup?.devUserId).toBe(devId);
        expect(markup?.devCredit).toBeCloseTo(MARKUP_PCT, 10);

        expect((await getUserBalance(db, payerId)).tierBalance).toBeCloseTo(
            2 - 1 - MARKUP_PCT,
            10,
        );
        const creatorBalances = await getUserBalance(db, devId);
        expect(creatorBalances.tierBalance).toBeCloseTo(MARKUP_PCT, 10);
        expect(creatorBalances.packBalance).toBe(0);
    });

    it("credits creator pack balance when payer spends pack balance", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();
        await db
            .update(userTable)
            .set({ tierBalance: 0.5, packBalance: 2 })
            .where(sql`${userTable.id} = ${payerId}`);

        const { markup } = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 1,
            userId: payerId,
            byopClientKeyId: pkId,
        });

        expect(markup?.devUserId).toBe(devId);
        expect(markup?.devCredit).toBeCloseTo(MARKUP_PCT, 10);

        const payerBalances = await getUserBalance(db, payerId);
        expect(payerBalances.tierBalance).toBeCloseTo(0.5, 10);
        expect(payerBalances.packBalance).toBeCloseTo(2 - 1 - MARKUP_PCT, 10);

        const creatorBalances = await getUserBalance(db, devId);
        expect(creatorBalances.tierBalance).toBe(0);
        expect(creatorBalances.packBalance).toBeCloseTo(MARKUP_PCT, 10);
    });

    it("allows regular preflight when one bucket is above the model estimate", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    pollenBalance: 2,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 1,
                    packBalance: 2,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(
            vars,
            {
                ...fakeStatsEnv(1.25),
                DB: {
                    prepare: () => {
                        throw new Error("DB should not be used in preflight");
                    },
                } as unknown as D1Database,
            } as CloudflareBindings,
            undefined,
            // A generation route sets each attempt's cost aside first.
            true,
        );

        expect(vars.balance.balanceCheckResult?.balances).toEqual({
            "v1:meter:tier": 1,
            "v1:meter:pack": 2,
        });
    });

    it("rejects regular preflight when both buckets are below the model estimate", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    pollenBalance: 2,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0.5,
                    packBalance: 0.5,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(checkBalance(vars, fakeStatsEnv(1))).rejects.toMatchObject(
            {
                status: 402,
                errorCode: "INSUFFICIENT_BALANCE",
            },
        );
    });

    it("rejects a quest-only key when quest credit can't cover the estimate", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", questPollenOnly: true },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0.5,
                    packBalance: 100,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(checkBalance(vars, fakeStatsEnv(1))).rejects.toMatchObject(
            { status: 402, errorCode: "QUEST_POLLEN_ONLY" },
        );
    });

    it("rejects paid-only models for a quest-only key", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", questPollenOnly: true },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 100,
                    packBalance: 100,
                }),
            },
            model: testModel("openai/gpt-4o-mini"),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(
            checkBalance(vars, fakeStatsEnv(0.01, "openai/gpt-4o-mini")),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "QUEST_POLLEN_ONLY",
        });
    });

    it("uses positive balance as the fallback when model estimate is zero", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 2 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0,
                    packBalance: 0.01,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(vars, fakeStatsEnv(0));

        expect(vars.balance.balanceCheckResult?.balances).toEqual({
            "v1:meter:tier": 0,
            "v1:meter:pack": 0.01,
        });
    });

    it("requires a positive balance even when the model estimate is zero", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 0 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0,
                    packBalance: 0,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(checkBalance(vars, fakeStatsEnv(0))).rejects.toMatchObject(
            {
                status: 402,
            },
        );
    });

    it("rejects every model when the wallet is in debt with no positive balance", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 0 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: -1,
                    packBalance: 0,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(checkBalance(vars, fakeStatsEnv(0))).rejects.toMatchObject(
            {
                status: 402,
            },
        );
    });

    it("allows a positive bucket to cover a debt in the other bucket", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 2 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: -1,
                    packBalance: 2,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(vars, fakeStatsEnv(1));
    });

    it("requires paid-only preflight to have pack balance above the model estimate", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 2 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 10,
                    packBalance: 1,
                }),
            },
            model: testModel("openai/gpt-4o-mini"),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(
            checkBalance(vars, fakeStatsEnv(1, "openai/gpt-4o-mini")),
        ).rejects.toMatchObject({
            status: 402,
        });
    });

    it("rejects finite API key budgets below the model estimate", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 0.5 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 10,
                    packBalance: 10,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(checkBalance(vars, fakeStatsEnv(1))).rejects.toMatchObject(
            {
                status: 402,
                errorCode: "KEY_BUDGET_EXHAUSTED",
            },
        );
    });

    it("uses the baseline estimate when BYOP markup does not apply", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    byopClientKeyId: "pk-test",
                    byopMarkupApplies: false,
                    pollenBalance: 1.1,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 10,
                    packBalance: 10,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(vars, {
            ...fakeStatsEnv(1),
            DB: {
                prepare: () => {
                    throw new Error("DB should not be used in preflight");
                },
            } as unknown as D1Database,
        } as CloudflareBindings);
    });

    it("rejects a BYOP API key budget that covers baseline but not markup", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    byopClientKeyId: "pk-test",
                    byopMarkupApplies: true,
                    pollenBalance: 1.1,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 10,
                    packBalance: 10,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(
            checkBalance(vars, {
                ...fakeStatsEnv(1),
                DB: {
                    prepare: () => {
                        throw new Error("DB should not be used in preflight");
                    },
                } as unknown as D1Database,
            } as CloudflareBindings),
        ).rejects.toMatchObject({
            status: 402,
            message: expect.stringContaining("1.2500"),
        });
    });

    it("admits a BYOP API key budget that covers baseline plus markup", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    byopClientKeyId: "pk-test",
                    byopMarkupApplies: true,
                    pollenBalance: 1.25,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 10,
                    packBalance: 10,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(vars, {
            ...fakeStatsEnv(1),
            DB: {
                prepare: () => {
                    throw new Error("DB should not be used in preflight");
                },
            } as unknown as D1Database,
        } as CloudflareBindings);
    });

    it("rejects a BYOP user balance that covers baseline but not markup", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    byopClientKeyId: "pk-test",
                    byopMarkupApplies: true,
                    pollenBalance: 10,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 1.1,
                    packBalance: 0,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(
            checkBalance(vars, {
                ...fakeStatsEnv(1),
                DB: {
                    prepare: () => {
                        throw new Error("DB should not be used in preflight");
                    },
                } as unknown as D1Database,
            } as CloudflareBindings),
        ).rejects.toMatchObject({
            status: 402,
            message: expect.stringContaining("1.2500"),
        });
    });

    it("admits a BYOP user balance that covers baseline plus markup", async () => {
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: {
                    id: "sk-test",
                    byopClientKeyId: "pk-test",
                    byopMarkupApplies: true,
                    pollenBalance: 10,
                },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 1.25,
                    packBalance: 0,
                }),
            },
            model: testModel(),
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(
            vars,
            {
                ...fakeStatsEnv(1),
                DB: {
                    prepare: () => {
                        throw new Error("DB should not be used in preflight");
                    },
                } as unknown as D1Database,
            } as CloudflareBindings,
            undefined,
            // A generation route sets each attempt's cost aside first.
            true,
        );
    });

    it("discards a Tinybird average that is wildly above the defined per-request price", async () => {
        const definition = communityModelDefinition({
            modelId: "vendouple/zimage",
            title: "Z-Image",
            description: null,
            paidOnly: false,
            modality: "image",
            imagePricing: "request",
            ...communityEndpointPrices({ completionImagePrice: 0.01 }),
        });
        expect(getDefinedRequestEstimate(definition)).toBe(0.01);
        expect(
            getEstimatedPrice(
                {
                    data: [
                        { model: "vendouple/zimage", avg_cost_usd: 33.3433 },
                    ],
                },
                "vendouple/zimage",
                definition,
            ),
        ).toBe(0.01);
        // Plausible Tinybird (within 10× of the defined rate) is trusted.
        expect(
            getEstimatedPrice(
                {
                    data: [{ model: "vendouple/zimage", avg_cost_usd: 0.012 }],
                },
                "vendouple/zimage",
                definition,
            ),
        ).toBe(0.012);

        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 5 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 5,
                    packBalance: 0,
                }),
            },
            model: {
                requested: "vendouple/zimage",
                resolved: "vendouple/zimage",
                definition,
            },
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await checkBalance(
            vars,
            fakeStatsEnv(33.3433, "vendouple/zimage"),
            undefined,
            true,
        );
    });

    it("402s community flat-rate preflight against the defined price, not Tinybird", async () => {
        const definition = communityModelDefinition({
            modelId: "vendouple/zimage",
            title: "Z-Image",
            description: null,
            paidOnly: false,
            modality: "image",
            imagePricing: "request",
            ...communityEndpointPrices({ completionImagePrice: 0.01 }),
        });
        const vars = {
            auth: {
                user: { id: "preflight-payer" },
                apiKey: { id: "sk-test", pollenBalance: 0.005 },
            },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0.005,
                    packBalance: 0,
                }),
            },
            model: {
                requested: "vendouple/zimage",
                resolved: "vendouple/zimage",
                definition,
            },
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];

        await expect(
            checkBalance(vars, fakeStatsEnv(33.3433, "vendouple/zimage")),
        ).rejects.toMatchObject({
            status: 402,
            message: expect.stringContaining(
                "This request needs $0.0100 available.",
            ),
        });
    });

    it("keeps Tinybird estimates for token-priced models", async () => {
        const definition = getRegistryModelDefinition("openai/gpt-5.4-nano");
        expect(getDefinedRequestEstimate(definition)).toBeNull();
        expect(
            getEstimatedPrice(
                {
                    data: [
                        {
                            model: "openai/gpt-5.4-nano",
                            avg_cost_usd: 1.25,
                        },
                    ],
                },
                "openai/gpt-5.4-nano",
                definition,
            ),
        ).toBe(1.25);
    });

    it("checks the balance for a token-priced model beyond Tinybird's first 50 rows", async () => {
        await env.KV.delete("model-stats-v3");
        const model = testModel();
        const rows = Array.from({ length: 51 }, (_, i) => ({
            model: i === 50 ? model.resolved : `other-${i}`,
            avg_cost_usd: 0.02,
        }));
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input) => {
                const url = new URL(String(input));
                const limit = Number(url.searchParams.get("limit") ?? 50);
                return Response.json({ data: rows.slice(0, limit) });
            });
        const vars = {
            auth: { user: { id: "preflight-payer" } },
            balance: {
                getBalance: async () => ({
                    tierBalance: 0,
                    packBalance: 0.001,
                }),
            },
            model,
            log: fakeLog(),
        } as unknown as Parameters<typeof checkBalance>[0];
        try {
            await expect(checkBalance(vars, env)).rejects.toMatchObject({
                status: 402,
            });
        } finally {
            upstream.mockRestore();
        }
    });

    it("estimates megapixel-priced models from the median, else one megapixel", async () => {
        // The listed rate is per megapixel (or a millionth of one), not per
        // request: it must not discard the median, and without a median the
        // estimate is one whole megapixel, never $0 or a millionth of it.
        // No median: too few priced requests (0), or Tinybird is unreachable
        // (nothing cached and the fetch fails).
        const tinybirdDown = {
            ...fakeStatsEnv(0),
            TINYBIRD_GEN_STATS_READ_TOKEN: env.TINYBIRD_GEN_STATS_READ_TOKEN,
            KV: { get: async () => null, put: async () => undefined },
        } as unknown as CloudflareBindings;
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("Tinybird unreachable"));
        for (const [model, median] of [
            ["black-forest-labs/flux-3-image-klein", 0.009],
            ["qwen/qwen-image-2.1", 0.02],
            ["black-forest-labs/flux.2-max", 0.4],
        ] as const) {
            expect(
                getEstimatedPrice(
                    { data: [{ model, avg_cost_usd: median }] },
                    model,
                    getRegistryModelDefinition(model),
                ),
            ).toBe(median);

            const vars = {
                auth: {
                    user: { id: "preflight-payer" },
                    apiKey: { id: "sk-test", pollenBalance: 0.001 },
                },
                balance: {
                    getBalance: async () => ({
                        tierBalance: 0,
                        packBalance: 0.001,
                    }),
                },
                model: testModel(model),
                log: fakeLog(),
            } as unknown as Parameters<typeof checkBalance>[0];
            for (const statsEnv of [
                fakeStatsEnv(median, model),
                fakeStatsEnv(0, model),
                tinybirdDown,
            ]) {
                await expect(
                    checkBalance(vars, statsEnv),
                ).rejects.toMatchObject({ status: 402 });
            }
        }
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        fetchSpy.mockRestore();
    });

    it("retains legacy price estimates after a canonical rename", () => {
        const model = "openai/gpt-5.4-nano";
        const definition = getRegistryModelDefinition(model);
        const legacy = { model: "openai", avg_cost_usd: 1.25 };
        expect(getEstimatedPrice({ data: [legacy] }, model, definition)).toBe(
            1.25,
        );
        expect(
            getEstimatedPrice(
                { data: [legacy, { model, avg_cost_usd: 0.75 }] },
                model,
                definition,
            ),
        ).toBe(0.75);
        expect(
            getEstimatedPrice(
                { data: [{ model: "owner/community-model", avg_cost_usd: 9 }] },
                model,
                definition,
            ),
        ).toBe(0);
    });

    it("does not credit or deduct for unbilled requests", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();

        const { markup } = await handleBalanceDeduction({
            db,
            isBilledUsage: false,
            totalPrice: 1,
            userId: payerId,
            byopClientKeyId: pkId,
        });

        expect(markup).toBeNull();
        expect((await getUserBalance(db, payerId)).tierBalance).toBe(2);
        expect((await getUserBalance(db, devId)).tierBalance).toBe(0);
    });

    it("reverts dev credit when payer deduction fails", async () => {
        const { devId, pkId } = await setupPayerAndDev();

        await expect(
            handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 1,
                userId: "missing-payer-row",
                byopClientKeyId: pkId,
            }),
        ).rejects.toThrow(/affected 0 rows/);

        expect((await getUserBalance(db, devId)).tierBalance).toBe(0);
    });

    it("returns ok=false when crediting a missing user", async () => {
        const { ok, newBalance } = await atomicCreditUserBalance(
            db,
            "missing-credit-user",
            "tier",
            1,
        );

        expect(ok).toBe(false);
        expect(newBalance).toBeNull();
    });

    it("returns a rounded billedPrice that matches what the ledger was charged", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();

        const totalPrice = 1.23456789;
        const { markup, billedPrice } = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice,
            userId: payerId,
            byopClientKeyId: pkId,
        });

        expect(markup).not.toBeNull();
        // billedPrice is totalPrice + devCredit, snapped to ledger precision.
        expect(billedPrice).toBe(
            roundPollenLedgerAmount(totalPrice + (markup?.devCredit ?? 0)),
        );

        // Dev credit lands on the ledger at the same precision.
        const creditBalance = (await getUserBalance(db, devId)).tierBalance;
        expect(creditBalance).toBe(
            roundPollenLedgerAmount(markup?.devCredit ?? 0),
        );
    });

    it("credits a community model owner without increasing the payer bill", async () => {
        const { payerId } = await setupPayerAndDev();
        const ownerId = await createBalanceUser("community-owner");

        const { communityModelReward, billedPrice } =
            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 1,
                userId: payerId,
                communityModelReward: {
                    userId: ownerId,
                    rewardRate: COMMUNITY_MODEL_REWARD_RATE,
                },
            });

        expect(billedPrice).toBe(1);
        expect(communityModelReward).toEqual({
            userId: ownerId,
            rewardRate: COMMUNITY_MODEL_REWARD_RATE,
            credit: COMMUNITY_MODEL_REWARD_RATE,
        });
        expect((await getUserBalance(db, payerId)).tierBalance).toBeCloseTo(
            1,
            10,
        );
        expect((await getUserBalance(db, ownerId)).tierBalance).toBeCloseTo(
            COMMUNITY_MODEL_REWARD_RATE,
            10,
        );
    });

    it("can credit BYOP and community model rewards on the same generation", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();
        const ownerId = await createBalanceUser("community-owner");

        const { markup, communityModelReward, billedPrice } =
            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 1,
                userId: payerId,
                byopClientKeyId: pkId,
                communityModelReward: {
                    userId: ownerId,
                    rewardRate: COMMUNITY_MODEL_REWARD_RATE,
                },
            });

        expect(markup?.devCredit).toBeCloseTo(MARKUP_PCT, 10);
        expect(communityModelReward?.credit).toBeCloseTo(
            COMMUNITY_MODEL_REWARD_RATE,
            10,
        );
        expect(billedPrice).toBe(1 + MARKUP_PCT);
        expect((await getUserBalance(db, payerId)).tierBalance).toBeCloseTo(
            2 - 1 - MARKUP_PCT,
            10,
        );
        expect((await getUserBalance(db, devId)).tierBalance).toBeCloseTo(
            MARKUP_PCT,
            10,
        );
        expect((await getUserBalance(db, ownerId)).tierBalance).toBeCloseTo(
            COMMUNITY_MODEL_REWARD_RATE,
            10,
        );
    });

    it("suppresses generation credits when the payer goes negative", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();
        const ownerId = await createBalanceUser("community-owner");

        const { markup, communityModelReward, billedPrice } =
            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 2,
                userId: payerId,
                byopClientKeyId: pkId,
                communityModelReward: {
                    userId: ownerId,
                    rewardRate: COMMUNITY_MODEL_REWARD_RATE,
                },
            });

        expect(billedPrice).toBe(
            roundPollenLedgerAmount(2 + computeDevCredit(2)),
        );
        expect(markup).toBeNull();
        expect(communityModelReward).toBeNull();
        expect((await getUserBalance(db, payerId)).tierBalance).toBeLessThan(0);
        expect((await getUserBalance(db, devId)).tierBalance).toBe(0);
        expect((await getUserBalance(db, ownerId)).tierBalance).toBe(0);
    });

    it("still credits a community owner when the payer reaches zero", async () => {
        const payerId = await createBalanceUser("payer", {
            tier: 1,
            pack: 0,
        });
        const ownerId = await createBalanceUser("community-owner");

        const { communityModelReward } = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 1,
            userId: payerId,
            communityModelReward: {
                userId: ownerId,
                rewardRate: COMMUNITY_MODEL_REWARD_RATE,
            },
        });

        expect(communityModelReward).not.toBeNull();
        expect((await getUserBalance(db, payerId)).tierBalance).toBe(0);
        expect((await getUserBalance(db, ownerId)).tierBalance).toBeCloseTo(
            COMMUNITY_MODEL_REWARD_RATE,
            10,
        );
    });

    it("does not charge or reward a community model owner for their own request", async () => {
        const ownerId = await createBalanceUser("community-owner", {
            tier: 2,
            pack: 0,
        });

        const { communityModelReward, billedPrice } =
            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 1,
                userId: ownerId,
                communityModelReward: {
                    userId: ownerId,
                    rewardRate: COMMUNITY_MODEL_REWARD_RATE,
                },
            });

        expect(billedPrice).toBe(0);
        expect(communityModelReward).toBeNull();
        expect((await getUserBalance(db, ownerId)).tierBalance).toBe(2);
    });

    it("bills the legacy text key like any account, and admits only it through a shortfall", async () => {
        const { payerId, devId, pkId } = await setupPayerAndDev();
        await db
            .insert(userTable)
            .values({
                id: INTERNAL_AUTOMATION_USER_ID,
                email: "internal@test.local",
                name: "internal",
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoNothing();
        const accounts = [INTERNAL_AUTOMATION_USER_ID, payerId];
        const signedIn = { tierBalance: 50, packBalance: 15 };
        await db
            .update(userTable)
            .set(signedIn)
            .where(sql`${userTable.id} in (${accounts[0]}, ${accounts[1]})`);
        const LEGACY_TEXT_KEY = "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps";
        const admit = async (
            id: string,
            price: number,
            apiKeyId = LEGACY_TEXT_KEY,
        ) => {
            const getBalance = vi.fn((userId: string) =>
                getUserBalance(db, userId),
            );
            const vars = {
                auth: {
                    user: { id, ...signedIn, questPollenRestricted: false },
                    apiKey: { id: apiKeyId },
                },
                balance: { getBalance },
                attemptCost: () => price,
                model: testModel("nvidia/nemotron-3.5-lightning:classic"),
                log: fakeLog(),
            } as unknown as Parameters<typeof checkBalance>[0];
            await checkBalance(
                vars,
                fakeStatsEnv(price, vars.model.resolved),
                vars.model,
                true,
            );
            expect(getBalance).not.toHaveBeenCalled();
            return vars.balance.balanceCheckResult;
        };

        // Admission and settlement match an ordinary account's.
        const [internal, ordinary] = await Promise.all(
            accounts.map((id) => admit(id, 1)),
        );
        expect(internal).toEqual(ordinary);
        const settle = async (userId: string) => {
            const { payerBucket, billedPrice, markup } =
                await handleBalanceDeduction({
                    db,
                    isBilledUsage: true,
                    totalPrice: 1,
                    userId,
                    byopClientKeyId: pkId,
                });
            return {
                payerBucket,
                billedPrice,
                devCredit: markup?.devCredit,
                balance: await getUserBalance(db, userId),
            };
        };
        expect(await settle(accounts[0])).toEqual(await settle(accounts[1]));
        expect((await getUserBalance(db, devId)).tierBalance).toBeCloseTo(
            2 * MARKUP_PCT,
            10,
        );

        // Only a shortfall differs: the legacy key is admitted anyway, and
        // another key on the same account is refused like any account.
        await expect(admit(accounts[0], 1000)).resolves.toBeDefined();
        await expect(
            admit(accounts[0], 1000, "another-internal-key"),
        ).rejects.toMatchObject({ status: 402 });
        await expect(admit(accounts[1], 1000)).rejects.toMatchObject({
            status: 402,
        });
    });
});
