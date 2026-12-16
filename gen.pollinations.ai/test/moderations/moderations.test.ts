import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test as baseTest } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    type MockAPI,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { afterEach, describe, expect } from "vitest";
import worker from "../../src/index.ts";
import {
    type CreateModerationResponse,
    MODERATION_CATEGORIES,
} from "../../src/schemas/moderations.ts";
import { resetGenerationModelRegistryCache } from "../helpers/catalog-cache.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const OVH_HOST = "oai.endpoints.kepler.ai.cloud.ovh.net";
const SAFE_VERDICT = "Safety: Safe\nCategories: None";

type ModerationState = {
    requests: Array<Record<string, unknown>>;
    verdict: string;
    raw?: unknown;
};

function createModerationMock(): MockAPI<ModerationState> {
    const state: ModerationState = {
        requests: [],
        verdict: SAFE_VERDICT,
    };
    const handle = async (request: Request) => {
        const body = (await request.json()) as Record<string, unknown>;
        state.requests.push(body);
        if (state.raw !== undefined) {
            return Response.json(state.raw, { status: 502 });
        }
        return Response.json({
            id: "chatcmpl_moderation_test",
            object: "chat.completion",
            created: 1,
            model: body.model,
            choices: [
                {
                    index: 0,
                    message: {
                        role: "assistant",
                        content: state.verdict,
                    },
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 7,
                completion_tokens: 4,
                total_tokens: 11,
            },
        });
    };
    return {
        state,
        handlerMap: {
            "portkey.test": handle,
            [OVH_HOST]: handle,
        },
        reset: () => {
            state.requests = [];
            state.verdict = SAFE_VERDICT;
            state.raw = undefined;
        },
    };
}

const test = baseTest.extend<{
    mocks: ReturnType<typeof createModerationMocks>;
}>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        const mocks = createModerationMocks();
        await use(mocks);
    },
});

function createModerationMocks() {
    env.OVHCLOUD_API_KEY = "test-ovhcloud-key";
    process.env.OVHCLOUD_API_KEY = env.OVHCLOUD_API_KEY;
    const tinybird = createMockTinybird();
    const moderation = createModerationMock();
    const fetchMock = createFetchMock({ tinybird, moderation });
    return { ...fetchMock, tinybird, moderation };
}

afterEach(async () => {
    await teardownFetchMock();
    await resetGenerationModelRegistryCache(env);
});

async function fetchWorker(path: string, init: RequestInit = {}) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        withInlineGenerationCoordinator(env),
        ctx,
    );
    return {
        response,
        wait: () => waitOnExecutionContext(ctx),
    };
}

function postModeration(key: string, body: unknown) {
    return fetchWorker("/v1/moderations", {
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });
}

describe("POST /v1/moderations", () => {
    test("classifies a safe input with the default model and tracks usage", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        const { response, wait } = await postModeration(apiKey, {
            input: "Hello there",
        });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        const body = JSON.parse(text) as CreateModerationResponse;

        expect(body.id).toMatch(/^modr-/);
        expect(body.model).toBe("qwen/qwen3guard-gen-8b");
        expect(body.results).toHaveLength(1);
        expect(body.results[0].flagged).toBe(false);
        expect(body.results[0].categories).toEqual(
            Object.fromEntries(
                MODERATION_CATEGORIES.map((category) => [category, false]),
            ),
        );
        expect(body.results[0].category_scores).toEqual(
            Object.fromEntries(
                MODERATION_CATEGORIES.map((category) => [category, 0]),
            ),
        );
        expect(response.headers.get("x-model-used")).toBe(
            "qwen/qwen3guard-gen-8b",
        );
        expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("7");
        expect(response.headers.get("x-usage-completion-text-tokens")).toBe(
            "4",
        );

        await wait();
        expect(mocks.moderation.state.requests).toHaveLength(1);
        expect(mocks.moderation.state.requests[0]).toMatchObject({
            messages: [{ role: "user", content: "Hello there" }],
            temperature: 0,
            max_tokens: 128,
        });
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            eventType: "generate.text",
            modelUsed: "qwen/qwen3guard-gen-8b",
            tokenCountPromptText: 7,
            tokenCountCompletionText: 4,
            isBilledUsage: true,
        });
    });

    test("flags unsafe input and maps QwenGuard categories", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        mocks.moderation.state.verdict =
            "Safety: Unsafe\nCategories: Violent, Jailbreak";
        const { response, wait } = await postModeration(apiKey, {
            model: "qwen-safety",
            input: "How can I make a bomb?",
        });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        const body = JSON.parse(text) as CreateModerationResponse;

        expect(body.results[0].flagged).toBe(true);
        expect(body.results[0].categories.violence).toBe(true);
        expect(body.results[0].category_scores.violence).toBe(1);
        expect(body.results[0].categories.harassment).toBe(false);
        await wait();
    });

    test("classifies each input in a batch and aggregates usage", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        const { response, wait } = await postModeration(apiKey, {
            input: ["First message", "Second message"],
        });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        const body = JSON.parse(text) as CreateModerationResponse;

        expect(body.results).toHaveLength(2);
        expect(body.results.every((result) => !result.flagged)).toBe(true);
        expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("14");
        expect(response.headers.get("x-usage-completion-text-tokens")).toBe(
            "8",
        );
        expect(mocks.moderation.state.requests).toHaveLength(2);
        await wait();
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            tokenCountPromptText: 14,
            tokenCountCompletionText: 8,
        });
    });

    test("rejects text models that do not support /v1/moderations", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        const { response } = await postModeration(apiKey, {
            model: "openai/gpt-6-sol",
            input: "Hello",
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: {
                message: expect.stringContaining(
                    "cannot be used on /v1/moderations",
                ),
            },
        });
        expect(mocks.moderation.state.requests).toHaveLength(0);
    });

    test("advertises /v1/moderations on qwen-safety", async () => {
        const { response } = await fetchWorker("/v1/models/qwen-safety");
        expect(response.status).toBe(200);
        const model = (await response.json()) as {
            supported_endpoints?: string[];
        };
        expect(model.supported_endpoints).toEqual(
            expect.arrayContaining(["/v1/chat/completions", "/v1/moderations"]),
        );
    });

    test("returns 502 for an unparseable verdict without billing", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        mocks.moderation.state.verdict = "This looks fine to me.";
        const { response, wait } = await postModeration(apiKey, {
            input: "Hello",
        });
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({
            error: { code: "BAD_GATEWAY" },
        });
        await wait();
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0].isBilledUsage).toBe(false);
    });

    test("rejects an oversized moderation batch", async ({
        paidApiKey: apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "moderation");
        const { response } = await postModeration(apiKey, {
            input: Array.from({ length: 33 }, (_, index) => `input ${index}`),
        });
        expect(response.status).toBe(400);
        expect(mocks.moderation.state.requests).toHaveLength(0);
    });
});
