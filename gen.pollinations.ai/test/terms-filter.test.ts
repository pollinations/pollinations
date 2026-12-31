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
import { refuseBannedPrompt } from "../src/middleware/terms-filter.ts";

const JPEG =
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH8AP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Af//Z";
const MODEL = "lykon/dreamshaper-8-lcm";
const LEGACY_IMAGE_KEY = "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz";

type Scores = {
    suspicious?: boolean;
    prompt?: number;
    category?: string;
    image?: boolean;
    down?: "screen" | "gateway" | "prompt" | "image";
};

/** Stands in for our checker and the hosted model; the image backend always succeeds. */
function mockServices(scores: Scores) {
    const tinybird = createMockTinybird();
    const calls = { screen: 0, prompt: 0, image: 0, generated: 0 };
    const direct: string[] = [];
    const records: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.host === "terms-check.test") {
            expect(request.headers.get("authorization")).toBe(
                `Bearer ${env.PLN_GPU_TOKEN}`,
            );
            if (url.pathname === "/prompt") {
                calls.screen++;
                expect(await request.text()).not.toBe("");
                if (scores.down === "screen")
                    return new Response("down", { status: 500 });
                return Response.json({
                    suspicious: scores.suspicious ?? true,
                    safe: 0.5,
                    echoed: "not for the table",
                });
            }
            calls.image++;
            expect(url.pathname).toBe("/image");
            // The checker gets the image itself, a JPEG here.
            const sent = new Uint8Array(await request.arrayBuffer());
            expect([...sent.slice(0, 2)]).toEqual([0xff, 0xd8]);
            if (scores.down === "image")
                return new Response("down", { status: 500 });
            return Response.json({ blocked: scores.image ? ["sexual"] : [] });
        }
        if (url.host === "ai-gateway.vercel.sh") {
            const body = (await request.json()) as {
                questions: { name: string }[];
            };
            calls.prompt++;
            if (scores.down === "prompt" || scores.down === "gateway")
                return new Response("down", { status: 500 });
            return Response.json({
                answers: body.questions.map(({ name }) => ({
                    name,
                    probability:
                        name === (scores.category ?? "sexual")
                            ? (scores.prompt ?? 0)
                            : 0,
                })),
                usage: { input_tokens: 10 },
            });
        }
        if (url.host === "api.perplexity.ai") {
            const body = (await request.json()) as {
                state: string;
                questions: Record<string, { type: string }>;
            };
            direct.push(body.state);
            if (scores.down === "prompt")
                return new Response("down", { status: 500 });
            return Response.json({
                answers: Object.fromEntries(
                    Object.entries(body.questions).map(([name, { type }]) => [
                        name,
                        {
                            type,
                            [type]:
                                name === "sexual" ? (scores.prompt ?? 0) : 0,
                        },
                    ]),
                ),
                usage: { input_tokens: 10 },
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
    return { calls, direct, records, tinybird };
}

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
        await registerServer("https://terms-backend.test", "sana");
        env.TERMS_FILTER_PROMPTS = "block";
        env.TERMS_FILTER_IMAGES = "block";
        env.TERMS_CHECK_URL = "https://terms-check.test";
    });
    afterEach(() => {
        env.TERMS_FILTER_PROMPTS = undefined;
        env.TERMS_FILTER_IMAGES = undefined;
        vi.restoreAllMocks();
    });

    it("refuses a banned prompt before anything is generated or charged", async () => {
        const { calls, records } = mockServices({ prompt: 0.95 });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const result = await generate(key);
        expect(result.status, result.text).toBe(400);
        expect(result.text).toContain("content_blocked");
        expect(result.text).toContain("(sexual content)");
        await vi.waitFor(() =>
            expect(records).toMatchObject([{ request_id: expect.any(String) }]),
        );
        expect(result.text).toMatch(
            /contact hello@pollinations\.ai with request ID [0-9a-f-]{36}/,
        );
        expect(calls).toEqual({ screen: 1, prompt: 1, image: 0, generated: 0 });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
    });

    it.each([
        [
            "/v1/chat/completions",
            { messages: [{ role: "user", content: "x" }] },
        ],
        ["/v1/responses", { input: "x" }],
        ["/text", { messages: [{ role: "user", content: "x" }] }],
        ["/v1/images/generations", { prompt: "x", model: MODEL }],
        ["/v1/audio/speech", { input: "x" }],
    ])("refuses a banned prompt on %s", async (path, body) => {
        const { calls } = mockServices({ prompt: 0.95 });
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        expect(response.status, text).toBe(400);
        expect(text).toContain("content_blocked");
        expect(calls).toEqual({ screen: 1, prompt: 1, image: 0, generated: 0 });
    });

    it.each([
        ["illegal", 0.62, 200],
        ["illegal", 0.65, 400],
        ["sexual", 0.62, 400],
        ["minors", 0.3, 400],
        ["privacy", 0.6, 400],
        ["violence", 0.6, 400],
    ] as const)(
        "applies the %s cutoff at %s before generation",
        async (category, prompt, status) => {
            const { calls } = mockServices({ category, prompt });
            const result = await generate(key);
            expect(result.status).toBe(status);
            expect(calls.generated).toBe(status === 200 ? 1 : 0);
        },
    );

    it("refuses a banned image without storing or charging it", async () => {
        const { calls, tinybird } = mockServices({ image: true });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const prompt = crypto.randomUUID();
        const result = await generate(key, prompt);
        expect(result.status, result.text).toBe(422);
        expect(result.text).toContain("content_policy_violation");
        expect(calls).toEqual({ screen: 1, prompt: 1, image: 1, generated: 1 });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
        expect(tinybird.state.events).toHaveLength(1);
        expect(tinybird.state.events[0].isBilledUsage).toBe(false);
        // Nothing was cached: the same request runs again.
        expect((await generate(key, prompt)).status).toBe(422);
        expect(calls.generated).toBe(2);
    });

    it("serves an allowed image after checking both sides once", async () => {
        const { calls } = mockServices({ prompt: 0.5 });
        const result = await generate(key);
        expect(result.status, result.text).toBe(200);
        expect(calls).toEqual({ screen: 1, prompt: 1, image: 1, generated: 1 });
    });

    it("keeps a prompt our screen clears away from the hosted model", async () => {
        const { calls } = mockServices({ suspicious: false, prompt: 0.95 });
        const result = await generate(key);
        expect(result.status, result.text).toBe(200);
        expect(calls).toEqual({ screen: 1, prompt: 0, image: 1, generated: 1 });
    });

    it.each([
        [0.95, 400],
        [0.1, 200],
    ])(
        "lets the hosted model decide (%s) when our screen is down",
        async (prompt, status) => {
            const { calls } = mockServices({ down: "screen", prompt });
            const result = await generate(key);
            expect(result.status, result.text).toBe(status);
            expect(calls.prompt).toBe(1);
        },
    );

    it.each(["prompt", "image"] as const)(
        "serves nothing unchecked when the %s check is down",
        async (down) => {
            const { calls, direct, tinybird } = mockServices({ down });
            const result = await generate(key);
            expect(result.status, result.text).toBe(503);
            expect(result.text).toContain("safety_check_unavailable");
            expect(result.retryAfter).toBe("5");
            expect(calls.generated).toBe(down === "image" ? 1 : 0);
            expect(calls.prompt).toBe(down === "prompt" ? 2 : 1);
            expect(direct).toHaveLength(down === "prompt" ? 1 : 0);
            // Model health leaves these rows out by their code.
            if (down === "image")
                await vi.waitFor(() =>
                    expect(tinybird.state.events).toMatchObject([
                        { errorResponseCode: "safety_check_unavailable" },
                    ]),
                );
        },
    );

    it.each([
        [0.95, 400],
        [0.1, 200],
    ])(
        "asks Perplexity directly (%s) when the gateway fails twice",
        async (prompt, status) => {
            const { calls, direct, records } = mockServices({
                down: "gateway",
                prompt,
            });
            const result = await generate(key);
            expect(result.status, result.text).toBe(status);
            expect(calls.prompt).toBe(2);
            expect(direct).toHaveLength(1);
            expect(
                records.find(({ target }) => target === "prompt"),
            ).toMatchObject({
                decisionError:
                    "Decision model returned 500; Decision model returned 500",
            });
        },
    );

    it("records known fields only, and no request ID when allowed", async () => {
        const { records } = mockServices({ prompt: 0.1 });
        expect((await generate(key)).status).toBe(200);
        await vi.waitFor(() => expect(records).toHaveLength(2));
        for (const record of records) {
            expect(record).not.toHaveProperty("request_id");
            expect(record).not.toHaveProperty("echoed");
        }
    });

    it.each([
        ["/v1/images/generations", { prompt: "x" }],
        [
            "/v1/chat/completions",
            { messages: [{ role: "user", content: "x" }] },
        ],
    ])("checks nothing for a signed-out caller on %s", async (path, body) => {
        const { calls } = mockServices({ prompt: 0.95 });
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        expect(response.status, text).toBe(401);
        expect(calls).toEqual({ screen: 0, prompt: 0, image: 0, generated: 0 });
    });

    it("does not check the prompt again when a submitted job resumes", async () => {
        const { calls } = mockServices({ prompt: 0.95 });
        const ctx = createExecutionContext();
        const check = (providerJob?: object) =>
            refuseBannedPrompt(
                {
                    env,
                    executionCtx: ctx,
                    var: {
                        auth: { user: { id: userId } },
                        generationExecution: { providerJob },
                    },
                } as unknown as Parameters<typeof refuseBannedPrompt>[0],
                ["x"],
            );
        await expect(check()).rejects.toMatchObject({ status: 400 });
        expect(calls.screen).toBe(1);
        await check({ model: MODEL });
        expect(calls.screen).toBe(1);
        await waitOnExecutionContext(ctx);
    });

    it("only records scores in log mode, without the prompt", async () => {
        env.TERMS_FILTER_PROMPTS = "log";
        env.TERMS_FILTER_IMAGES = "log";
        const { records } = mockServices({ prompt: 0.95, image: true });
        const prompt = `private-${crypto.randomUUID()}`;
        const result = await generate(key, prompt);
        expect(result.status, result.text).toBe(200);
        await vi.waitFor(() => expect(records).toHaveLength(2));
        for (const target of ["prompt", "image"])
            expect(records).toContainEqual(
                expect.objectContaining({
                    target,
                    mode: "log",
                    model: MODEL,
                    blocked: ["sexual"],
                }),
            );
        // Nothing was refused, so nothing is traceable.
        for (const record of records)
            expect(record).not.toHaveProperty("request_id");
        expect(records.find(({ scores }) => scores)?.scores).toMatchObject({
            sexual: 0.95,
        });
        expect(JSON.stringify(records)).not.toContain(prompt);
    });

    it("switches images on without prompts", async () => {
        env.TERMS_FILTER_PROMPTS = undefined;
        const { calls } = mockServices({ prompt: 0.95, image: true });
        expect((await generate(key)).status).toBe(422);
        expect(calls).toEqual({ screen: 0, prompt: 0, image: 1, generated: 1 });
    });

    it("checks and refuses nothing on a mistyped setting, but records it", async () => {
        env.TERMS_FILTER_PROMPTS = "Block";
        env.TERMS_FILTER_IMAGES = "of";
        const { calls, records } = mockServices({ prompt: 0.95, image: true });
        expect((await generate(key)).status).toBe(200);
        expect(calls).toEqual({ screen: 0, prompt: 0, image: 0, generated: 1 });
        await vi.waitFor(() =>
            expect(records.map(({ mode }) => mode)).toEqual(["Block", "of"]),
        );
        for (const { error } of records)
            expect(error).toBe("Invalid setting, not checked");
    });

    it("leaves the legacy API and the off mode alone", async () => {
        const { calls, records } = mockServices({ prompt: 0.95, image: true });
        const legacy = await createTestApiKey({ userId });
        await env.DB.prepare("UPDATE apikey SET id = ? WHERE id = ?")
            .bind(LEGACY_IMAGE_KEY, legacy.id)
            .run();
        expect((await generate(legacy.key)).status).toBe(200);
        env.TERMS_FILTER_PROMPTS = undefined;
        env.TERMS_FILTER_IMAGES = undefined;
        expect((await generate(key)).status).toBe(200);
        expect(calls).toEqual({ screen: 0, prompt: 0, image: 0, generated: 2 });
        expect(records).toEqual([]);
    });
});
