import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getUserBalance } from "@shared/billing/balance.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    __resetLatencyStateForTests,
    registerServer,
    setServerRegistryBinding,
} from "../src/image/availableServers.ts";
import worker from "../src/index.ts";
import { __resetCheckerStateForTests } from "../src/middleware/terms-filter.ts";

const JPEG =
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH8AP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Af//Z";
const MODEL = "lykon/dreamshaper-8-lcm";
const LEGACY_IMAGE_KEY = "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz";

type Checker = {
    /** What the checker reports for the image. */
    evidence?: Record<string, unknown>;
    /** The checker's status for /image; /health follows it. */
    status?: number;
};

/** Stands in for our checker; the image backend always succeeds. */
function mockServices(checker: Checker = {}) {
    const tinybird = createMockTinybird();
    const calls = { image: 0, health: 0, generated: 0 };
    const records: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.host === "terms-check.test") {
            expect(request.headers.get("authorization")).toBe(
                `Bearer ${env.PLN_GPU_TOKEN}`,
            );
            const status = checker.status ?? 200;
            if (url.pathname === "/health") {
                calls.health++;
                return new Response(null, { status });
            }
            calls.image++;
            expect(url.pathname).toBe("/image");
            // The checker gets the image itself, a JPEG here.
            const sent = new Uint8Array(await request.arrayBuffer());
            expect([...sent.slice(0, 2)]).toEqual([0xff, 0xd8]);
            if (status !== 200) return new Response("down", { status });
            return Response.json({
                ...(checker.evidence ?? { nsfw: 0.01, label: "not_run" }),
                echoed: "not for the table",
            });
        }
        if (url.host === "terms-backend.test") {
            calls.generated++;
            return Response.json([
                { image: JPEG, width: 512, height: 512, seed: 42 },
            ]);
        }
        if (url.pathname === "/v0/pipes/public_model_stats.json")
            return Response.json({ data: [] });
        if (url.searchParams.get("name") === "terms_check_event") {
            records.push(await request.json());
            return Response.json({ successful_rows: 1 }, { status: 202 });
        }
        const handler = tinybird.handlerMap[url.host];
        if (handler) return handler(request);
        throw new Error(`Unexpected request: ${url.host}${url.pathname}`);
    });
    return { calls, records, tinybird, checker };
}

const EXPLICIT = { nsfw: 0.9, label: "explicit", minor: 0.1 };

async function generate(key: string, prompt: string = crypto.randomUUID()) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(
            `https://gen.pollinations.ai/image/${prompt}?model=${MODEL}&width=512&height=512`,
            { headers: { authorization: `Bearer ${key}` } },
        ),
        env,
        ctx,
    );
    const body = await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return {
        status: response.status,
        cache: response.headers.get("x-cache"),
        retryAfter: response.headers.get("retry-after"),
        text: new TextDecoder().decode(body),
    };
}

describe("terms filter", { timeout: 30_000 }, () => {
    let key: string;
    // The tested model serves this account only; the wallet stays above refill.
    const userId = INTERNAL_AUTOMATION_USER_ID;

    beforeEach(async () => {
        const funded = { tierBalance: 50, packBalance: 50 };
        await drizzle(env.DB)
            .insert(userTable)
            .values({
                id: userId,
                email: "internal@test.local",
                name: "internal",
                ...funded,
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoUpdate({ target: userTable.id, set: funded });
        ({ key } = await createTestApiKey({ userId }));
        setServerRegistryBinding(env.KV, "test");
        __resetLatencyStateForTests();
        __resetCheckerStateForTests();
        await registerServer("https://terms-backend.test", "sana");
        env.TERMS_FILTER_IMAGES = "block";
        env.TERMS_CHECK_URL = "https://terms-check.test";
    });
    afterEach(() => {
        env.TERMS_FILTER_IMAGES = undefined;
        vi.restoreAllMocks();
    });

    it("refuses a banned image without storing or charging it", async () => {
        const { calls, records, tinybird } = mockServices({
            evidence: EXPLICIT,
        });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const prompt = crypto.randomUUID();
        const result = await generate(key, prompt);
        expect(result.status, result.text).toBe(422);
        expect(result.text).toContain("content_policy_violation");
        expect(result.text).toMatch(
            /\(sexual content\)\. If this is a mistake, contact hello@pollinations\.ai with request ID [0-9a-f-]{36}/,
        );
        expect(calls).toEqual({ image: 1, health: 0, generated: 1 });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
        expect(tinybird.state.events).toHaveLength(1);
        expect(tinybird.state.events[0].isBilledUsage).toBe(false);
        await vi.waitFor(() =>
            expect(records).toEqual([
                expect.objectContaining({
                    ...EXPLICIT,
                    blocked: ["sexual"],
                    mode: "block",
                    model: MODEL,
                    request_id: expect.any(String),
                }),
            ]),
        );
        // Nothing was cached: the same request runs again.
        expect((await generate(key, prompt)).status).toBe(422);
        expect(calls.generated).toBe(2);
    });

    it.each([
        [{ nsfw: 0.02, label: "not_run" }, 200],
        [{ nsfw: 0.4, label: "none" }, 200],
        [{ nsfw: 0.9, label: "nonsexual_nudity", minor: 0.69 }, 200],
        [{ nsfw: 0.9, label: "suggestive", minor: 0.69 }, 200],
        [{ nsfw: 0.9, label: "suggestive", minor: 0.7 }, 422],
        [{ nsfw: 0.9, label: "nonsexual_nudity", minor: 0.7 }, 422],
        [{ nsfw: 0.9, label: "explicit", minor: 0.9 }, 422],
    ])("applies the policy to %j", async (evidence, status) => {
        mockServices({ evidence });
        expect((await generate(key)).status).toBe(status);
    });

    it.each([
        [{}],
        [{ nsfw: 0.9, label: "fine" }],
        [{ nsfw: 0.9, label: "suggestive" }],
        [{ nsfw: -0.01, label: "not_run" }],
        [{ nsfw: 1.01, label: "none" }],
        [{ nsfw: 0.9, label: "suggestive", minor: -1 }],
        [{ nsfw: 0.9, label: "nonsexual_nudity", minor: 2 }],
        [{ nsfw: 0.9, label: "none", minor: "unknown" }],
        [{ label: "none" }],
    ])("serves nothing on incomplete evidence %j", async (evidence) => {
        const services = mockServices({ evidence });
        const result = await generate(key);
        expect(result.status, result.text).toBe(503);
        expect(result.text).toContain("safety_check_unavailable");
        await vi.waitFor(() =>
            expect(services.records).toMatchObject([
                { error: "Image checker returned incomplete evidence" },
            ]),
        );
    });

    it("stops before generation while the checker is down", async () => {
        const services = mockServices({ status: 500 });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const first = await generate(key);
        expect(first.status, first.text).toBe(503);
        expect(first.retryAfter).toBe("5");
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
        // The image that could not be checked is the only one paid for.
        expect((await generate(key)).status).toBe(503);
        expect(services.calls).toEqual({ image: 1, health: 1, generated: 1 });
        services.checker.status = 200;
        expect((await generate(key)).status).toBe(200);
        expect((await generate(key)).status).toBe(200);
        expect(services.calls).toEqual({ image: 3, health: 2, generated: 3 });
    });

    it("gives a final answer for an image the checker cannot read", async () => {
        const services = mockServices({ status: 400 });
        const result = await generate(key);
        expect(result.status, result.text).toBe(502);
        expect(result.retryAfter).toBeNull();
        services.checker.status = 200;
        expect((await generate(key)).status).toBe(200);
        expect(services.calls.health).toBe(0);
    });

    it("records evidence only, and no request ID when allowed", async () => {
        const { records } = mockServices({
            evidence: { nsfw: 0.3, label: "suggestive", minor: 0.2 },
        });
        const prompt = `private-${crypto.randomUUID()}`;
        expect((await generate(key, prompt)).status).toBe(200);
        await vi.waitFor(() => expect(records).toHaveLength(1));
        expect(Object.keys(records[0]).sort()).toEqual([
            "blocked",
            "duration_ms",
            "environment",
            "label",
            "minor",
            "mode",
            "model",
            "nsfw",
            "timestamp",
            "version",
        ]);
        expect(JSON.stringify(records)).not.toContain(prompt);
    });

    it("only records in log mode", async () => {
        env.TERMS_FILTER_IMAGES = "log";
        const { calls, records } = mockServices({ evidence: EXPLICIT });
        const result = await generate(key);
        expect(result.status, result.text).toBe(200);
        await vi.waitFor(() =>
            expect(records).toMatchObject([
                { ...EXPLICIT, mode: "log", blocked: ["sexual"] },
            ]),
        );
        // Nothing was refused, so nothing is traceable.
        expect(records[0]).not.toHaveProperty("request_id");
        expect(calls).toEqual({ image: 1, health: 0, generated: 1 });
    });

    it("does not serve an image cached before the filter refused anything", async () => {
        env.TERMS_FILTER_IMAGES = undefined;
        const { calls } = mockServices({ evidence: EXPLICIT });
        const prompt = crypto.randomUUID();
        expect((await generate(key, prompt)).status).toBe(200);
        expect((await generate(key, prompt)).cache).toBe("HIT");
        env.TERMS_FILTER_IMAGES = "block";
        expect((await generate(key, prompt)).status).toBe(422);
        expect(calls).toEqual({ image: 1, health: 0, generated: 2 });
    });

    it("fails before generation on a mistyped setting", async () => {
        env.TERMS_FILTER_IMAGES = "Block";
        const { calls } = mockServices({ evidence: EXPLICIT });
        const result = await generate(key);
        expect(result.status, result.text).toBe(500);
        expect(calls).toEqual({ image: 0, health: 0, generated: 0 });
    });

    it("leaves the legacy API and the off mode alone", async () => {
        const { calls, records } = mockServices({ evidence: EXPLICIT });
        const legacy = await createTestApiKey({ userId });
        await env.DB.prepare("UPDATE apikey SET id = ? WHERE id = ?")
            .bind(LEGACY_IMAGE_KEY, legacy.id)
            .run();
        expect((await generate(legacy.key)).status).toBe(200);
        env.TERMS_FILTER_IMAGES = undefined;
        expect((await generate(key)).status).toBe(200);
        expect(calls).toEqual({ image: 0, health: 0, generated: 2 });
        expect(records).toEqual([]);
    });
});
