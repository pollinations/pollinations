import { env } from "cloudflare:test";
import {
    createBalanceCheckResult,
    getAvailableBalance,
    getUserBalance,
} from "@shared/billing/balance.ts";
import { canCoverEstimatedCharge } from "@shared/billing/bucket-selection.ts";
import {
    atomicDeductUserBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import {
    getFundedUserBalance,
    INTERNAL_AUTOMATION_USER_ID,
} from "@shared/billing/internal-automation.ts";
import {
    getPaidWalletAvailability,
    releasePaidWallet,
    reservePaidWallet,
} from "@shared/billing/paid-holds.ts";
import { handleBalanceDeduction } from "@shared/billing/track-helpers.ts";
import {
    apikey as apiKeyTable,
    rewards as rewardsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { reserveApiKeyBudget } from "../src/utils/generation-access.ts";
import { requireFunds } from "../src/utils/refusals.ts";

const db = drizzle(env.DB);

async function createUser({
    tierBalance,
    packBalance,
}: {
    tierBalance: number;
    packBalance: number;
}) {
    const userId = `billing-${crypto.randomUUID()}`;
    await db.insert(userTable).values({
        id: userId,
        email: `${userId}@test.local`,
        name: "Billing Test User",
        tierBalance,
        packBalance,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    return userId;
}

async function getApiKeyBalance(apiKeyId: string) {
    const [row] = await db
        .select({ pollenBalance: apiKeyTable.pollenBalance })
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, apiKeyId));
    return row.pollenBalance;
}

describe("billing deduction", () => {
    it("atomically admits shared Paid holds, protects them from Quest spending, and settles actual usage once", async () => {
        const payer = await createUser({ tierBalance: 0.1, packBalance: 1 });
        const requests = Array.from({ length: 100 }, () => crypto.randomUUID());
        const admissions = await Promise.all(
            requests.map((id) => reservePaidWallet(db, payer, id, 0.5)),
        );
        expect(admissions.filter(Boolean)).toHaveLength(2);
        const [first, second] = requests.filter((_, i) => admissions[i]);
        expect(await getPaidWalletAvailability(db, payer)).toEqual({
            balance: 1,
            held: 1,
            available: 0,
        });
        const mixed = await handleBalanceDeduction({
            db,
            userId: payer,
            isBilledUsage: true,
            totalPrice: 0.2,
            questAdmitted: true,
        });
        expect(mixed.payerBucket).toBe("tier");
        expect(await reservePaidWallet(db, payer, first, 0.6)).toBeUndefined();
        await releasePaidWallet(db, payer, second);
        await releasePaidWallet(db, payer, second);
        expect(await reservePaidWallet(db, payer, first, 0.75)).toBe(0.75);
        // Even the unheld 0.25 is paid money the Quest execution never reserved.
        const other = await handleBalanceDeduction({
            db,
            userId: payer,
            isBilledUsage: true,
            totalPrice: 0.15,
            questAdmitted: true,
        });
        expect(other.payerBucket).toBe("tier");
        const receipt = {
            db,
            userId: payer,
            paidHoldId: first,
            isBilledUsage: true,
            totalPrice: 1.2,
        };
        const charged = await Promise.all([
            handleBalanceDeduction(receipt),
            handleBalanceDeduction(receipt),
        ]);
        expect(charged.map((row) => row.billedPrice).sort()).toEqual([0, 1.2]);
        expect(await getPaidWalletAvailability(db, payer)).toEqual({
            balance: -0.2,
            held: 0,
            available: 0,
        });
        expect((await getUserBalance(db, payer)).tierBalance).toBe(-0.25);
        await releasePaidWallet(db, payer, first);
        expect(await reservePaidWallet(db, payer, second, 0.5)).toBeUndefined();
    });

    it("freezes previously earned Quest Pollen at preflight and settlement, preserving paid usage and manual clears", async () => {
        const userId = await createUser({ tierBalance: 35.5, packBalance: 2 });
        // The flag is applied after the wallet was funded, as in the backfill.
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const held = await getUserBalance(db, userId);
        const context = { env, var: {} };
        await expect(
            requireFunds(context, 3, () => getUserBalance(db, userId)),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "QUEST_POLLEN_RESTRICTED",
        });
        await expect(
            requireFunds(context, 1, () => getUserBalance(db, userId)),
        ).resolves.toMatchObject({ packBalance: 2 });
        expect(getAvailableBalance(held)).toBe(2);
        expect(canCoverEstimatedCharge(held, 3)).toBe(false);
        expect(createBalanceCheckResult(held)).toMatchObject({
            selectedMeterSlug: "v1:meter:pack",
            balances: { "v1:meter:tier": 0 },
        });
        expect(await atomicDeductUserBalance(db, userId, 2)).toMatchObject({
            ok: true,
            bucket: "pack",
        });
        expect(await atomicDeductUserBalance(db, userId, 1)).toMatchObject({
            ok: true,
            bucket: "pack",
        });
        expect(
            await atomicDeductUserBalance(db, userId, 1, true),
        ).toMatchObject({ ok: true, bucket: "pack" });
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 35.5,
            packBalance: -2,
        });
        await db
            .update(userTable)
            .set({ questPollenRestricted: false })
            .where(eq(userTable.id, userId));
        expect(await atomicDeductUserBalance(db, userId, 1)).toMatchObject({
            ok: true,
            bucket: "tier",
        });
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 34.5,
            packBalance: -2,
        });
    });

    it("explains why a funded Quest balance cannot pay for a paid-only model", async () => {
        const userId = await createUser({
            tierBalance: 100,
            packBalance: 0,
        });
        await expect(
            requireFunds(
                { env, var: {} },
                0.0001,
                () => getUserBalance(db, userId),
                { paidOnly: true },
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            paidOnly: true,
            message: expect.stringContaining(
                "This model needs a paid balance above the estimate ($0.0001) to start, and you have $0.0000.",
            ),
        });
    });

    it("explains an unknown price when a paid-only request has only Quest Pollen", async () => {
        const userId = await createUser({ tierBalance: 1, packBalance: 0 });
        await expect(
            requireFunds(
                { env, var: {} },
                0,
                () => getUserBalance(db, userId),
                { paidOnly: true },
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            paidOnly: true,
            message: expect.stringContaining(
                "This model needs a positive paid balance to start, and you have $0.0000. Final cost depends on usage.",
            ),
        });
    });

    it("names a bound instead of a cost that would print as zero", async () => {
        const userId = await createUser({ tierBalance: 0, packBalance: 0 });
        await expect(
            requireFunds({ env, var: {} }, Number.MIN_VALUE, () =>
                getUserBalance(db, userId),
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            message: expect.stringContaining(
                "Balance too low. One balance must cover less than $0.0001 to start.",
            ),
        });
    });

    it("explains which balance a free request needs", async () => {
        const budgetedKey = { id: "test-key", pollenBalance: -0.01 };
        const c = { env, var: { auth: { apiKey: budgetedKey } } } as Parameters<
            typeof requireFunds
        >[0];
        const funded = async () => ({ tierBalance: 1, packBalance: 0 });
        await expect(
            requireFunds(c, 0, funded, { free: true }),
        ).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
            message: expect.stringContaining(
                "Free requests need a key budget of zero or more.",
            ),
        });
        budgetedKey.pollenBalance = 0;
        await expect(
            requireFunds(c, 0, funded, { free: true }),
        ).resolves.toEqual(await funded());
        await expect(
            requireFunds(
                c,
                0,
                async () => ({ tierBalance: 0, packBalance: 0 }),
                { free: true },
            ),
        ).rejects.toMatchObject({
            errorCode: "INSUFFICIENT_BALANCE",
            message: expect.stringContaining(
                "Free requests need a positive Quest or paid balance.",
            ),
        });
    });

    it("shows the difference at the paid-balance threshold without disclosing it in chat", async () => {
        const cost = 0.01578;
        const balance = { tierBalance: 0, packBalance: 0.01577999 };
        const check = () =>
            requireFunds({ env, var: {} }, cost, async () => balance, {
                paidOnly: true,
            });
        await expect(check()).rejects.toMatchObject({
            message: expect.stringContaining(
                "This model needs a paid balance above the estimate ($0.01578) to start, and you have $0.01577999.",
            ),
            chatMessage: expect.stringContaining(
                "This model needs a paid balance above the estimate (about $0.0158) to start.",
            ),
        });
        await expect(
            requireFunds({ env, var: {} }, cost, async () => balance, {
                paidOnly: true,
                realtimeMedian: true,
            }),
        ).rejects.toMatchObject({
            chatMessage: expect.stringContaining(
                "This model needs a paid balance above the estimate (about $0.0158, based on the 7-day model median) to start. Nothing was charged.",
            ),
        });
        const delegated = {
            env,
            var: {
                auth: {
                    apiKey: {
                        id: "delegate",
                        permissions: { account: ["machines"] },
                    },
                },
            },
        } as Parameters<typeof requireFunds>[0];
        await expect(
            requireFunds(delegated, cost, async () => balance, {
                paidOnly: true,
            }),
        ).rejects.toMatchObject({
            message: expect.stringContaining(
                "This model needs a paid balance above the estimate (about $0.0158) to start. Top up",
            ),
        });
        balance.packBalance = cost;
        await expect(check()).rejects.toMatchObject({
            errorCode: "INSUFFICIENT_BALANCE",
        });
        balance.packBalance += 0.00000001;
        await expect(check()).resolves.toEqual(balance);
    });

    it("settles every admitted parallel request even after restricted paid funds run out", async () => {
        const userId = await createUser({ tierBalance: 35.5, packBalance: 2 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const context = { env, var: {} };
        // All three requests pass before any provider response settles.
        await Promise.all(
            Array.from({ length: 3 }, () =>
                requireFunds(context, 1, () => getUserBalance(db, userId)),
            ),
        );
        const settled = await Promise.all(
            Array.from({ length: 3 }, () =>
                handleBalanceDeduction({
                    db,
                    isBilledUsage: true,
                    totalPrice: 1,
                    userId,
                }),
            ),
        );
        expect(
            settled.map(({ payerBucket, billedPrice }) => ({
                payerBucket,
                billedPrice,
            })),
        ).toEqual(
            Array.from({ length: 3 }, () => ({
                payerBucket: "pack",
                billedPrice: 1,
            })),
        );
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 35.5,
            packBalance: -1,
        });
        await expect(
            requireFunds(context, 1, () => getUserBalance(db, userId)),
        ).rejects.toMatchObject({ status: 402 });
    });

    it.each([false, true])(
        "settles a request admitted before restriction, preserving quest-only=%s",
        async (questPollenOnly) => {
            const userId = await createUser({
                tierBalance: 10,
                packBalance: 0,
            });
            await requireFunds({ env, var: {} }, 2, () =>
                getUserBalance(db, userId),
            );
            await db
                .update(userTable)
                .set({ questPollenRestricted: true })
                .where(eq(userTable.id, userId));
            const settled = await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 2,
                userId,
                questPollenOnly,
            });
            expect(settled).toMatchObject({
                billedPrice: 2,
                payerBucket: questPollenOnly ? "tier" : "pack",
            });
            expect(await getUserBalance(db, userId)).toMatchObject({
                tierBalance: questPollenOnly ? 8 : 10,
                packBalance: questPollenOnly ? 0 : -2,
            });
        },
    );

    it("refills each internal balance at 10 or less without duplicate concurrent grants", async () => {
        await db.insert(userTable).values({
            id: INTERNAL_AUTOMATION_USER_ID,
            email: "internal-automation@test.local",
            name: "Internal Automation",
            tierBalance: 0,
            packBalance: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const balances = await Promise.all(
            Array.from({ length: 5 }, () =>
                getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
            ),
        );
        expect(
            balances.every(
                (balance) =>
                    balance.tierBalance === 100 && balance.packBalance === 20,
            ),
        ).toBe(true);

        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 89);
        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 9, true);
        expect(
            await getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
        ).toEqual({ tierBalance: 11, packBalance: 11 });

        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 1);
        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 1, true);
        expect(
            await getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
        ).toEqual({ tierBalance: 100, packBalance: 20 });

        const grants = await db
            .select({
                amount: rewardsTable.pollenAmount,
                bucket: rewardsTable.balanceBucket,
            })
            .from(rewardsTable)
            .where(eq(rewardsTable.userId, INTERNAL_AUTOMATION_USER_ID));
        expect(
            grants.map((grant) => `${grant.bucket}:${grant.amount}`).sort(),
        ).toEqual(["tier:100", "tier:90", "pack:20", "pack:10"].sort());

        const otherUserId = await createUser({
            tierBalance: 0,
            packBalance: 0,
        });
        expect(await getFundedUserBalance(db, env.DB, otherUserId)).toEqual({
            tierBalance: 0,
            packBalance: 0,
        });
    });

    it("deducts regular generation charges from tier, then positive pack, with empty-pack overage on tier", async () => {
        const userId = await createUser({ tierBalance: 5, packBalance: 10 });

        await atomicDeductUserBalance(db, userId, 3);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 10,
        });

        await atomicDeductUserBalance(db, userId, 4);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 6,
        });

        await atomicDeductUserBalance(db, userId, 10);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: -4,
        });
    });

    it("uses tier debt when neither bucket covers a regular charge", async () => {
        const userId = await createUser({ tierBalance: 0, packBalance: 0 });

        await atomicDeductUserBalance(db, userId, 3);

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: -3,
            packBalance: 0,
        });
    });

    it("deducts paid-only generation charges only from paid pack balance", async () => {
        const userId = await createUser({
            tierBalance: 10,
            packBalance: 5,
        });

        await atomicDeductUserBalance(db, userId, 2, true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 10,
            packBalance: 3,
        });

        await atomicDeductUserBalance(db, userId, 4, true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 10,
            packBalance: -1,
        });
    });

    it("deducts Quest Pollen only key charges from Quest Pollen, never paid balance", async () => {
        const userId = await createUser({ tierBalance: 1, packBalance: 10 });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            questPollenOnly: true,
        });

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: -2,
            packBalance: 10,
        });
    });

    it("keeps regular and paid-only deductions independent in sequence", async () => {
        const userId = await createUser({ tierBalance: 5, packBalance: 10 });

        await atomicDeductUserBalance(db, userId, 3);
        await atomicDeductUserBalance(db, userId, 4, true);
        await atomicDeductUserBalance(db, userId, 6);

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 0,
        });
    });

    it("records concurrent Quest debits on their UTC settlement day, including overshoot", async () => {
        const userId = await createUser({ tierBalance: 30, packBalance: 10 });
        await db
            .update(userTable)
            .set({ questSpendUtcDay: "2000-01-01", questSpendToday: 99 })
            .where(eq(userTable.id, userId));
        expect((await getUserBalance(db, userId)).questSpentToday ?? 0).toBe(0);
        await Promise.all([
            atomicDeductUserBalance(db, userId, 7, false, true, true),
            atomicDeductUserBalance(db, userId, 5, false, true, true),
            atomicDeductUserBalance(db, userId, 3, true, false, true),
            atomicDeductUserBalance(db, userId, 0, false, false, true),
        ]);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 18,
            packBalance: 7,
            questSpentToday: 12,
        });
    });

    it("handles concurrent regular deductions without lost updates", async () => {
        const userId = await createUser({ tierBalance: 20, packBalance: 40 });

        const results = await Promise.all(
            Array.from({ length: 10 }, () =>
                atomicDeductUserBalance(db, userId, 5),
            ),
        );

        expect(results.every((result) => result.ok)).toBe(true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 0,
            packBalance: 10,
        });
    });

    it("deducts an Azure paid-only model only from pack balance", async () => {
        const modelResolved = "meta/llama-4-maverick";
        const model = getRegistryModelDefinition(modelResolved);
        expect(model.provider).toBe("azure");
        expect(model.paidOnly).toBe(true);

        const userId = await createUser({
            tierBalance: 0.01,
            packBalance: 0.01,
        });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 0.01,
            userId,
            modelPaidOnly: model.paidOnly,
        });
        let balance = await getUserBalance(db, userId);
        expect(balance.tierBalance).toBeCloseTo(0.01, 10);
        expect(balance.packBalance).toBeCloseTo(0, 10);

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 0.01,
            userId,
            modelPaidOnly: model.paidOnly,
        });
        balance = await getUserBalance(db, userId);
        expect(balance.tierBalance).toBeCloseTo(0.01, 10);
        expect(balance.packBalance).toBeCloseTo(-0.01, 10);
    });

    it("admits only as many concurrent API key reservations as the budget covers", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });

        const results = await Promise.all(
            Array.from({ length: 5 }, () =>
                atomicReserveApiKeyBalance(db, apiKeyId, 3),
            ),
        );

        expect(results.filter((result) => result.ok)).toHaveLength(3);
        const vars = {
            auth: { apiKey: { id: apiKeyId } },
            balance: { apiKeyBudgetEstimate: 3 },
        } as Parameters<typeof reserveApiKeyBudget>[0];
        await expect(reserveApiKeyBudget(vars, env)).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
            message: expect.stringContaining(
                "wait for them to finish and try again",
            ),
            chatMessage: expect.stringContaining(
                "wait for them to finish and try again",
            ),
        });
        expect(await getApiKeyBalance(apiKeyId)).toBe(1);
    });

    it("allows a reservation equal to the remaining API key budget", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 3,
        });

        expect((await atomicReserveApiKeyBalance(db, apiKeyId, 3)).ok).toBe(
            true,
        );
        expect(await getApiKeyBalance(apiKeyId)).toBe(0);
    });

    it.each([
        [3, 7],
        [11, -1],
    ])(
        "settles a $5 reservation at $%s, leaving a key budget of $%s",
        async (actual, remaining) => {
            const userId = await createUser({
                tierBalance: 100,
                packBalance: 0,
            });
            const { id: apiKeyId } = await createTestApiKey({
                userId,
                pollenBudget: 10,
            });
            const { reserved } = await atomicReserveApiKeyBalance(
                db,
                apiKeyId,
                5,
            );

            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: actual,
                userId,
                apiKeyId,
                apiKeyPollenBalance: 10,
                apiKeyReservedAmount: reserved,
            });

            expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(remaining, 10);
            expect((await getUserBalance(db, userId)).tierBalance).toBe(
                100 - actual,
            );
        },
    );

    it("settles post-execution usage without a preflight reservation", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 2,
        });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 2,
            apiKeyReservedAmount: 0,
        });

        expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(-1, 10);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 97,
            packBalance: 0,
        });
    });

    it("refunds the API key reservation when usage is not billed", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        const { reserved } = await atomicReserveApiKeyBalance(db, apiKeyId, 4);

        await handleBalanceDeduction({
            db,
            isBilledUsage: false,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
            apiKeyReservedAmount: reserved,
        });

        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("refunds the reservation when an owner calls their own community model", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        const { reserved } = await atomicReserveApiKeyBalance(db, apiKeyId, 4);

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
            apiKeyReservedAmount: reserved,
            communityModelReward: { userId, rewardRate: 0.75 },
        });

        expect(result.billedPrice).toBe(0);
        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
        expect((await getUserBalance(db, userId)).tierBalance).toBe(100);
    });

    it("refunds the reservation when the payer deduction cannot be committed", async () => {
        const { id: apiKeyId } = await createTestApiKey({ pollenBudget: 10 });
        const { reserved } = await atomicReserveApiKeyBalance(db, apiKeyId, 4);

        await expect(
            handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 3,
                userId: "missing-payer-row",
                apiKeyId,
                apiKeyPollenBalance: 10,
                apiKeyReservedAmount: reserved,
            }),
        ).rejects.toThrow(/affected 0 rows/);

        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("preserves committed debit when API key reconciliation fails", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        const { reserved } = await atomicReserveApiKeyBalance(db, apiKeyId, 5);

        // Delete the API key row to simulate reconciliation failure
        await db.delete(apiKeyTable).where(eq(apiKeyTable.id, apiKeyId));

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
            apiKeyReservedAmount: reserved,
        });

        // The debit should be preserved even though reconciliation failed
        expect(result.billedPrice).toBe(3);
        expect(result.payerBucket).toBe("tier");
        expect((await getUserBalance(db, userId)).tierBalance).toBe(97);
    });

    it("preserves committed debit when community reward credit fails", async () => {
        const payerId = await createUser({ tierBalance: 100, packBalance: 0 });
        // Non-existent owner — credit will fail
        const nonexistentOwnerId = `nonexistent-${crypto.randomUUID()}`;

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 1,
            userId: payerId,
            communityModelReward: {
                userId: nonexistentOwnerId,
                rewardRate: 0.75,
            },
        });

        // The debit should be preserved even though community reward failed
        expect(result.billedPrice).toBe(1);
        expect(result.communityModelReward).toBeNull();
        expect((await getUserBalance(db, payerId)).tierBalance).toBe(99);
    });

    it("throws when payer deduction fails (before any debit)", async () => {
        const { id: apiKeyId } = await createTestApiKey({ pollenBudget: 10 });
        const { reserved } = await atomicReserveApiKeyBalance(db, apiKeyId, 4);

        await expect(
            handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 3,
                userId: "missing-payer-row",
                apiKeyId,
                apiKeyPollenBalance: 10,
                apiKeyReservedAmount: reserved,
            }),
        ).rejects.toThrow(/affected 0 rows/);

        // API key reservation should be released
        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });
});
