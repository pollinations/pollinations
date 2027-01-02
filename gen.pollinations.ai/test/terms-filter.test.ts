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
    healthy?: boolean;
    waitForProvider?: Promise<void>;
    failOnce?: boolean;
    busyOnce?: boolean;
    references?: string[];
    images?: Buffer[];
    status?: number;
};

/** Stands in for our checker; the image backend always succeeds. */
let tracked: ReturnType<typeof createMockTinybird>;
function mockServices(checker: Checker = {}) {
    const tinybird = createMockTinybird();
    tracked = tinybird;
    const calls = { image: 0, health: 0, generated: 0 };
    const records: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.host === "terms-check.test") {
            expect(request.headers.get("authorization")).toBe(
                `Bearer ${env.TERMS_CHECK_TOKEN}`,
            );
            const status = checker.status ?? 200;
            if (url.pathname === "/health") {
                calls.health++;
                return Response.json(
                    { images: checker.healthy ?? true },
                    { status: status >= 500 ? status : 200 },
                );
            }
            calls.image++;
            expect(request.redirect).toBe("manual");
            if (checker.busyOnce && calls.image === 1)
                return new Response(null, { status: 503 });
            if (checker.failOnce && calls.image === 1)
                throw new TypeError("disconnected");
            expect(url.pathname).toBe("/image");
            // The checker gets the image itself, a JPEG here.
            const sent = new Uint8Array(await request.arrayBuffer());
            checker.images?.push(Buffer.from(sent));
            expect([...sent.slice(0, 2)]).toEqual([0xff, 0xd8]);
            if (status !== 200) return new Response("down", { status });
            return Response.json({
                ...(checker.evidence ?? { nsfw: 0.01, label: "not_run" }),
                echoed: "not for the table",
            });
        }
        if (url.host === "res.cloudinary.com" && checker.references) {
            checker.references.push(request.url);
            return new Response(Buffer.from(JPEG, "base64"), {
                headers: { "content-type": "image/jpeg" },
            });
        }
        if (url.host === "terms-backend.test") {
            calls.generated++;
            await checker.waitForProvider;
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
    const previous = tracked.state.events.length;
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
    // Detached failure tracking can outlive the response. Keep the emulator
    // and its fetch handlers alive until the unbilled event has arrived.
    if ([422, 502, 503].includes(response.status)) {
        await vi.waitFor(() =>
            expect(tracked.state.events.length).toBeGreaterThan(previous),
        );
        const event = tracked.state.events.at(-1);
        expect(event?.isBilledUsage).toBe(false);
        if (response.status === 503)
            expect(event?.errorResponseCode).toBe("safety_check_unavailable");
    }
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
        env.TERMS_CHECK_TOKEN = "test-only";
        env.TERMS_CHECK_URL = "https://terms-check.test";
    });
    afterEach(() => {
        env.TERMS_FILTER_IMAGES = undefined;
        env.TERMS_CHECK_TOKEN = undefined;
        env.TERMS_CHECK_URL = undefined;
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
        expect(calls).toEqual({ image: 1, health: 1, generated: 1 });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
        expect(tinybird.state.events).toHaveLength(1);
        expect(tinybird.state.events[0].isBilledUsage).toBe(false);
        expect(tinybird.state.events[0].totalCost).toBeGreaterThan(0);
        expect(tinybird.state.events[0].totalPrice).toBe(0);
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
        [{ nsfw: 0.99, label: "not_run" }],
        [{ nsfw: 0.01, label: "none" }],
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
        // Cold starts also check health before buying the first image.
        expect((await generate(key)).status).toBe(503);
        expect(services.calls).toEqual({ image: 0, health: 2, generated: 0 });
        services.checker.status = 200;
        expect((await generate(key)).status).toBe(200);
        expect((await generate(key)).status).toBe(200);
        expect(services.calls).toEqual({ image: 2, health: 3, generated: 2 });
    });

    it("gives a final answer for an image the checker cannot read", async () => {
        const services = mockServices({ status: 400 });
        const result = await generate(key);
        expect(result.status, result.text).toBe(502);
        expect(result.retryAfter).toBeNull();
        services.checker.status = 200;
        expect((await generate(key)).status).toBe(200);
        expect(services.calls.health).toBe(1);
    });

    it.each(["block", "log"] as const)(
        "keeps Gen's prompt metadata out of the checker in %s mode",
        async (mode) => {
            env.TERMS_FILTER_IMAGES = mode;
            const images: Buffer[] = [];
            mockServices({ images });
            const prompt = crypto.randomUUID();
            const output = await generate(key, prompt);
            expect(output.status).toBe(200);
            await vi.waitFor(() => expect(images).toHaveLength(1));
            expect(images[0].includes(prompt)).toBe(false);
            expect(output.text).toContain(prompt);
        },
    );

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
            "stage",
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
        expect(calls).toEqual({ image: 1, health: 1, generated: 2 });
    });

    it("fails before generation on a mistyped setting", async () => {
        env.TERMS_FILTER_IMAGES = "Block";
        const { calls } = mockServices({ evidence: EXPLICIT });
        const result = await generate(key);
        expect(result.status, result.text).toBe(500);
        expect(calls).toEqual({ image: 0, health: 0, generated: 0 });
    });

    it("does not deliver an unchecked response from an exempt cache writer", async () => {
        const { calls } = mockServices({ evidence: EXPLICIT });
        const other = await createTestApiKey({ userId });
        await env.DB.prepare("UPDATE apikey SET id = ? WHERE id = ?")
            .bind(LEGACY_IMAGE_KEY, other.id)
            .run();
        const prompt = crypto.randomUUID();
        expect((await generate(other.key, prompt)).status).toBe(200);
        expect((await generate(key, prompt)).status).toBe(422);
        expect(calls.generated).toBe(2);
    });

    it("reuses checked images, and rejects invalid settings before cache lookup", async () => {
        const { calls } = mockServices();
        const prompt = crypto.randomUUID();
        expect((await generate(key, prompt)).status).toBe(200);
        expect((await generate(key, prompt)).cache).toBe("HIT");
        expect(calls.image).toBe(1);
        env.TERMS_FILTER_IMAGES = undefined;
        expect((await generate(key, prompt)).status).toBe(200);
        env.TERMS_FILTER_IMAGES = "wrong";
        expect((await generate(key, prompt)).status).toBe(500);
        expect(calls.generated).toBe(2);
    });

    it.each([{ failOnce: true }, { busyOnce: true }])(
        "rechecks the same bytes without a second paid generation %j",
        async (failure) => {
            const { calls, tinybird } = mockServices(failure);
            expect((await generate(key)).status).toBe(200);
            expect(calls).toEqual({ health: 1, image: 2, generated: 1 });
            expect(
                tinybird.state.events.filter((e) => e.isBilledUsage),
            ).toHaveLength(1);
        },
    );

    it("withholds a paid image on a mid-flight failure and checks health before resuming", async () => {
        const { calls, checker } = mockServices();
        expect((await generate(key)).status).toBe(200);
        const before = await getUserBalance(drizzle(env.DB), userId);
        checker.status = 503;
        expect((await generate(key)).status).toBe(503);
        expect((await generate(key)).status).toBe(503);
        expect(calls.generated).toBe(2);
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
    });

    it("requires a real health verdict before generating", async () => {
        const { calls } = mockServices({ healthy: false });
        expect((await generate(key)).status).toBe(503);
        expect(calls.generated).toBe(0);
    });

    it("does not send credentials or images to HTTP or use a fleet token by default", async () => {
        const { calls } = mockServices();
        env.TERMS_CHECK_URL = "http://terms-check.test";
        expect((await generate(key)).status).toBe(503);
        env.TERMS_CHECK_URL = "https://terms-check.test";
        env.TERMS_CHECK_TOKEN = undefined;
        expect((await generate(key)).status).toBe(503);
        expect(calls).toEqual({ image: 0, health: 0, generated: 0 });
    });

    it.each([true, false])(
        "isolates old async image downloads, checked=%s",
        async (checked) => {
            let release!: () => void;
            const waitForProvider = new Promise<void>((resolve) => {
                release = resolve;
            });
            const { calls, tinybird } = mockServices({ waitForProvider });
            env.TERMS_FILTER_IMAGES = checked ? "block" : undefined;
            const headers = { authorization: `Bearer ${key}` };
            const before = await getUserBalance(drizzle(env.DB), userId);
            const prompt = crypto.randomUUID();
            const request = () =>
                new Request(
                    `https://gen.pollinations.ai/image/${prompt}?model=${MODEL}&width=512&height=512`,
                    { headers: { ...headers, prefer: "respond-async" } },
                );
            const ctx = createExecutionContext();
            const submitted = await worker.fetch(request(), env, ctx);
            expect(submitted.status).toBe(202);
            const { id } = await submitted.json<{ id: string }>();
            try {
                await vi.waitFor(() => expect(calls.generated).toBe(1));
                await waitOnExecutionContext(ctx);
                const again = await worker.fetch(
                    request(),
                    env,
                    createExecutionContext(),
                );
                expect(again.status).toBe(202);
                expect((await again.json<{ id: string }>()).id).toBe(id);
            } finally {
                release();
            }
            const path = `https://gen.pollinations.ai/v1/jobs/${id}`;
            await vi.waitFor(
                async () => {
                    const status = await worker.fetch(
                        new Request(path, { headers }),
                        env,
                        createExecutionContext(),
                    );
                    expect(await status.json()).toMatchObject({
                        status: "succeeded",
                    });
                },
                { timeout: 10000 },
            );
            env.TERMS_FILTER_IMAGES = "block";
            for (const range of ["", "bytes=0-9"]) {
                const response = await worker.fetch(
                    new Request(`${path}/result`, {
                        headers: range ? { ...headers, range } : headers,
                    }),
                    env,
                    createExecutionContext(),
                );
                expect(response.status).toBe(
                    checked ? (range ? 206 : 200) : 404,
                );
                await response.arrayBuffer();
            }
            const billed = tinybird.state.events.filter((e) => e.isBilledUsage);
            expect(billed).toHaveLength(1);
            const after = await getUserBalance(drizzle(env.DB), userId);
            expect(billed[0].totalPrice).toBeGreaterThan(0);
            expect(
                before.tierBalance +
                    before.packBalance -
                    after.tierBalance -
                    after.packBalance,
            ).toBeCloseTo(billed[0].totalPrice, 8);
            expect(calls.image).toBe(checked ? 1 : 0);
            expect(calls.generated).toBe(1);
        },
    );

    it.each([true, false])(
        "checks and pins references before Klein edits, refused=%s",
        async (refused) => {
            const { withInlineGenerationCoordinator } = await import(
                "./helpers/inline-generation-coordinator.ts"
            );
            const references: string[] = [];
            const { calls, tinybird, records } = mockServices({
                evidence: refused ? EXPLICIT : undefined,
                references,
            });
            const backend = vi.fn(async (_url: string, init: RequestInit) => {
                expect(JSON.parse(init.body as string).images).toEqual([
                    JPEG,
                    JPEG,
                ]);
                return Response.json([{ image: JPEG }]);
            });
            const bindings = withInlineGenerationCoordinator({
                ...env,
                TERMS_FILTER_IMAGES: "block",
                TERMS_CHECK_URL: "https://terms-check.test",
                TERMS_CHECK_TOKEN: "test-only",
                KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
            });
            const urls = [
                "https://res.cloudinary.com/one.jpg",
                "https://res.cloudinary.com/two.jpg",
            ];
            const query = new URLSearchParams({
                model: "klein",
                image: urls.join("|"),
            });
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    `https://gen.pollinations.ai/image/${crypto.randomUUID()}?${query}`,
                    { headers: { authorization: `Bearer ${key}` } },
                ),
                bindings,
                ctx,
            );
            const message = response.ok ? "" : await response.text();
            if (response.ok) await response.arrayBuffer();
            await waitOnExecutionContext(ctx);
            expect(response.status, message).toBe(refused ? 422 : 200);
            expect(backend).toHaveBeenCalledTimes(refused ? 0 : 1);
            expect(references).toEqual(refused ? urls.slice(0, 1) : urls);
            expect(calls.image).toBe(refused ? 1 : 3);
            expect(records.map((r) => r.stage)).toEqual(
                refused ? ["input"] : ["input", "input", "output"],
            );
            expect(
                tinybird.state.events.filter((e) => e.isBilledUsage),
            ).toHaveLength(refused ? 0 : 1);
        },
    );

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
