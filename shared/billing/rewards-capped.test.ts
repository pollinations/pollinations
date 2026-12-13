import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import * as schema from "../db/better-auth.ts";
import { recordCappedReward, rewardKey } from "./rewards.ts";

function createTestD1() {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
        CREATE TABLE rewards (
            id TEXT PRIMARY KEY,
            idempotency_key TEXT NOT NULL UNIQUE,
            user_id TEXT NOT NULL,
            quest_id TEXT,
            title TEXT NOT NULL,
            url TEXT,
            pollen_amount REAL NOT NULL,
            balance_bucket TEXT NOT NULL,
            earned_at INTEGER NOT NULL,
            claimed_at INTEGER
        );
    `);

    const binding = {
        prepare(query: string) {
            const stmt = sqlite.prepare(query);
            let bound: unknown[] = [];
            const wrapper = {
                bind(...params: unknown[]) {
                    bound = params;
                    return wrapper;
                },
                async run() {
                    const info = stmt.run(...(bound as never[]));
                    return {
                        success: true,
                        meta: { changes: Number(info.changes) },
                    };
                },
                async raw() {
                    const rows = stmt.all(...(bound as never[])) as Record<
                        string,
                        unknown
                    >[];
                    return rows.map((r) => Object.values(r));
                },
                async all() {
                    const results = stmt.all(...(bound as never[]));
                    return { results, success: true, meta: {} };
                },
            };
            return wrapper;
        },
    } as unknown as D1Database;

    return { sqlite, db: drizzle(binding, { schema }) };
}

describe("recordCappedReward atomic maxRedemptions enforcement", () => {
    it("enforces maxRedemptions=1 across concurrent distinct users and reports exhausted vs duplicate", async () => {
        const { sqlite, db } = createTestD1();
        const questId = "promo:launch-2026";
        const users = [1, 2, 3, 4, 5].map((n) => ({
            id: `user_${n}`,
            githubId: 1000 + n,
        }));

        const results = await Promise.all(
            users.map((u) =>
                recordCappedReward(
                    db,
                    {
                        idempotencyKey: rewardKey(questId, u),
                        userId: u.id,
                        amount: 50,
                        bucket: "tier",
                        questId,
                        title: "Launch Event",
                    },
                    1,
                ),
            ),
        );

        const winners = results.filter((r) => r.rewardId !== null);
        const exhausted = results.filter((r) => r.reason === "exhausted");
        expect(winners).toHaveLength(1);
        expect(exhausted).toHaveLength(4);

        const rowCount = sqlite
            .prepare("SELECT COUNT(*) AS cnt FROM rewards WHERE quest_id = ?")
            .get(questId) as { cnt: number };
        expect(rowCount.cnt).toBe(1);

        // Winning user retrying must receive reason: "duplicate" (HTTP 409)
        const winnerIndex = results.findIndex((r) => r.rewardId !== null);
        const retry = await recordCappedReward(
            db,
            {
                idempotencyKey: rewardKey(questId, users[winnerIndex]),
                userId: users[winnerIndex].id,
                amount: 50,
                bucket: "tier",
                questId,
                title: "Launch Event",
            },
            1,
        );
        expect(retry).toEqual({ rewardId: null, reason: "duplicate" });
    });

    it("allows exactly maxRedemptions=2 distinct users and blocks the third", async () => {
        const { db } = createTestD1();
        const questId = "promo:two-slots";

        const r1 = await recordCappedReward(
            db,
            {
                idempotencyKey: rewardKey(questId, { githubId: 11 }),
                userId: "u1",
                amount: 10,
                bucket: "tier",
                questId,
                title: "Two Slots",
            },
            2,
        );
        const r2 = await recordCappedReward(
            db,
            {
                idempotencyKey: rewardKey(questId, { githubId: 22 }),
                userId: "u2",
                amount: 10,
                bucket: "tier",
                questId,
                title: "Two Slots",
            },
            2,
        );
        const r3 = await recordCappedReward(
            db,
            {
                idempotencyKey: rewardKey(questId, { githubId: 33 }),
                userId: "u3",
                amount: 10,
                bucket: "tier",
                questId,
                title: "Two Slots",
            },
            2,
        );

        expect(r1.rewardId).toBeTruthy();
        expect(r2.rewardId).toBeTruthy();
        expect(r3).toEqual({ rewardId: null, reason: "exhausted" });
    });
});
