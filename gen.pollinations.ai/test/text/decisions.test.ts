import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    QUEST_BACKUP_DAILY_CAP,
    recordQuestBackupSpend,
} from "@shared/billing/quest-backup-budget.ts";
import {
    test as baseTest,
    createTestApiKey,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, expect } from "vitest";
import worker from "../../src/index.ts";
import { TEXT_BALANCE_NOTICE_ENABLED } from "../../src/middleware/text-balance-notice.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const DECISIONS_HOST = "openrouter.ai";

const answers = {
    overdue: { type: "noul", noul: 0.96 },
    action: {
        type: "choice",
        choice: "remind",
        probabilities: { wait: 0.01, remind: 0.79, escalate: 0.2 },
        confidence: 0.69,
    },
};

const questions = {
    overdue: { type: "noul", instructions: "Is this invoice overdue?" },
    action: {
        type: "choice",
        instructions: "What is the right next step?",
        criteria: {
            wait: "Do nothing",
            remind: "Send a reminder",
            escalate: null,
        },
    },
};

type UpstreamState = {
    requests: Record<string, unknown>[];
    response?: Response;
    failModel?: string;
    failAzure?: boolean;
    vercelResponse?: Response;
};

function createDecisionsMock() {
    const state: UpstreamState = { requests: [] };
    const luna = async (request: Request) => {
        const host = new URL(request.url).hostname;
        state.requests.push({ host, body: await request.json() });
        if (state.failAzure && host === "myceli-prod-eastus-b.openai.azure.com")
            return new Response(null, { status: 503 });
        if (!state.response) throw new Error("Missing Luna Decisions fixture");
        return state.response.clone();
    };
    return {
        state,
        reset: () => {
            state.requests = [];
            state.response = undefined;
            state.failModel = undefined;
            state.failAzure = undefined;
            state.vercelResponse = undefined;
        },
        handlerMap: {
            "generativelanguage.googleapis.com": async (request: Request) => {
                const body = (await request.json()) as { model: string };
                state.requests.push({
                    pathname: new URL(request.url).pathname,
                    body,
                });
                if (state.failModel === body.model)
                    return new Response(null, { status: 503 });
                return Response.json({
                    answers,
                    usage: {
                        total_input_tokens: 452,
                        total_output_tokens: 0,
                        total_tokens: 452,
                    },
                });
            },
            "myceli-prod-eastus-b.openai.azure.com": luna,
            "api.openai.com": luna,
            "decision.vllm-sr.ai": async (request: Request) => {
                state.requests.push({
                    pathname: new URL(request.url).pathname,
                    authorization: request.headers.get("authorization"),
                    body: await request.json(),
                });
                if (state.response) return state.response.clone();
                return Response.json({
                    model: "vllm-sr/d3",
                    answers,
                    usage: { input_tokens: 452, output_tokens: 0 },
                });
            },
            "ai-gateway.vercel.sh": async (request: Request) => {
                const body = (await request.json()) as { model: string };
                state.requests.push({
                    pathname: new URL(request.url).pathname,
                    authorization: request.headers.get("authorization"),
                    body,
                });
                if (state.vercelResponse) return state.vercelResponse.clone();
                if (state.response && body.model === "typesafe-ai/jev-1.14.0")
                    return state.response.clone();
                return Response.json({
                    model: body.model,
                    answers,
                    usage: {
                        input_tokens: 452,
                        output_tokens:
                            body.model === "typesafe-ai/jev-1.14.0" ? 73 : 0,
                    },
                });
            },
            [DECISIONS_HOST]: async (request: Request) => {
                const body = (await request.json()) as { model: string };
                state.requests.push({
                    pathname: new URL(request.url).pathname,
                    authorization: request.headers.get("authorization"),
                    body,
                });
                if (body.model === state.failModel) {
                    return Response.json(
                        { error: { message: "Upstream unavailable" } },
                        { status: 503 },
                    );
                }
                if (state.response) return state.response.clone();
                return Response.json({
                    model: "typesafe/jev-1.14-20260917",
                    answers,
                    usage: {
                        input_tokens: 452,
                        output_tokens: 73,
                        cost: 0.000019,
                    },
                    id: "gen-dec-upstream",
                    provider: "TypeSafe",
                });
            },
        },
    };
}

const test = baseTest.extend<{
    mocks: {
        tinybird: ReturnType<typeof createMockTinybird>;
        decisions: ReturnType<typeof createDecisionsMock>;
    };
}>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        env.OPENROUTER_API_KEY = "openrouter-test-key";
        env.OPENAI_API_KEY = "openai-test-key";
        env.AZURE_MYCELI_PROD_API_KEY = "azure-test-key";
        env.AI_GATEWAY_API_KEY = "vercel-test-key";
        env.GEMINI_API_KEY = "gemini-test-key";
        env.D3_KEY = "d3-test-key";
        const tinybird = createMockTinybird();
        const decisions = createDecisionsMock();
        const fetchMock = createFetchMock({ tinybird, decisions });
        await fetchMock.enable("tinybird", "decisions");
        await use({ tinybird, decisions });
    },
});

beforeEach(async () => {
    await env.KV.put(
        "model-stats-v3",
        JSON.stringify({
            value: {
                data: [{ model: "typesafe/jev-1.14", avg_cost_usd: 0.001 }],
            },
            ttl: 3600,
        }),
    );
});

afterEach(async () => {
    await teardownFetchMock();
});

async function fetchWorker(path: string, init: RequestInit) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        withInlineGenerationCoordinator(env),
        ctx,
    );
    return { response, wait: () => waitOnExecutionContext(ctx) };
}

function post(path: string, key: string, body: unknown) {
    return fetchWorker(path, {
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });
}

test.for(["baseten/bison-1", "baseten/groundhog-1"])(
    "forwards %s image state as a Vercel Decisions image",
    async (model, { paidApiKey, mocks }) => {
        const imageUrl = "data:image/png;base64,aW1hZ2U=";
        mocks.decisions.state.vercelResponse = Response.json({
            model,
            answers: [
                { name: "overdue", type: "predicate", probability: 0.96 },
            ],
            usage: { input_tokens: 452, output_tokens: 1 },
        });
        const { response, wait } = await post("/alpha/decisions", paidApiKey, {
            model,
            state: [
                "Use the attached image.",
                { type: "image_url", image_url: { url: imageUrl } },
            ],
            questions: { overdue: questions.overdue },
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            model,
            answers: { overdue: answers.overdue },
        });
        await wait();
        expect(mocks.decisions.state.requests).toMatchObject([
            {
                pathname: "/v1/decisions",
                body: {
                    model,
                    providerOptions: { gateway: { only: ["baseten"] } },
                    input: [
                        {
                            role: "user",
                            content: [
                                {
                                    type: "input_text",
                                    text: "Use the attached image.",
                                },
                                { type: "input_image", image_url: imageUrl },
                            ],
                        },
                    ],
                    questions: [
                        {
                            name: "overdue",
                            type: "predicate",
                            instructions: questions.overdue.instructions,
                        },
                    ],
                },
            },
        ]);
    },
);

const heyGenListCost = (480 * 0.1477) / 1_000_000;

test.for(
    [
        { path: "/alpha/decisions", stream: false },
        { path: "/v1/systemone", stream: false },
        { path: "/v1/chat/completions", stream: false },
        { path: "/v1/chat/completions", stream: true },
    ].flatMap((route) => [
        { ...route, cost: 0.0000336, expectedCost: 0.0000336 * 1.055 },
        { ...route, cost: undefined, expectedCost: heyGenListCost },
        { ...route, cost: "0.0000336", expectedCost: heyGenListCost },
        { ...route, cost: -0.0000336, expectedCost: heyGenListCost },
    ]),
)(
    "bills HeyGen on $path (stream: $stream, receipt: $cost)",
    async ({ path, stream, cost, expectedCost }, { mocks }) => {
        const model = "heygen/heygen-decision-1";
        const upstreamModel = "heygen/heygen-decision-1-20261112";
        const expectedCharge = Number(expectedCost.toFixed(8));
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 10 },
        });
        const payload = { state: "The invoice needs a reminder.", questions };
        mocks.decisions.state.response = Response.json({
            model: upstreamModel,
            answers,
            usage: { input_tokens: 480, output_tokens: 0, cost },
        });
        const { response, wait } = await post(
            path,
            key,
            path === "/v1/chat/completions"
                ? {
                      model,
                      stream,
                      messages: [
                          { role: "user", content: JSON.stringify(payload) },
                      ],
                  }
                : { model, ...payload },
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain(`"model":"${model}"`);
        expect(body).not.toContain(upstreamModel);
        expect(body).not.toContain('"cost":');
        expect(mocks.decisions.state.requests).toHaveLength(1);
        expect(mocks.decisions.state.requests[0]).toMatchObject({
            pathname: "/api/alpha/decisions",
            body: {
                model,
                provider: { only: ["heygen"], allow_fallbacks: false },
            },
        });
        await wait();
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            modelUsed: model,
            modelProviderUsed: "openrouter",
            tokenCountPromptText: 480,
            totalPrice: expectedCharge,
            isBilledUsage: true,
        });
        expect(mocks.tinybird.state.events[0].totalCost).toBeCloseTo(
            expectedCost,
            12,
        );
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(10 - balance.packBalance).toBeCloseTo(expectedCharge, 10);
    },
);

test("answers a decision, forwards the native body, and bills input tokens", async ({
    paidApiKey: apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        model: "typesafe/jev-1.14",
        state: "Invoice issued 2026-08-01, net-30. Today is 2026-09-19.",
        questions,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
        id: expect.stringMatching(/^dec-/),
        // Our canonical id, not the provider's dated build.
        model: "typesafe/jev-1.14",
        provider: "TypeSafe",
        answers,
        usage: { input_tokens: 452, output_tokens: 73 },
    });
    // The upstream's own cost must not reach the caller.
    expect(body.usage).not.toHaveProperty("cost");

    expect(mocks.decisions.state.requests).toHaveLength(1);
    expect(mocks.decisions.state.requests[0]).toMatchObject({
        pathname: "/typesafe/v1/systemone",
        authorization: "Bearer vercel-test-key",
        // Forwarded untouched, under the upstream's pinned model id.
        body: {
            model: "typesafe-ai/jev-1.14.0",
            providerOptions: {
                gateway: { only: ["typesafe-ai"] },
                typesafe: { longContext: true },
            },
            state: "Invoice issued 2026-08-01, net-30. Today is 2026-09-19.",
            questions,
        },
    });

    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        responseStatus: 200,
        modelRequested: "typesafe/jev-1.14",
        tokenCountPromptText: 452,
        tokenCountCompletionText: 73,
        isBilledUsage: true,
    });
});

test("answers the same decision on TypeSafe's /v1/systemone path", async ({
    paidApiKey: apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/v1/systemone", apiKey, {
        model: "typesafe/jev-1.14",
        state: "Invoice issued 2026-08-01, net-30. Today is 2026-09-19.",
        questions,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        model: "typesafe/jev-1.14",
        provider: "TypeSafe",
        answers,
        usage: { input_tokens: 452, output_tokens: 73 },
    });
    expect(mocks.decisions.state.requests).toHaveLength(1);
    expect(mocks.decisions.state.requests[0]).toMatchObject({
        pathname: "/typesafe/v1/systemone",
        body: { model: "typesafe-ai/jev-1.14.0", questions },
    });

    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        requestPath: "/v1/systemone",
        responseStatus: 200,
        modelRequested: "typesafe/jev-1.14",
        isBilledUsage: true,
    });
});

test("routes Kev 4B under its own id and publisher", async ({ mocks }) => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 1 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "jaredpalmer/kev-4b",
        state: "Disk at 93%.",
        questions: { act: { type: "noul", instructions: "Act now?" } },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        model: "jaredpalmer/kev-4b",
        provider: "Jared Palmer",
    });
    expect(mocks.decisions.state.requests[0]).toMatchObject({
        pathname: "/api/alpha/decisions",
        body: { model: "jaredpalmer/kev-4b" },
    });
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        eventType: "generate.text",
        responseStatus: 200,
        modelRequested: "jaredpalmer/kev-4b",
        modelProviderUsed: "openrouter",
        tokenCountPromptText: 452,
        tokenCountCompletionText: 73,
        isBilledUsage: true,
    });
    expect(event.totalCost).toBeCloseTo((452 * 0.042 * 1.055) / 1_000_000, 12);
    expect(event.totalPrice).toBe(0.00002003);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0.99997997,
    });
});

test.for([false, true])(
    "bills Gemini Decision 1 at the direct price (fallback %s)",
    async (fallback, { mocks }) => {
        if (fallback) mocks.decisions.state.failModel = "gemini-decision-1";
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 1, packBalance: 1 },
        });
        mocks.decisions.state.response = Response.json({
            id: "dec-gemini-1",
            model: "google/gemini-decision-1",
            provider: "Google",
            answers: {
                act: { type: "noul", noul: 0.95 },
            },
            usage: { input_tokens: 452, output_tokens: 0 },
        });
        const { response, wait } = await post("/alpha/decisions", key, {
            model: "google/gemini-decision-1",
            state: "Disk at 93%.",
            questions: { act: { type: "noul", instructions: "Act now?" } },
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            model: "google/gemini-decision-1",
            provider: "Google",
        });
        expect(mocks.decisions.state.requests[0]).toMatchObject({
            pathname: "/v1beta/decisions",
            body: { model: "gemini-decision-1", input: "Disk at 93%." },
        });
        await wait();
        expect(mocks.decisions.state.requests).toHaveLength(fallback ? 2 : 1);
        if (fallback)
            expect(mocks.decisions.state.requests[1]).toMatchObject({
                pathname: "/api/alpha/decisions",
                body: { provider: { only: ["google-ai-studio"] } },
            });
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        const [event] = billed;
        expect(event).toMatchObject({
            eventType: "generate.text",
            responseStatus: 200,
            modelRequested: "google/gemini-decision-1",
            modelProviderUsed: fallback ? "openrouter" : "google",
            tokenCountPromptText: 452,
            tokenCountCompletionText: 0,
            isBilledUsage: true,
        });
        expect(event.totalCost).toBeCloseTo(
            (452 * 0.1 * (fallback ? 1.055 : 1)) / 1_000_000,
            12,
        );
        expect(event.totalPrice).toBe(0.0000452);
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: 1,
            packBalance: 0.9999548,
        });
    },
);

test("routes Span-01 Lite under its own id and bills nothing", async ({
    mocks,
}) => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 0 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "respan/span-01-lite",
        state: "Disk at 93%.",
        questions: { act: { type: "noul", instructions: "Act now?" } },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        model: "respan/span-01-lite",
        provider: "Respan",
    });
    expect(mocks.decisions.state.requests[0]).toMatchObject({
        pathname: "/api/alpha/decisions",
        body: { model: "respan/span-01-lite" },
    });
    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        responseStatus: 200,
        modelRequested: "respan/span-01-lite",
        modelProviderUsed: "openrouter",
        totalCost: 0,
        totalPrice: 0,
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

for (const path of ["/alpha/decisions", "/v1/systemone"]) {
    test(`D3 accepts quest credit without charging on ${path}`, async ({
        mocks,
    }) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 1, packBalance: 0 },
        });
        const state = { invoice: { daysOverdue: 3 } };
        const { response, wait } = await post(path, key, {
            model: "vllm-sr/d3",
            state,
            questions,
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            model: "vllm-sr/d3",
            provider: "vLLM Semantic Router",
            answers,
            usage: { input_tokens: 452, output_tokens: 0 },
        });
        expect(mocks.decisions.state.requests).toEqual([
            {
                pathname: "/v1/systemone",
                authorization: "Bearer d3-test-key",
                body: {
                    model: "vllm-sr/d3",
                    state: JSON.stringify(state),
                    questions,
                },
            },
        ]);
        await wait();
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            eventType: "generate.text",
            responseStatus: 200,
            modelRequested: "vllm-sr/d3",
            modelProviderUsed: "vllm-sr",
            tokenCountPromptText: 452,
            tokenCountCompletionText: 0,
            totalCost: 0,
            totalPrice: 0,
        });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: 1,
            packBalance: 0,
        });
    });
}

for (const path of ["/v1/responses", "/v1/messages"]) {
    test(`D3 uses the shared Chat adapter on ${path}`, async ({
        apiKey,
        mocks,
    }) => {
        const content = JSON.stringify({ state: "Disk at 93%.", questions });
        const request =
            path === "/v1/responses"
                ? { model: "vllm-sr/d3", input: content }
                : {
                      model: "vllm-sr/d3",
                      max_tokens: 64,
                      messages: [{ role: "user", content }],
                  };
        const { response, wait } = await post(path, apiKey, request);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
            output?: { content: { text: string }[] }[];
            content?: { text: string }[];
            usage: { input_tokens: number; output_tokens: number };
        };
        const text =
            body.output?.[0].content[0].text ?? body.content?.[0].text ?? "";
        expect(JSON.parse(text)).toEqual(answers);
        expect(body.usage).toMatchObject({
            input_tokens: 452,
            output_tokens: 0,
        });
        await wait();
        expect(mocks.decisions.state.requests).toHaveLength(1);
        expect(mocks.decisions.state.requests[0]).toMatchObject({
            pathname: "/v1/systemone",
            body: { model: "vllm-sr/d3", state: "Disk at 93%.", questions },
        });
    });
}

test("D3 rejects malformed questions before calling upstream", async ({
    mocks,
}) => {
    const { key } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 0 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "vllm-sr/d3",
        state: "Invoice overdue",
        questions: { action: { type: "unknown" } },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("questions");
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

test("resolves the Liquid d1 alias to d1.2 and bills input tokens", async ({
    mocks,
}) => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 1 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "liquid/d1",
        state: "Disk at 93%.",
        questions: { act: { type: "noul", instructions: "Act now?" } },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        model: "liquid/d1.2",
        provider: "Liquid AI",
    });
    expect(mocks.decisions.state.requests[0]).toMatchObject({
        pathname: "/typesafe/v1/systemone",
        body: { model: "liquid/d1.2" },
    });
    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        eventType: "generate.text",
        responseStatus: 200,
        modelRequested: "liquid/d1",
        resolvedModelRequested: "liquid/d1.2",
        modelProviderUsed: "vercel",
        tokenCountPromptText: 452,
        tokenCountCompletionText: 0,
        isBilledUsage: true,
    });
    expect(event.totalCost).toBeCloseTo((452 * 0.02) / 1_000_000, 12);
    const { tierBalance, packBalance } = await getUserBalance(
        drizzle(env.DB),
        userId,
    );
    expect(tierBalance).toBe(0);
    expect(packBalance).toBeCloseTo(1 - (452 * 0.02) / 1_000_000, 7);
});

test("falls back native D1 decisions and records OpenRouter cost with the public quote", async ({
    mocks,
}) => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 1 },
        allowedModels: ["liquid/d1"],
    });
    mocks.decisions.state.vercelResponse = Response.json(
        { error: { message: "Upstream unavailable" } },
        { status: 503 },
    );
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "liquid/d1",
        state: "Fictional weather: heavy rain tomorrow.",
        questions,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe("liquid/d1.2:openrouter");
    expect(response.headers.get("x-fallback-target")).toBe("config.targets[1]");
    await expect(response.json()).resolves.toMatchObject({
        model: "liquid/d1.2",
        provider: "Liquid AI",
        answers,
        usage: { input_tokens: 452, output_tokens: 73 },
    });
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(2);
    expect(mocks.decisions.state.requests[1]).toMatchObject({
        pathname: "/api/alpha/decisions",
        authorization: "Bearer openrouter-test-key",
        body: { model: "liquid/d1.2" },
    });
    const events = mocks.tinybird.state.events;
    expect(events.filter((event) => event.isBilledUsage)).toHaveLength(1);
    const billed = events.find((event) => event.isBilledUsage);
    expect(billed).toMatchObject({
        modelRequested: "liquid/d1",
        resolvedModelRequested: "liquid/d1.2",
        modelUsed: "liquid/d1.2:openrouter",
        modelProviderUsed: "openrouter",
        isFinal: true,
    });
    expect(billed?.totalCost).toBeCloseTo((452 * 0.02 * 1.055) / 1_000_000, 12);
    expect(billed?.totalPrice).toBeCloseTo((452 * 0.02) / 1_000_000, 8);
    expect(events).toContainEqual(
        expect.objectContaining({
            modelUsed: "liquid/d1.2",
            modelProviderUsed: "vercel",
            isBilledUsage: false,
            isFinal: false,
        }),
    );
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.tierBalance).toBe(0);
    expect(balance.packBalance).toBeCloseTo(1 - (billed?.totalPrice ?? 0), 8);
});

for (const packBalance of [0, 1]) {
    test(`caller decision fallback checks paid credit with pack balance ${packBalance}`, async ({
        mocks,
    }) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 1, packBalance },
        });
        mocks.decisions.state.failModel = "respan/span-01-lite";
        const model = "respan/span-01-lite,typesafe/jev-1.14";
        const { response, wait } = await post("/alpha/decisions", key, {
            model,
            state: "Disk at 93%.",
            questions: { act: { type: "noul", instructions: "Act now?" } },
        });

        // Without paid credit the paid-only choice is skipped, so the failure
        // of the model that ran answers.
        expect(response.status).toBe(packBalance ? 200 : 503);
        if (packBalance) {
            expect(response.headers.get("x-model-used")).toBe(
                "typesafe/jev-1.14",
            );
            expect(response.headers.get("x-fallback-target")).toBe(
                "config.targets[1]",
            );
            await expect(response.json()).resolves.toMatchObject({
                model: "typesafe/jev-1.14",
                provider: "TypeSafe",
            });
        } else {
            await response.text();
        }

        await wait();
        expect(
            mocks.decisions.state.requests.map((request) => request.body),
        ).toEqual(
            (packBalance
                ? ["respan/span-01-lite", "typesafe-ai/jev-1.14.0"]
                : ["respan/span-01-lite"]
            ).map((model) => expect.objectContaining({ model })),
        );
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(packBalance ? 1 : 0);
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(balance.tierBalance).toBe(1);
        if (packBalance) {
            expect(billed[0]).toMatchObject({
                modelRequested: model,
                modelUsed: "typesafe/jev-1.14",
                modelProviderUsed: "vercel",
            });
            expect(billed[0].totalPrice).toBeGreaterThan(0);
            expect(balance.packBalance).toBeCloseTo(
                packBalance - billed[0].totalPrice,
                8,
            );
        } else {
            expect(balance.packBalance).toBe(0);
        }
    });
}

test("rejects Quest-only Liquid D1 calls before reaching the provider", async ({
    apiKey,
    mocks,
}) => {
    const payload = {
        state: "Fictional weather: heavy rain tomorrow.",
        questions: { rain: { type: "noul", instructions: "Will it rain?" } },
    };
    for (const [path, body] of [
        ["/alpha/decisions", { model: "liquid/d1", ...payload }],
        [
            "/v1/chat/completions",
            {
                model: "liquid/d1",
                messages: [{ role: "user", content: JSON.stringify(payload) }],
            },
        ],
    ] as const) {
        const { response, wait } = await post(path, apiKey, body);
        const showsNotice =
            path === "/v1/chat/completions" && TEXT_BALANCE_NOTICE_ENABLED;
        expect(response.status).toBe(showsNotice ? 200 : 402);
        if (showsNotice) {
            const notice = (await response.json()) as {
                choices: { message: { content: string } }[];
                usage: { total_tokens: number };
            };
            expect(notice.choices[0].message.content).toMatch(
                /This model uses the paid balance only/,
            );
            expect(notice.usage.total_tokens).toBe(0);
            expect(response.headers.get("cache-control")).toBe(
                "private, no-store",
            );
        }
        await wait();
    }
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

test("defaults to jev and accepts the alias", async ({
    paidApiKey: apiKey,
    mocks,
}) => {
    const withoutModel = await post("/alpha/decisions", apiKey, {
        state: "Disk at 91%.",
        questions: { act: { type: "noul", instructions: "Act now?" } },
    });
    expect(withoutModel.response.status).toBe(200);
    await expect(withoutModel.response.json()).resolves.toMatchObject({
        model: "typesafe/jev-1.14",
    });
    await withoutModel.wait();

    const viaAlias = await post("/alpha/decisions", apiKey, {
        model: "jev",
        state: "Disk at 92%.",
        questions: { act: { type: "noul", instructions: "Act now?" } },
    });
    expect(viaAlias.response.status).toBe(200);
    await expect(viaAlias.response.json()).resolves.toMatchObject({
        model: "typesafe/jev-1.14",
    });
    await viaAlias.wait();

    expect(mocks.decisions.state.requests).toHaveLength(2);
});

test("a decision key reaches Jev by its canonical ID and every alias", async ({
    mocks,
}) => {
    const { key } = await createTestApiKey({
        allowedModels: ["decision"],
        user: { tierBalance: 100, packBalance: 1 },
    });

    for (const model of [
        "typesafe/jev-1.14",
        "typesafe/jev-1.13",
        "typesafe/jev",
        "jev",
    ]) {
        const { response, wait } = await post("/alpha/decisions", key, {
            model,
            state: `Request through ${model}`,
            questions,
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            model: "typesafe/jev-1.14",
        });
        await wait();
    }
    expect(mocks.decisions.state.requests).toHaveLength(4);
});

test("a text key needs decision on /alpha/decisions but still reaches Jev on chat", async ({
    mocks,
}) => {
    const { key, id } = await createTestApiKey({
        allowedModels: ["text"],
        user: { tierBalance: 100, packBalance: 1 },
    });

    const decision = await post("/alpha/decisions", key, {
        model: "jev",
        state: "Disk at 91%.",
        questions,
    });
    expect(decision.response.status).toBe(403);
    expect(await decision.response.text()).toContain(
        `/grant?id=${id}&category=decision&`,
    );
    await decision.wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);

    const chat = await post("/v1/chat/completions", key, {
        model: "jev",
        messages: [
            {
                role: "user",
                content: JSON.stringify({ state: "Disk at 91%.", questions }),
            },
        ],
    });
    expect(chat.response.status).toBe(200);
    const body = (await chat.response.json()) as {
        choices: { message: { content: string } }[];
    };
    expect(JSON.parse(body.choices[0].message.content)).toEqual(answers);
    await chat.wait();
    expect(mocks.decisions.state.requests).toHaveLength(1);
});

test("a text key keeps authorized decision alternatives on chat", async ({
    mocks,
}) => {
    const { key } = await createTestApiKey({
        allowedModels: ["text"],
        user: { tierBalance: 100, packBalance: 1 },
    });
    mocks.decisions.state.failModel = "respan/span-01-lite";
    const { response, wait } = await post("/v1/chat/completions", key, {
        model: "respan/span-01-lite,vllm-sr/d3",
        messages: [
            {
                role: "user",
                content: JSON.stringify({ state: "Disk at 91%.", questions }),
            },
        ],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe("vllm-sr/d3");
    expect(response.headers.get("x-fallback-target")).toBe("config.targets[1]");
    await response.json();
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(2);
});

test("the decision category holds exactly the models served at /alpha/decisions", async () => {
    type CatalogModel = {
        name: string;
        category: string;
        supported_endpoints?: string[];
    };
    const { key } = await createTestApiKey({
        allowedModels: ["decision"],
        user: { packBalance: 1 },
    });
    const catalog = await fetchWorker("/models", {});
    const models = (await catalog.response.json()) as CatalogModel[];
    await catalog.wait();
    const decisionModels = models.filter((model) =>
        model.supported_endpoints?.includes("/alpha/decisions"),
    );
    expect(decisionModels.length).toBeGreaterThan(0);
    for (const model of models) {
        expect(model.category === "decision", model.name).toBe(
            decisionModels.includes(model),
        );
    }

    const allowed = await fetchWorker("/models", {
        headers: { authorization: `Bearer ${key}` },
    });
    const allowedModels = (await allowed.response.json()) as CatalogModel[];
    await allowed.wait();
    expect(allowedModels.map(({ name }) => name).sort()).toEqual(
        decisionModels.map(({ name }) => name).sort(),
    );
});

test("rejects a malformed question before calling upstream", async ({
    apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        state: "Anything",
        // `instructions` is required on every question type.
        questions: { late: { type: "noul" } },
    });
    expect(response.status).toBe(400);
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

test("rejects an empty questions map", async ({ apiKey }) => {
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        state: "Anything",
        questions: {},
    });
    expect(response.status).toBe(400);
    await wait();
});

test("rejects choice criteria outside one to 255 options before upstream", async ({
    apiKey,
    mocks,
}) => {
    const tooMany = Object.fromEntries(
        Array.from({ length: 256 }, (_, index) => [`option${index}`, "x"]),
    );
    for (const criteria of [{}, tooMany]) {
        const { response, wait } = await post("/alpha/decisions", apiKey, {
            state: "Anything",
            questions: {
                pick: {
                    type: "choice",
                    instructions: "Pick one.",
                    criteria,
                },
            },
        });
        expect(response.status).toBe(400);
        await wait();
    }
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

test("rejects more than ten score levels before upstream", async ({
    apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        state: "Anything",
        questions: {
            rate: {
                type: "score",
                instructions: "Rate it.",
                criteria: Array.from(
                    { length: 11 },
                    (_, index) => `level ${index}`,
                ),
            },
        },
    });
    expect(response.status).toBe(400);
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

test("a chat model cannot be used on the decisions route", async ({
    apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        model: "openai/gpt-5-nano",
        state: "Anything",
        questions: { late: { type: "noul", instructions: "Late?" } },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("/alpha/decisions");
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

// The registry now pins jev to two endpoints, so the chat adapter that shipped
// first must keep working.
test("jev still answers on chat completions", async ({
    paidApiKey: apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/v1/chat/completions", apiKey, {
        model: "jev",
        messages: [
            {
                role: "user",
                content: JSON.stringify({ state: "Disk at 91%.", questions }),
            },
        ],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
        choices: { message: { content: string } }[];
    };
    expect(JSON.parse(body.choices[0].message.content)).toEqual(answers);
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(1);
});

for (const stream of [false, true]) {
    test(`Kev answers on chat completions with stream=${stream}`, async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        mocks.decisions.state.response = Response.json({
            model: "jaredpalmer/kev-4b-20260924",
            answers,
            usage: { input_tokens: 452, output_tokens: 73 },
        });
        const { response, wait } = await post("/v1/chat/completions", apiKey, {
            model: "jaredpalmer/kev-4b",
            stream,
            messages: [
                {
                    role: "user",
                    content: JSON.stringify({
                        state: `Disk at ${stream ? 94 : 93}%`,
                        questions,
                    }),
                },
            ],
        });
        expect(response.status).toBe(200);
        if (stream) {
            const events = (await response.text())
                .split("\n\n")
                .filter(Boolean)
                .map((event) => event.replace(/^data: /, ""));
            expect(events.at(-1)).toBe("[DONE]");
            const chunks = events
                .slice(0, -1)
                .map((event) => JSON.parse(event));
            expect(JSON.parse(chunks[0].choices[0].delta.content)).toEqual(
                answers,
            );
            expect(chunks.at(-1)?.usage).toMatchObject({
                prompt_tokens: 452,
                completion_tokens: 73,
            });
        } else {
            const body = (await response.json()) as {
                choices: { message: { content: string } }[];
            };
            expect(JSON.parse(body.choices[0].message.content)).toEqual(
                answers,
            );
        }
        await wait();
        expect(mocks.decisions.state.requests).toHaveLength(1);
        expect(mocks.decisions.state.requests[0]).toMatchObject({
            body: { model: "jaredpalmer/kev-4b" },
        });
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            modelRequested: "jaredpalmer/kev-4b",
            isBilledUsage: true,
        });
    });
}

test("rejects retired Snap 1.2 before calling upstream", async ({
    paidApiKey,
    mocks,
}) => {
    const model = "subquadratic/subq-snap-1.2";
    const state = "The invoice is overdue.";
    const decisions = await post("/alpha/decisions", paidApiKey, {
        model,
        state,
        questions,
    });
    const chat = await post("/v1/chat/completions", paidApiKey, {
        model,
        messages: [
            { role: "user", content: JSON.stringify({ state, questions }) },
        ],
    });

    for (const { response, wait } of [decisions, chat]) {
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("Invalid model or alias");
        await wait();
    }
    expect(mocks.decisions.state.requests).toHaveLength(0);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
});

test("jev is not offered on the plain text route", async ({
    apiKey,
    mocks,
}) => {
    const { response, wait } = await post("/text", apiKey, {
        model: "jev",
        messages: [{ role: "user", content: "{}" }],
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("/alpha/decisions");
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(0);
});

for (const { code, tierBalance, pollenBudget } of [
    { code: "INSUFFICIENT_BALANCE", tierBalance: 0, pollenBudget: 1 },
    { code: "KEY_BUDGET_EXHAUSTED", tierBalance: 100, pollenBudget: 0 },
]) {
    test(`returns JSON HTTP 402 for ${code}`, async ({ mocks }) => {
        const { key } = await createTestApiKey({
            user: { tierBalance, packBalance: 0 },
            pollenBudget,
        });
        const { response, wait } = await post("/alpha/decisions", key, {
            state: "Balance failure",
            questions,
        });
        expect(response.status).toBe(402);
        expect(response.headers.get("content-type")).toContain(
            "application/json",
        );
        await expect(response.json()).resolves.toMatchObject({
            error: { code },
        });
        await wait();
        expect(mocks.decisions.state.requests).toHaveLength(0);
        expect(
            mocks.tinybird.state.events.some((event) => event.isBilledUsage),
        ).toBe(false);
    });
}

test("returns an upstream HTTP 502 when Jev omits usage", async ({
    paidApiKey: apiKey,
    mocks,
}) => {
    mocks.decisions.state.response = Response.json({ answers });
    const { response, wait } = await post("/alpha/decisions", apiKey, {
        state: "Missing provider usage",
        questions,
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
        error: { code: "BAD_GATEWAY", details: { name: "UpstreamError" } },
    });
    await wait();
    expect(mocks.decisions.state.requests).toHaveLength(2);
    expect(
        mocks.decisions.state.requests.map(
            (request) => (request.body as { model: string }).model,
        ),
    ).toEqual(["typesafe-ai/jev-1.14.0", "typesafe/jev-1.14"]);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
});

for (const failAzure of [false, true]) {
    test(`bills native Luna Decisions cache reads and writes once (fallback=${failAzure})`, async ({
        paidApiKey,
        mocks,
    }) => {
        mocks.decisions.state.failAzure = failAzure;
        mocks.decisions.state.response = Response.json({
            model: "gpt-6-luna",
            answers: [
                { name: "overdue", type: "predicate", probability: 0.96 },
            ],
            usage: {
                input_tokens: 100,
                output_tokens: 0,
                input_tokens_details: {
                    cached_tokens: 20,
                    cache_write_tokens: 30,
                },
            },
        });
        const { response, wait } = await fetchWorker("/alpha/decisions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${paidApiKey}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "openai/gpt-6-luna-decisions",
                state: "Invoice overdue",
                questions: { overdue: questions.overdue },
            }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            usage: { input_tokens: 100, output_tokens: 0 },
            answers: { overdue: answers.overdue },
        });
        await wait();
        expect(mocks.decisions.state.requests.map(({ host }) => host)).toEqual(
            failAzure
                ? ["myceli-prod-eastus-b.openai.azure.com", "api.openai.com"]
                : ["myceli-prod-eastus-b.openai.azure.com"],
        );
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            tokenCountPromptText: 50,
            tokenCountPromptCached: 20,
            tokenCountPromptCacheWrite: 30,
            totalCost: 0.00000895,
            totalPrice: 0.00000671,
            isBilledUsage: true,
        });
    });
}

test("Luna Decisions tells a quest-only caller why its OpenAI fallback did not run", async ({
    mocks,
}) => {
    mocks.decisions.state.failAzure = true;
    // Today's Quest backup budget is spent.
    await recordQuestBackupSpend(drizzle(env.DB), QUEST_BACKUP_DAILY_CAP);
    const { key } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 0 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "openai/gpt-6-luna-decisions",
        state: "Invoice overdue",
        questions: { overdue: questions.overdue },
    });
    // Azure's own status stays.
    expect(response.status).toBe(503);
    const { error } = (await response.json()) as {
        error: { message: string; fixUrl: string };
    };
    expect(error.message).toContain("backup route needs paid credit");
    expect(error.fixUrl).toContain("/top-up");
    await wait();
    expect(mocks.decisions.state.requests.map(({ host }) => host)).toEqual([
        "myceli-prod-eastus-b.openai.azure.com",
    ]);
});

test("Luna Decisions runs its OpenAI fallback on Quest credit under the daily backup cap", async ({
    mocks,
}) => {
    mocks.decisions.state.failAzure = true;
    mocks.decisions.state.response = Response.json({
        model: "gpt-6-luna",
        answers: [{ name: "overdue", type: "predicate", probability: 0.96 }],
        usage: { input_tokens: 100, output_tokens: 0 },
    });
    const { key, userId } = await createTestApiKey({
        questPollenOnly: true,
        user: { tierBalance: 1, packBalance: 0 },
    });
    const { response, wait } = await post("/alpha/decisions", key, {
        model: "openai/gpt-6-luna-decisions",
        state: "Invoice overdue",
        questions: { overdue: questions.overdue },
    });
    expect(response.status).toBe(200);
    await wait();
    expect(mocks.decisions.state.requests.map(({ host }) => host)).toEqual([
        "myceli-prod-eastus-b.openai.azure.com",
        "api.openai.com",
    ]);
    const [billed] = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed.totalPrice).toBeGreaterThan(0);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.tierBalance).toBeCloseTo(1 - billed.totalPrice, 8);
    expect(balance.packBalance).toBe(0);
    // Today's cap counts what the backup cost us, not the caller's price.
    expect(billed.totalCost).not.toBe(billed.totalPrice);
    const spent = await env.DB.prepare(
        "SELECT amount FROM quest_backup_spend WHERE day = date('now')",
    ).first<{ amount: number }>();
    expect(spent?.amount).toBeCloseTo(billed.totalCost, 8);
});
