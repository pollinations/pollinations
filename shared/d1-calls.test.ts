import { describe, expect, it } from "vitest";
import {
    getQueryIdCacheStats,
    MAX_CACHED_QUERY_IDS,
    withD1Calls,
} from "./d1-calls.ts";

function createMockD1(): D1Database {
    const stmt = {
        bind() {
            return stmt;
        },
        async all() {
            return { results: [], success: true, meta: { duration: 1 } };
        },
        async first() {
            return null;
        },
        async run() {
            return { results: [], success: true, meta: { duration: 1 } };
        },
        async raw() {
            return [];
        },
    };
    return {
        prepare() {
            return stmt;
        },
    } as unknown as D1Database;
}

describe("d1-calls queryId cache normalization and bounds", () => {
    it("normalizes placeholder lists before caching and bounds queryIds/sentQueryIds", async () => {
        const db = createMockD1();
        const env = {
            DB: db,
            D1_CALL_TELEMETRY: "on",
            TINYBIRD_INGEST_URL: "https://tb.invalid",
            TINYBIRD_INGEST_TOKEN: "test-token",
        };
        const ctx = {
            waitUntil(_p: Promise<unknown>) {
                // Do not flush network requests in offline unit test
            },
        };

        const before = getQueryIdCacheStats();

        await withD1Calls(
            "enter",
            env,
            ctx,
            () => ({ route_path: "/api/test", method: "GET" }),
            async () => {
                // 1. 1500 varying IN (?, ?, ...) arities must collapse into 1 normalized cache key
                for (let n = 2; n <= 1501; n++) {
                    const placeholders = new Array(n).fill("?").join(", ");
                    await db
                        .prepare(
                            `SELECT id FROM apikey WHERE id IN (${placeholders})`,
                        )
                        .all();
                }
                const afterInVariants = getQueryIdCacheStats();
                expect(afterInVariants.queryIds - before.queryIds).toBe(1);

                // 2. 1500 genuinely distinct SQL shapes must be capped at MAX_CACHED_QUERY_IDS
                for (let i = 0; i < 1500; i++) {
                    await db
                        .prepare(`SELECT col_${i} FROM t_${i} WHERE id = ?`)
                        .all();
                }
            },
        );

        const afterDistinct = getQueryIdCacheStats();
        expect(afterDistinct.queryIds).toBeLessThanOrEqual(
            MAX_CACHED_QUERY_IDS,
        );
        expect(afterDistinct.sentQueryIds).toBeLessThanOrEqual(
            MAX_CACHED_QUERY_IDS,
        );
    });
});
