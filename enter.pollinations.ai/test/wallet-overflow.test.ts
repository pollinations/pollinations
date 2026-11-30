import { env, SELF } from "cloudflare:test";
import { reservePaidWallet } from "@shared/billing/paid-holds.ts";
import { drizzle } from "drizzle-orm/d1";
import { expect } from "vitest";
import { walletOverflowRoutes } from "../src/routes/wallet-overflow.ts";
import { mintAccountToken, test } from "./fixtures.ts";

const origin = "http://localhost:3000";
const url = `${origin}/api/local/wallet-overflow`;

test("only the owner's dashboard cookie can read and change overflow", async ({
    apiKey,
    sessionToken,
}) => {
    const cookie = { Cookie: `better-auth.session_token=${sessionToken}` };
    const patch = (headers: Record<string, string>, body: unknown) =>
        SELF.fetch(url, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify(body),
        });
    const get = () => SELF.fetch(url, { headers: cookie });
    expect(await (await get()).json()).toMatchObject({
        enabled: false,
        questSpentToday: 0,
    });
    for (const token of [apiKey, await mintAccountToken(sessionToken)]) {
        const headers = { Authorization: `Bearer ${token}`, Origin: origin };
        expect((await SELF.fetch(url, { headers })).status).toBe(401);
        expect((await patch(headers, { enabled: true })).status).toBe(401);
    }
    for (const headers of [
        cookie,
        { ...cookie, Origin: "https://untrusted.example" },
    ]) {
        expect((await patch(headers, { enabled: true })).status).toBe(403);
    }
    const headers = { ...cookie, Origin: origin };
    await SELF.fetch(`${origin}/api/auth/update-user`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ allowPaidOverflow: true }),
    });
    expect((await patch(headers, { enabled: "true" })).status).toBe(400);
    expect(
        (await patch(headers, { enabled: true, userId: "another-user" }))
            .status,
    ).toBe(400);
    expect(await (await get()).json()).toMatchObject({
        enabled: false,
        questSpentToday: 0,
    });
    for (const enabled of [true, false]) {
        const updated = await patch(headers, { enabled });
        expect(updated.status).toBe(200);
        expect(await updated.json()).toEqual({ enabled });
        expect(await (await get()).json()).toMatchObject({
            enabled,
            questSpentToday: 0,
        });
    }
});

test("wallet spending uses today's UTC ledger and ignores yesterday's total", async ({
    sessionToken,
}) => {
    const headers = { Cookie: `better-auth.session_token=${sessionToken}` };
    const session = await SELF.fetch(`${origin}/api/auth/get-session`, {
        headers,
    });
    const { user } = await session.json<{ user: { id: string } }>();
    await env.DB.prepare("UPDATE user SET pack_balance = 5 WHERE id = ?")
        .bind(user.id)
        .run();
    await reservePaidWallet(drizzle(env.DB), user.id, "wallet-test-hold", 1.25);
    for (const [modifier, expected] of [
        ["+0 day", 3.25],
        ["-1 day", 0],
    ] as const) {
        await env.DB.prepare(
            "UPDATE user SET quest_spend_today = 3.25, quest_spend_utc_day = date('now', ?) WHERE id = ?",
        )
            .bind(modifier, user.id)
            .run();
        const response = await SELF.fetch(url, { headers });
        expect(await response.json()).toEqual({
            enabled: false,
            questSpentToday: expected,
            paid: { balance: 5, held: 1.25, available: 3.75 },
        });
    }
});

test("the pilot preference is unavailable in published environments", async () => {
    for (const ENVIRONMENT of ["production", "staging", "dev"] as const) {
        for (const method of ["GET", "PATCH"]) {
            const response = await walletOverflowRoutes.request(
                "/",
                { method },
                { ...env, ENVIRONMENT },
            );
            expect(response.status).toBe(404);
        }
    }
});
