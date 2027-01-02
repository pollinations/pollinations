import { createExecutionContext, env, SELF } from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { UNPAID_REQUESTS_AT_ONCE } from "@shared/billing/wallet-holds.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, vi } from "vitest";
import worker from "../src/index.ts";
import { createApiKeyViaApi, test } from "./fixtures.ts";

type BalanceBody = {
    balance: number;
    accountBalance?: { total: number; tier: number; paid: number };
};

const TIER = 10.5;
const PAID = 25.25;
const TOTAL = TIER + PAID;

/** A completed Stripe pack purchase, as the checkout webhook records it. */
async function buyPack(userId: string, usd: number) {
    await env.DB.prepare(
        `INSERT INTO stripe_checkout_credits
            (session_id, event_id, event_type, user_id, pollen_credited)
        VALUES (?, ?, 'checkout.session.completed', ?, ?)`,
    )
        .bind(crypto.randomUUID(), crypto.randomUUID(), userId, usd)
        .run();
}

/** A paid balance bought with a pack, which also lifts the request limit. */
async function setAccountBalances(userId: string) {
    const db = drizzle(env.DB);
    await db
        .update(userTable)
        .set({ tierBalance: TIER, packBalance: PAID })
        .where(eq(userTable.id, userId));
    await buyPack(userId, 50);
}

async function sessionUserId(sessionToken: string): Promise<string> {
    const sessionResponse = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        { headers: { Cookie: `better-auth.session_token=${sessionToken}` } },
    );
    const session = (await sessionResponse.json()) as { user: { id: string } };
    return session.user.id;
}

async function getBalance(headers: Record<string, string>) {
    return SELF.fetch("http://localhost:3000/api/account/balance", {
        headers,
    });
}

describe("GET /api/account/balance", () => {
    test("balance reads reuse the authenticated wallet and cache only confirmed purchases", async ({
        accountToken,
        sessionToken,
    }) => {
        const id = await sessionUserId(sessionToken);
        const { key } = await createApiKeyViaApi(accountToken, {
            name: "balance-reader",
            accountPermissions: ["usage"],
        });
        const prepare = vi.spyOn(env.DB, "prepare");
        const read = async () => {
            prepare.mockClear();
            const response = await worker.fetch(
                new Request("http://localhost:3000/api/account/balance", {
                    headers: { Authorization: `Bearer ${key}` },
                }),
                env,
                createExecutionContext(),
            );
            expect(response.status).toBe(200);
            return prepare.mock.calls
                .map(([sql]) => sql)
                .filter((sql) => /^select/i.test(sql));
        };
        try {
            const unpaid = await read();
            expect(unpaid.join("\n")).toContain("stripe_checkout_credits");
            expect(unpaid.join("\n")).not.toContain('from "user"');
            await buyPack(id, 2);
            expect((await read()).join("\n")).toContain(
                "stripe_checkout_credits",
            );
            const warm = (await read()).join("\n");
            expect(warm).toContain('from "apikey"');
            expect(warm).not.toContain('from "user"');
            expect(warm).not.toContain("stripe_checkout_credits");
        } finally {
            prepare.mockRestore();
        }
    });

    test("an existing key immediately sees frozen quest credit separately from spendable funds", async ({
        sessionToken,
        accountToken,
    }) => {
        const userId = await sessionUserId(sessionToken);
        const created = await createApiKeyViaApi(accountToken, {
            name: "existing",
            accountPermissions: ["usage"],
        });
        await setAccountBalances(userId);
        await drizzle(env.DB)
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const response = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(await response.json()).toEqual({
            balance: PAID,
            accountBalance: {
                total: PAID,
                tier: 0,
                paid: PAID,
                heldTier: TIER,
                questPollenRestricted: true,
            },
        });
        await drizzle(env.DB)
            .update(userTable)
            .set({ questPollenRestricted: false })
            .where(eq(userTable.id, userId));
        const cleared = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(await cleared.json()).toEqual({
            balance: TOTAL,
            accountBalance: { total: TOTAL, tier: TIER, paid: PAID },
        });
    });

    test("session sees account total in balance plus accountBalance breakdown", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        await setAccountBalances(userId);

        const res = await getBalance({
            Authorization: `Bearer ${accountToken}`,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            balance: TOTAL,
            accountBalance: { total: TOTAL, tier: TIER, paid: PAID },
        });
    });

    test("budgeted key without account:usage sees only the key budget", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        await setAccountBalances(userId);

        const created = await createApiKeyViaApi(accountToken, {
            name: "budget-only",
            pollenBudget: 7,
        });
        const res = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as BalanceBody;
        expect(body.balance).toBe(7);
        expect(body.accountBalance).toBeUndefined();
    });

    test("budgeted key with account:usage keeps key budget and adds accountBalance", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        const created = await createApiKeyViaApi(accountToken, {
            name: "budget-and-usage",
            pollenBudget: 7,
            accountPermissions: ["usage"],
        });
        // After creation: the first key earns a quest credit reward.
        await setAccountBalances(userId);
        const res = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            balance: 7,
            accountBalance: { total: TOTAL, tier: TIER, paid: PAID },
        });
    });

    test("unbudgeted key with account:usage sees the account total", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        const created = await createApiKeyViaApi(accountToken, {
            name: "usage-only",
            accountPermissions: ["usage"],
        });
        // After creation: the first key earns a quest credit reward.
        await setAccountBalances(userId);
        const res = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            balance: TOTAL,
            accountBalance: { total: TOTAL, tier: TIER, paid: PAID },
        });
    });

    test("unbudgeted key without account:usage is 403", async ({
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const created = await createApiKeyViaApi(accountToken, {
            name: "no-scope-no-budget",
        });
        const res = await getBalance({
            Authorization: `Bearer ${created.key}`,
        });
        expect(res.status).toBe(403);
        const { error } = await res.json<{ error: { fixUrl: string } }>();
        const fix = new URL(error.fixUrl);
        expect(fix.pathname).toBe("/grant");
        expect(fix.searchParams.get("permission")).toBe("usage");
        expect(fix.searchParams.get("id")).toBe(created.id);
    });

    test("an agent run of an unbudgeted key is told to use a budgeted key", async ({
        accountToken,
    }) => {
        // The parent key already has account:usage, so granting it again would
        // change nothing; agent tokens never carry account permissions.
        const parent = await createApiKeyViaApi(accountToken, {
            name: "agent-parent",
            accountPermissions: ["usage"],
        });
        const token = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: parent.id,
            parentRequestId: crypto.randomUUID(),
            managedAgentId: "agent-listing-id",
        });
        const res = await getBalance({ Authorization: `Bearer ${token}` });
        expect(res.status).toBe(403);
        const { error } = await res.json<{
            error: { message: string; fixUrl?: string };
        }>();
        expect(error.message).toContain(
            "Call the agent with a key that has a Pollen budget",
        );
        expect(error).not.toHaveProperty("fixUrl");
    });

    test("an agent run of a budgeted key sees that budget", async ({
        accountToken,
    }) => {
        const parent = await createApiKeyViaApi(accountToken, {
            name: "agent-budget-parent",
            pollenBudget: 7,
        });
        const token = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: parent.id,
            parentRequestId: crypto.randomUUID(),
            managedAgentId: "agent-listing-id",
        });
        const res = await getBalance({ Authorization: `Bearer ${token}` });
        expect(res.status).toBe(200);
        const body = (await res.json()) as BalanceBody;
        expect(body.balance).toBe(7);
        expect(body.accountBalance).toBeUndefined();
    });

    // A pack balance can go negative after a settlement overshoots. Spending
    // still draws on quest credit in that state, so the reported total must
    // not be reduced by the overdraft.
    test("an overdrawn pack balance does not eat the reported total", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        const db = drizzle(env.DB);
        await db
            .update(userTable)
            .set({ tierBalance: 10, packBalance: -5 })
            .where(eq(userTable.id, userId));

        const res = await getBalance({
            Authorization: `Bearer ${accountToken}`,
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            balance: 10,
            accountBalance: {
                total: 10,
                tier: 10,
                paid: 0,
                requestLimit: UNPAID_REQUESTS_AT_ONCE,
            },
        });
    });

    test("a qualifying purchase hides the limit immediately and a refund restores it after cache expiry", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird");
        const userId = await sessionUserId(sessionToken);
        const requestLimit = async () => {
            const res = await worker.fetch(
                new Request("http://localhost:3000/api/account/balance", {
                    headers: { Authorization: `Bearer ${accountToken}` },
                }),
                env,
                createExecutionContext(),
            );
            expect(res.status).toBe(200);
            const body = (await res.json()) as {
                accountBalance: { requestLimit?: number };
            };
            return body.accountBalance.requestLimit;
        };
        expect(await requestLimit()).toBe(UNPAID_REQUESTS_AT_ONCE);
        await buyPack(userId, 1);
        expect(await requestLimit()).toBe(UNPAID_REQUESTS_AT_ONCE);
        await buyPack(userId, 2);
        expect(await requestLimit()).toBeUndefined();
        await env.DB.prepare(
            "UPDATE stripe_checkout_credits SET refund_id = 're_2' WHERE user_id = ? AND pollen_credited = 2",
        )
            .bind(userId)
            .run();
        const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(Date.now() + 30_000);
        try {
            expect(await requestLimit()).toBe(UNPAID_REQUESTS_AT_ONCE);
        } finally {
            clock.mockRestore();
        }
    });
});
