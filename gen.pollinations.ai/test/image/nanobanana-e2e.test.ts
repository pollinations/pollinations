import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test as baseTest } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import worker from "../../src/index.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const png1x1Base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
// 2x2 RGBA PNG with alpha values 0, 255, 128, 255.
const alphaPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGP4zwAE/xlA1P+G/0AAADlbCHlq5ubiAAAAAElFTkSuQmCC";
const alphaPngBytes = Buffer.from(alphaPngBase64, "base64");
const alphaPngAlphas = [0, 255, 128, 255];
const jpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

async function decodedPngAlphas(base64: string): Promise<number[]> {
    const bytes = Buffer.from(base64, "base64");
    const chunks: Uint8Array[] = [];
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    for (let offset = 8; offset < bytes.length; ) {
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString("ascii", offset + 4, offset + 8);
        const data = bytes.subarray(offset + 8, offset + 8 + length);
        if (type === "IHDR") {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
        } else if (type === "IDAT") {
            chunks.push(data);
        }
        offset += 12 + length;
    }
    if (bitDepth !== 8 || colorType !== 6) {
        throw new Error("Expected an 8-bit RGBA PNG fixture");
    }
    const compressed = new Uint8Array(
        chunks.reduce((total, chunk) => total + chunk.length, 0),
    );
    let cursor = 0;
    for (const chunk of chunks) {
        compressed.set(chunk, cursor);
        cursor += chunk.length;
    }
    const body = new Response(compressed).body;
    if (!body) throw new Error("Failed to read PNG image data");
    const stream = body.pipeThrough(new DecompressionStream("deflate"));
    const raw = new Uint8Array(await new Response(stream).arrayBuffer());
    const stride = width * 4;
    const alphas: number[] = [];
    for (let row = 0; row < height; row++) {
        const rowStart = row * (stride + 1);
        if (raw[rowStart] !== 0) {
            throw new Error("Fixture expects unfiltered PNG scanlines");
        }
        for (let col = 0; col < width; col++) {
            alphas.push(raw[rowStart + 1 + col * 4 + 3]);
        }
    }
    return alphas;
}

afterEach(async () => {
    await teardownFetchMock();
});

beforeEach(() => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
        "test-access-token",
    );
});

type VertexState = {
    requests: Array<{ url: string; body: Record<string, unknown> }>;
    usageMetadata: Record<string, unknown> | undefined;
    response: Record<string, unknown> | undefined;
    status: number;
};

type OpenRouterState = {
    requests: Array<{ url: string; body: Record<string, unknown> }>;
    usage: Record<string, unknown> | undefined;
};

function createNanobananaMocks() {
    const vertexState: VertexState = {
        requests: [],
        usageMetadata: undefined,
        response: undefined,
        status: 200,
    };
    const vercelState = {
        requests: [] as Array<{ url: string; body: Record<string, unknown> }>,
        status: 200,
        response: {} as Record<string, unknown>,
    };
    const openRouterState: OpenRouterState = {
        requests: [],
        usage: undefined,
    };
    const geminiState = {
        requests: [] as Array<{ url: string; body: Record<string, unknown> }>,
        status: 502,
        response: undefined as Record<string, unknown> | undefined,
    };
    return createFetchMock({
        tinybird: createMockTinybird(),
        gemini: {
            state: geminiState,
            handlerMap: {
                "generativelanguage.googleapis.com": async (
                    request: Request,
                ) => {
                    geminiState.requests.push({
                        url: request.url,
                        body: (await request.json()) as Record<string, unknown>,
                    });
                    return Response.json(
                        geminiState.response ?? {
                            error: { message: "Gemini API unavailable" },
                        },
                        { status: geminiState.status },
                    );
                },
            },
            reset: () => {
                geminiState.requests = [];
                geminiState.status = 502;
                geminiState.response = undefined;
            },
        },
        vercel: {
            state: vercelState,
            handlerMap: {
                "ai-gateway.vercel.sh": async (request: Request) => {
                    vercelState.requests.push({
                        url: request.url,
                        body: (await request.json()) as Record<string, unknown>,
                    });
                    return Response.json(vercelState.response, {
                        status: vercelState.status,
                    });
                },
            },
            reset: () => {
                vercelState.requests = [];
                vercelState.status = 200;
                vercelState.response = {};
            },
        },
        vertex: {
            state: vertexState,
            handlerMap: {
                "aiplatform.googleapis.com": async (request: Request) => {
                    vertexState.requests.push({
                        url: request.url,
                        body: (await request.json()) as Record<string, unknown>,
                    });
                    if (vertexState.status !== 200) {
                        return Response.json(
                            { error: { message: "Vertex unavailable" } },
                            { status: vertexState.status },
                        );
                    }
                    if (vertexState.response) {
                        return Response.json(vertexState.response);
                    }
                    return Response.json({
                        candidates: [
                            {
                                content: {
                                    parts: [
                                        {
                                            inlineData: {
                                                mimeType: "image/png",
                                                data: png1x1Base64,
                                            },
                                        },
                                    ],
                                },
                                finishReason: "STOP",
                            },
                        ],
                        usageMetadata: vertexState.usageMetadata,
                    });
                },
            },
            reset: () => {
                vertexState.requests = [];
                vertexState.usageMetadata = undefined;
                vertexState.response = undefined;
                vertexState.status = 200;
            },
        },
        openrouter: {
            state: openRouterState,
            handlerMap: {
                "openrouter.ai": async (request: Request) => {
                    openRouterState.requests.push({
                        url: request.url,
                        body: (await request.json()) as Record<string, unknown>,
                    });
                    return Response.json({
                        data: [
                            {
                                b64_json: png1x1Base64,
                                media_type: "image/png",
                            },
                        ],
                        usage: openRouterState.usage,
                    });
                },
            },
            reset: () => {
                openRouterState.requests = [];
                openRouterState.usage = undefined;
            },
        },
    });
}

const test = baseTest.extend<{
    mocks: ReturnType<typeof createNanobananaMocks>;
}>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        syncImageEnv(
            {
                GOOGLE_PROJECT_ID: "test-project",
                GEMINI_API_KEY: "gemini-test-key",
                OPENROUTER_API_KEY: "openrouter-test-key",
                AI_GATEWAY_API_KEY: "vercel-test-key",
            } as CloudflareBindings,
            [
                "GOOGLE_PROJECT_ID",
                "GEMINI_API_KEY",
                "OPENROUTER_API_KEY",
                "AI_GATEWAY_API_KEY",
            ],
        );
        const mocks = createNanobananaMocks();
        await use(mocks);
    },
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

test("nanobanana bills exact Vertex usage end-to-end", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    mocks.vertex.state.usageMetadata = {
        promptTokenCount: 11,
        candidatesTokenCount: 1290,
        totalTokenCount: 1301,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 11 }],
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
    };

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    const failureBody =
        response.status === 200 ? "" : await response.clone().text();
    expect(response.status, failureBody).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^image\//);
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-2.5-flash-image",
    );
    expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("11");
    expect(response.headers.get("x-usage-completion-image-tokens")).toBe(
        "1290",
    );
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.vertex.state.requests[0]).toMatchObject({
        body: {
            contents: [
                {
                    role: "user",
                    parts: [{ text: "red square" }],
                },
            ],
            generationConfig: {
                imageConfig: { aspectRatio: "1:1" },
                responseModalities: ["TEXT", "IMAGE"],
                seed: 42,
                temperature: 0.7,
                topP: 0.9,
            },
            safetySettings: expect.arrayContaining([
                {
                    category: "HARM_CATEGORY_HATE_SPEECH",
                    threshold: "BLOCK_ONLY_HIGH",
                },
            ]),
        },
    });
    expect(
        (
            mocks.vertex.state.requests[0].body.generationConfig as Record<
                string,
                unknown
            >
        ).maxOutputTokens,
    ).toBeUndefined();
    expect(mocks.vertex.state.requests[0].url).toContain(
        "models/gemini-2.5-flash-image:generateContent",
    );
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        eventType: "generate.image",
        modelRequested: "google/gemini-2.5-flash-image",
        tokenCountPromptText: 11,
        tokenCountCompletionImage: 1290,
        isBilledUsage: true,
    });
    const expectedCost = (11 * 0.3 + 1290 * 30) / 1_000_000;
    expect(event.totalCost).toBeCloseTo(expectedCost, 10);
    expect(event.totalPrice).toBe(Number(expectedCost.toFixed(8)));
});

test("nanobanana tries Vercel, then its proven OpenRouter Vertex route", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "vercel", "openrouter");
    mocks.vertex.state.status = 503;
    mocks.vercel.state.status = 503;
    mocks.openrouter.state.usage = {
        prompt_tokens: 11,
        completion_tokens: 1290,
        total_tokens: 1301,
        cost: 0.0387033,
        prompt_tokens_details: {},
        completion_tokens_details: {
            reasoning_tokens: 0,
            image_tokens: 1290,
        },
    };

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    await response.arrayBuffer();
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.vercel.state.requests).toHaveLength(1);
    expect(mocks.openrouter.state.requests).toHaveLength(1);
    expect(mocks.openrouter.state.requests[0]).toMatchObject({
        body: {
            model: "google/gemini-2.5-flash-image",
            provider: {
                only: ["google-vertex/global"],
                allow_fallbacks: false,
            },
        },
    });
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-2.5-flash-image:openrouter:vertex-global",
    );
    expect(mocks.tinybird.state.events).toHaveLength(3);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "google/gemini-2.5-flash-image",
        responseStatus: 503,
        isFinal: false,
    });
    expect(mocks.tinybird.state.events[1]).toMatchObject({
        modelUsed: "google/gemini-2.5-flash-image:vercel",
        responseStatus: 503,
        isFinal: false,
    });
    expect(mocks.tinybird.state.events[2]).toMatchObject({
        modelUsed: "google/gemini-2.5-flash-image:openrouter:vertex-global",
        fallbackUsed: true,
        isFinal: true,
        responseStatus: 200,
    });
});

test("nanobanana falls back when Vertex returns no image for a retryable reason", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    mocks.vertex.state.response = {
        candidates: [{ finishReason: "MAX_TOKENS" }],
    };
    mocks.openrouter.state.usage = {
        prompt_tokens: 11,
        completion_tokens: 1290,
        total_tokens: 1301,
        cost: 0.0387033,
        prompt_tokens_details: {},
        completion_tokens_details: {
            reasoning_tokens: 0,
            image_tokens: 1290,
        },
    };

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    await response.arrayBuffer();
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.openrouter.state.requests).toHaveLength(1);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-2.5-flash-image:openrouter:vertex-global",
    );
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        isFinal: false,
        errorMessage: "gemini_max_tokens",
    });
});

test("nanobanana does not fall back after a Vertex safety rejection", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    mocks.vertex.state.response = {
        candidates: [
            {
                finishReason: "SAFETY",
                safetyRatings: [
                    {
                        blocked: true,
                        category: "HARM_CATEGORY_DANGEROUS_CONTENT",
                    },
                ],
            },
        ],
    };

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toContain(
        "HARM_CATEGORY_DANGEROUS_CONTENT",
    );
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.openrouter.state.requests).toHaveLength(0);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 400,
        isFinal: true,
        errorResponseCode: "content_policy_violation",
        errorMessage: "gemini_safety",
    });
});

test("nanobanana rejects a response without usage metadata", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    mocks.vertex.state.usageMetadata = undefined;

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toContain(
        "invalid image billing usage",
    );
    await wait();
    expect(mocks.tinybird.state.events[0].errorMessage).toBe(
        "gemini_invalid_usage",
    );
});

test("nanobanana rejects usage that does not sum to its total", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    mocks.vertex.state.usageMetadata = {
        promptTokenCount: 11,
        candidatesTokenCount: 1290,
        totalTokenCount: 9999,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 11 }],
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
    };

    const { response, wait } = await fetchWorker(
        "/image/red%20square?model=google/gemini-2.5-flash-image&width=1024&height=1024&seed=42",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(502);
    await wait();
});

test("nanobanana-2 preserves 4K routing, reasoning, and exact billing", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex");
    mocks.vertex.state.usageMetadata = {
        promptTokenCount: 12,
        candidatesTokenCount: 2520,
        thoughtsTokenCount: 4,
        totalTokenCount: 2536,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 12 }],
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 2520 }],
    };

    const { response, wait } = await fetchWorker(
        "/image/black%20circle?model=google/gemini-3.1-flash-image&width=3840&height=2160&seed=42&reasoning=pro",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-3.1-flash-image",
    );
    expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("12");
    expect(response.headers.get("x-usage-completion-reasoning-tokens")).toBe(
        "4",
    );
    expect(response.headers.get("x-usage-completion-image-tokens")).toBe(
        "2520",
    );
    await response.arrayBuffer();
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.vertex.state.requests[0]).toMatchObject({
        body: {
            generationConfig: {
                imageConfig: { aspectRatio: "16:9", imageSize: "4K" },
                thinkingConfig: { thinkingLevel: "HIGH" },
            },
            safetySettings: expect.arrayContaining([
                {
                    category: "HARM_CATEGORY_HATE_SPEECH",
                    threshold: "BLOCK_ONLY_HIGH",
                },
            ]),
        },
    });
    expect(
        (
            mocks.vertex.state.requests[0].body.generationConfig as Record<
                string,
                unknown
            >
        ).maxOutputTokens,
    ).toBeUndefined();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        modelRequested: "google/gemini-3.1-flash-image",
        tokenCountPromptText: 12,
        tokenCountCompletionReasoning: 4,
        tokenCountCompletionImage: 2520,
    });
    const expectedCost = (12 * 0.5 + 4 * 3 + 2520 * 60) / 1_000_000;
    expect(event.totalCost).toBeCloseTo(expectedCost, 10);
    expect(event.totalPrice).toBe(Number(expectedCost.toFixed(8)));
});

test("nanobanana-2-lite preserves fixed 1K routing and exact billing", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex");
    mocks.vertex.state.usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 1120,
        thoughtsTokenCount: 4,
        totalTokenCount: 1134,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 10 }],
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
    };

    const { response, wait } = await fetchWorker(
        "/image/white%20triangle?model=nanobanana-lite&width=1920&height=1080&seed=42&reasoning=pro",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-3.1-flash-lite-image",
    );
    expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("10");
    expect(response.headers.get("x-usage-completion-reasoning-tokens")).toBe(
        "4",
    );
    expect(response.headers.get("x-usage-completion-image-tokens")).toBe(
        "1120",
    );
    await response.arrayBuffer();
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.vertex.state.requests[0]).toMatchObject({
        body: {
            generationConfig: {
                imageConfig: { aspectRatio: "16:9", imageSize: "1K" },
                thinkingConfig: { thinkingLevel: "HIGH" },
            },
        },
    });
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        modelRequested: "nanobanana-lite",
        tokenCountPromptText: 10,
        tokenCountCompletionReasoning: 4,
        tokenCountCompletionImage: 1120,
    });
    const expectedCost = (10 * 0.25 + 4 * 1.5 + 1120 * 30) / 1_000_000;
    expect(event.totalCost).toBeCloseTo(expectedCost, 10);
    expect(event.totalPrice).toBe(Number(expectedCost.toFixed(8)));
});

const bananaUsage = {
    promptTokenCount: 1130,
    cachedContentTokenCount: 504,
    candidatesTokenCount: 1688,
    thoughtsTokenCount: 4,
    totalTokenCount: 2822,
    promptTokensDetails: [
        { modality: "TEXT", tokenCount: 10 },
        { modality: "IMAGE", tokenCount: 1120 },
    ],
    cacheTokensDetails: [
        { modality: "TEXT", tokenCount: 4 },
        { modality: "IMAGE", tokenCount: 500 },
    ],
    candidatesTokensDetails: [
        { modality: "TEXT", tokenCount: 8 },
        { modality: "IMAGE", tokenCount: 1680 },
    ],
};
// Price equals the Vertex cost (multiplier 1).
const bananaPrice = (626 * 1.5 + 504 * 0.15 + 12 * 7.5 + 1680 * 30) / 1_000_000;
function vercelBananaResponse() {
    return {
        choices: [
            {
                finish_reason: "stop",
                message: {
                    images: [
                        {
                            image_url: {
                                url: `data:image/png;base64,${png1x1Base64}`,
                            },
                        },
                    ],
                    provider_metadata: {
                        google: {
                            usageMetadata: {
                                ...bananaUsage,
                                candidatesTokensDetails: [
                                    { modality: "IMAGE", tokenCount: 1680 },
                                ],
                            },
                        },
                    },
                },
            },
        ],
        usage: {
            prompt_tokens: 1130,
            completion_tokens: 1692,
            total_tokens: 2822,
            cost: 0.052185,
        },
    };
}

test("nano-banana-2.1 selects the final Vertex image and bills cached input once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "vercel", "openrouter");
    mocks.vertex.state.response = {
        candidates: [
            {
                content: {
                    parts: [
                        {
                            thought: true,
                            inlineData: {
                                mimeType: "image/png",
                                data: "intermediate-not-the-final-image",
                            },
                        },
                        {
                            inlineData: {
                                mimeType: "image/png",
                                data: png1x1Base64,
                            },
                        },
                    ],
                },
                finishReason: "STOP",
            },
        ],
        usageMetadata: bananaUsage,
    };
    const { response, wait } = await fetchWorker(
        "/image/green%20star?model=google/gemini-nano-banana-2.1&width=1920&height=1080&seed=42&reasoning=pro",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );
    expect(
        response.status,
        response.status === 200 ? "" : await response.clone().text(),
    ).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
        Buffer.from(png1x1Base64, "base64"),
    );
    expect(response.headers.get("x-usage-prompt-cached-tokens")).toBe("504");
    expect(response.headers.get("x-usage-prompt-image-tokens")).toBe("620");
    await wait();
    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.openrouter.state.requests).toHaveLength(0);
    expect(mocks.vercel.state.requests).toHaveLength(0);
    expect(mocks.vertex.state.requests[0].body.generationConfig).toEqual({
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
    });
    expect(mocks.vertex.state.requests[0].url).toContain(
        "/locations/global/publishers/google/models/gemini-nano-banana-2.1:generateContent",
    );
    const event = mocks.tinybird.state.events.find(
        (event) => event.isBilledUsage,
    );
    expect(event).toMatchObject({
        tokenCountPromptText: 6,
        tokenCountPromptImage: 620,
        tokenCountPromptCached: 504,
        tokenCountCompletionText: 8,
        tokenCountCompletionReasoning: 4,
        tokenCountCompletionImage: 1680,
    });
    expect(event?.totalCost).toBeCloseTo(bananaPrice, 10);
    expect(event?.totalPrice).toBeCloseTo(bananaPrice, 7);
});

test.for([429, 503])(
    "nano-banana-2.1 recovers Vertex %s through Vercel with exact cost and caller price",
    async (status, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "vertex", "vercel", "openrouter");
        mocks.vertex.state.status = status;
        mocks.vercel.state.response = vercelBananaResponse();
        const { response, wait } = await fetchWorker(
            `/image/backup%20star%20${status}?model=google/gemini-nano-banana-2.1&width=1920&height=1080`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(
            response.status,
            response.status === 200 ? "" : await response.clone().text(),
        ).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "google/gemini-nano-banana-2.1:vercel",
        );
        expect(response.headers.get("x-usage-completion-text-tokens")).toBe(
            "8",
        );
        // Preserve the actual gateway charge even when it exceeds the catalog rate.
        expect(response.headers.get("x-usage-provider-billable-units")).toBe(
            "0.052185",
        );
        expect(response.headers.get("x-usage-provider-unit-cost")).toBe("1");
        await response.arrayBuffer();
        await wait();
        expect(mocks.vertex.state.requests).toHaveLength(1);
        expect(mocks.vercel.state.requests).toHaveLength(1);
        expect(mocks.openrouter.state.requests).toHaveLength(0);
        expect(mocks.vercel.state.requests[0].body).toMatchObject({
            model: "google/gemini-nano-banana-2.1",
            providerOptions: {
                gateway: { only: ["google"] },
                google: {
                    imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
                },
            },
        });
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0].modelProviderUsed).toBe("vercel");
        expect(billed[0].totalCost).toBeCloseTo(0.052185, 10);
        expect(billed[0].totalPrice).toBeCloseTo(bananaPrice, 7);
    },
);

function vercelImageResponse(
    usage: Record<string, unknown>,
    google: Record<string, unknown>,
    imageBase64 = png1x1Base64,
    imageMimeType = "image/png",
) {
    return {
        choices: [
            {
                finish_reason: "stop",
                message: {
                    images: [
                        {
                            image_url: {
                                url: `data:${imageMimeType};base64,${imageBase64}`,
                            },
                        },
                    ],
                    provider_metadata: { google },
                },
            },
        ],
        usage,
    };
}

function geminiImageResponse(
    imageBase64 = alphaPngBase64,
    imageMimeType = "image/png",
) {
    return {
        candidates: [
            {
                content: {
                    parts: [
                        {
                            inlineData: {
                                mimeType: imageMimeType,
                                data: imageBase64,
                            },
                        },
                    ],
                },
                finishReason: "STOP",
            },
        ],
        usageMetadata: {
            promptTokenCount: 11,
            candidatesTokenCount: 1120,
            totalTokenCount: 1131,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 11 }],
            candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
        },
    };
}

function nanoBanana3VercelImageResponse(
    imageBase64 = alphaPngBase64,
    imageMimeType = "image/png",
) {
    return vercelImageResponse(
        nanoBanana3VertexUsage,
        { outputTokensByModality: { image: 1120 } },
        imageBase64,
        imageMimeType,
    );
}

type NanoBanana3TestParams = {
    transparent?: boolean;
    background?: "transparent";
    output_format?: "png";
};

function requestNanoBanana3(
    route: "GET" | "POST",
    params: NanoBanana3TestParams,
    paidApiKey: string,
) {
    const query = new URLSearchParams({
        model: "google/gemini-nano-banana-3",
        width: "1024",
        height: "1024",
        ...Object.fromEntries(
            Object.entries(params).map(([key, value]) => [key, String(value)]),
        ),
    });
    if (route === "POST") {
        return fetchWorker("/v1/images/generations", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body: JSON.stringify({
                model: "google/gemini-nano-banana-3",
                prompt: "alpha cutout",
                width: 1024,
                height: 1024,
                ...params,
            }),
        });
    }
    return fetchWorker(`/image/alpha%20cutout?${query}`, {
        headers: { authorization: `Bearer ${paidApiKey}` },
    });
}

async function expectAlphaPngResponse(
    response: Response,
    route: "GET" | "POST",
) {
    if (route === "GET") {
        expect(response.headers.get("content-type")).toBe("image/png");
        const bytes = Buffer.from(await response.arrayBuffer());
        expect(bytes).toEqual(alphaPngBytes);
        expect(await decodedPngAlphas(bytes.toString("base64"))).toEqual(
            alphaPngAlphas,
        );
        return;
    }
    const body = await response.json<{
        data: Array<{ b64_json?: string; media_type?: string }>;
    }>();
    expect(body.data[0]?.media_type).toBe("image/png");
    const bytes = Buffer.from(body.data[0]?.b64_json ?? "", "base64");
    expect(bytes).toEqual(alphaPngBytes);
    expect(await decodedPngAlphas(body.data[0]?.b64_json ?? "")).toEqual(
        alphaPngAlphas,
    );
}

const transparentRequests = [
    {
        label: "GET transparent=true",
        route: "GET" as const,
        params: { transparent: true },
    },
    {
        label: "GET background=transparent",
        route: "GET" as const,
        params: { background: "transparent" as const },
    },
    {
        label: "POST transparent=true",
        route: "POST" as const,
        params: { transparent: true },
    },
    {
        label: "POST background=transparent",
        route: "POST" as const,
        params: { background: "transparent" as const },
    },
];

test.for(transparentRequests)(
    "nano-banana-3 $label requests and preserves an RGBA PNG from the primary",
    async ({ route, params }, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.gemini.state.status = 200;
        mocks.gemini.state.response = geminiImageResponse();

        const { response, wait } = await requestNanoBanana3(
            route,
            params,
            paidApiKey,
        );
        expect(
            response.status,
            response.ok ? "" : await response.clone().text(),
        ).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "google/gemini-nano-banana-3",
        );
        await expectAlphaPngResponse(response, route);
        await wait();

        expect(mocks.gemini.state.requests).toHaveLength(1);
        expect(mocks.gemini.state.requests[0].body).toMatchObject({
            generationConfig: {
                imageConfig: {
                    aspectRatio: "1:1",
                    imageSize: "1K",
                    background: "TRANSPARENT",
                    imageOutputOptions: { mimeType: "image/png" },
                },
            },
        });
        expect(mocks.vercel.state.requests).toHaveLength(0);
    },
);

test.for(transparentRequests)(
    "nano-banana-3 $label requests and preserves an RGBA PNG through the Vercel fallback",
    async ({ route, params }, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.vercel.state.response = nanoBanana3VercelImageResponse();

        const { response, wait } = await requestNanoBanana3(
            route,
            params,
            paidApiKey,
        );
        expect(
            response.status,
            response.ok ? "" : await response.clone().text(),
        ).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "google/gemini-nano-banana-3:vercel",
        );
        await expectAlphaPngResponse(response, route);
        await wait();

        expect(mocks.gemini.state.requests).toHaveLength(1);
        expect(mocks.vercel.state.requests).toHaveLength(1);
        expect(mocks.vercel.state.requests[0].body).toMatchObject({
            model: "google/gemini-nano-banana-3",
            providerOptions: {
                gateway: { only: ["vertex"] },
                google: {
                    imageConfig: {
                        aspectRatio: "1:1",
                        imageSize: "1K",
                        background: "TRANSPARENT",
                        imageOutputOptions: { mimeType: "image/png" },
                    },
                },
            },
        });
    },
);

test.for(["GET", "POST"] as const)(
    "nano-banana-3 %s output_format=png preserves RGBA from the primary",
    async (route, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.gemini.state.status = 200;
        mocks.gemini.state.response = geminiImageResponse();

        const { response, wait } = await requestNanoBanana3(
            route,
            { output_format: "png" },
            paidApiKey,
        );
        expect(
            response.status,
            response.ok ? "" : await response.clone().text(),
        ).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "google/gemini-nano-banana-3",
        );
        await expectAlphaPngResponse(response, route);
        await wait();

        expect(mocks.gemini.state.requests).toHaveLength(1);
        expect(mocks.gemini.state.requests[0].body).toMatchObject({
            generationConfig: {
                imageConfig: {
                    aspectRatio: "1:1",
                    imageSize: "1K",
                    imageOutputOptions: { mimeType: "image/png" },
                },
            },
        });
        const config = (
            mocks.gemini.state.requests[0].body.generationConfig as {
                imageConfig: Record<string, unknown>;
            }
        ).imageConfig;
        expect(config.background).toBeUndefined();
        expect(mocks.vercel.state.requests).toHaveLength(0);
    },
);

test.for(["GET", "POST"] as const)(
    "nano-banana-3 %s output_format=png preserves RGBA through the Vercel fallback",
    async (route, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.vercel.state.response = nanoBanana3VercelImageResponse();

        const { response, wait } = await requestNanoBanana3(
            route,
            { output_format: "png" },
            paidApiKey,
        );
        expect(
            response.status,
            response.ok ? "" : await response.clone().text(),
        ).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "google/gemini-nano-banana-3:vercel",
        );
        await expectAlphaPngResponse(response, route);
        await wait();

        expect(mocks.vercel.state.requests).toHaveLength(1);
        expect(mocks.vercel.state.requests[0].body).toMatchObject({
            model: "google/gemini-nano-banana-3",
            providerOptions: {
                gateway: { only: ["vertex"] },
                google: {
                    imageConfig: {
                        aspectRatio: "1:1",
                        imageSize: "1K",
                        imageOutputOptions: { mimeType: "image/png" },
                    },
                },
            },
        });
        const google = (
            mocks.vercel.state.requests[0].body.providerOptions as {
                google: { imageConfig: Record<string, unknown> };
            }
        ).google;
        expect(google.imageConfig.background).toBeUndefined();
    },
);

test("nano-banana-3 rejects a JPEG primary in transparent mode and uses the PNG fallback", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vercel");
    mocks.gemini.state.status = 200;
    mocks.gemini.state.response = geminiImageResponse(jpegBase64, "image/jpeg");
    mocks.vercel.state.response = nanoBanana3VercelImageResponse();

    const { response, wait } = await requestNanoBanana3(
        "GET",
        { background: "transparent" },
        paidApiKey,
    );
    expect(
        response.status,
        response.ok ? "" : await response.clone().text(),
    ).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-nano-banana-3:vercel",
    );
    await expectAlphaPngResponse(response, "GET");
    await wait();

    expect(mocks.gemini.state.requests).toHaveLength(1);
    expect(mocks.vercel.state.requests).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((e) => e.isBilledUsage),
    ).toHaveLength(1);
});

test("nano-banana-3 rejects JPEG output when neither route honors transparency", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vercel");
    mocks.gemini.state.status = 200;
    mocks.gemini.state.response = geminiImageResponse(jpegBase64, "image/jpeg");
    mocks.vercel.state.response = nanoBanana3VercelImageResponse(
        jpegBase64,
        "image/jpeg",
    );

    const { response, wait } = await requestNanoBanana3(
        "GET",
        { transparent: true },
        paidApiKey,
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).not.toContain("image/");
    await response.text();
    await wait();

    expect(mocks.gemini.state.requests).toHaveLength(1);
    expect(mocks.vercel.state.requests).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
});

test("nano-banana-3 ordinary output leaves transparency and PNG fields unset", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vercel");
    mocks.gemini.state.status = 200;
    mocks.gemini.state.response = geminiImageResponse();

    const { response, wait } = await requestNanoBanana3("GET", {}, paidApiKey);
    expect(
        response.status,
        response.ok ? "" : await response.clone().text(),
    ).toBe(200);
    await response.arrayBuffer();
    await wait();

    expect(mocks.gemini.state.requests).toHaveLength(1);
    expect(mocks.gemini.state.requests[0].body.generationConfig).toMatchObject({
        imageConfig: { aspectRatio: "1:1", imageSize: "1K" },
    });
    const config = (
        mocks.gemini.state.requests[0].body.generationConfig as {
            imageConfig: Record<string, unknown>;
        }
    ).imageConfig;
    expect(config.background).toBeUndefined();
    expect(config.imageOutputOptions).toBeUndefined();
});

test("other Gemini image models still reject transparent backgrounds", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vertex", "vercel");
    const { response, wait } = await fetchWorker(
        "/image/unsupported?model=google/gemini-3.1-flash-image&transparent=true",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
        "Transparent backgrounds are not supported by google/gemini-3.1-flash-image",
    );
    await wait();
    expect(mocks.gemini.state.requests).toHaveLength(0);
    expect(mocks.vertex.state.requests).toHaveLength(0);
    expect(mocks.vercel.state.requests).toHaveLength(0);
});

test.for([
    {
        model: "google/gemini-2.5-flash-image",
        query: "width=1024&height=1024&seed=42",
        google: { imageConfig: { aspectRatio: "1:1" } },
        sampling: true,
        imageTokens: 1290,
        price: (11 * 0.3 + 1290 * 30) / 1_000_000,
    },
    {
        model: "google/gemini-3.1-flash-image",
        query: "width=3840&height=2160&seed=42&reasoning=fast",
        google: {
            imageConfig: { aspectRatio: "16:9", imageSize: "4K" },
            thinkingConfig: { thinkingLevel: "minimal" },
        },
        sampling: true,
        imageTokens: 2520,
        price: (11 * 0.5 + 2520 * 60) / 1_000_000,
    },
    {
        model: "google/gemini-3.1-flash-lite-image",
        query: "width=1920&height=1080&seed=42&reasoning=pro",
        google: {
            imageConfig: { aspectRatio: "16:9", imageSize: "1K" },
            thinkingConfig: { thinkingLevel: "high" },
        },
        sampling: true,
        imageTokens: 1120,
        price: (11 * 0.25 + 1120 * 30) / 1_000_000,
    },
    {
        model: "google/gemini-3-pro-image",
        query: "width=1920&height=1080&seed=42",
        google: { imageConfig: { aspectRatio: "16:9", imageSize: "2K" } },
        sampling: true,
        imageTokens: 1120,
        price: (11 * 2 + 1120 * 120) / 1_000_000,
    },
])(
    "$model recovers a Vertex failure through Vercel AI Studio",
    async ({ model, query, google, sampling, imageTokens, price }, {
        paidApiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "vertex", "vercel", "openrouter");
        mocks.vertex.state.status = 503;
        mocks.vercel.state.response = vercelImageResponse(
            {
                prompt_tokens: 11,
                completion_tokens: imageTokens,
                total_tokens: 11 + imageTokens,
                cost: 0.05,
            },
            {
                usageMetadata: {
                    promptTokenCount: 11,
                    candidatesTokenCount: imageTokens,
                    totalTokenCount: 11 + imageTokens,
                    promptTokensDetails: [{ modality: "TEXT", tokenCount: 11 }],
                    candidatesTokensDetails: [
                        { modality: "IMAGE", tokenCount: imageTokens },
                    ],
                },
            },
        );
        const { response, wait } = await fetchWorker(
            `/image/vercel%20route?model=${model}&${query}`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(`${model}:vercel`);
        await response.arrayBuffer();
        await wait();
        expect(mocks.vertex.state.requests).toHaveLength(1);
        expect(mocks.vercel.state.requests).toHaveLength(1);
        expect(mocks.openrouter.state.requests).toHaveLength(0);
        expect(mocks.vercel.state.requests[0].body).toEqual({
            model,
            messages: [
                {
                    role: "user",
                    content: [{ type: "text", text: "vercel route" }],
                },
            ],
            modalities: ["text", "image"],
            ...(sampling && { temperature: 0.7, top_p: 0.9, seed: 42 }),
            providerOptions: { gateway: { only: ["google"] }, google },
        });
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            modelProviderUsed: "vercel",
            tokenCountPromptText: 11,
            tokenCountCompletionImage: imageTokens,
        });
        // Cost is Vercel's reported charge; the caller pays the model's price.
        expect(billed[0].totalCost).toBeCloseTo(0.05, 10);
        expect(billed[0].totalPrice).toBeCloseTo(price, 7);
    },
);

// Vercel's Vertex backend reports totals and output image tokens only.
const nanoBanana3VertexUsage = {
    prompt_tokens: 8,
    completion_tokens: 1897,
    total_tokens: 1905,
    cost: 0.0394395,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 777, image_tokens: 0 },
};

test("nano-banana-3 recovers a Gemini API failure through Vercel Vertex", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vertex", "vercel");
    mocks.vercel.state.response = vercelImageResponse(nanoBanana3VertexUsage, {
        outputTokensByModality: { image: 1120 },
    });
    const { response, wait } = await fetchWorker(
        "/image/nb3%20route?model=google/gemini-nano-banana-3&width=1920&height=1080",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-nano-banana-3:vercel",
    );
    await response.arrayBuffer();
    await wait();
    expect(mocks.gemini.state.requests).toHaveLength(1);
    expect(mocks.vertex.state.requests).toHaveLength(0);
    expect(mocks.vercel.state.requests).toHaveLength(1);
    expect(mocks.vercel.state.requests[0].body).toMatchObject({
        model: "google/gemini-nano-banana-3",
        providerOptions: {
            gateway: { only: ["vertex"] },
            google: { imageConfig: { aspectRatio: "16:9", imageSize: "2K" } },
        },
    });
    expect(mocks.vercel.state.requests[0].body.seed).toBeUndefined();
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelProviderUsed: "vercel",
        tokenCountPromptText: 8,
        tokenCountCompletionReasoning: 777,
        tokenCountCompletionImage: 1120,
    });
    // Google's list rates reproduce Vercel's reported charge exactly.
    const price = (8 * 1.5 + 777 * 7.5 + 1120 * 30) / 1_000_000;
    expect(price).toBeCloseTo(nanoBanana3VertexUsage.cost, 10);
    expect(billed[0].totalCost).toBeCloseTo(price, 10);
    expect(billed[0].totalPrice).toBeCloseTo(price, 7);
});

test.for([
    ["NO_IMAGE", "stop", "gemini_no_image", "gemini_stop_without_image"],
    ["IMAGE_OTHER", "length", "gemini_image_other", "gemini_max_tokens"],
    [
        "private-unrecognized",
        "private-unknown",
        "gemini_missing_image_unknown",
        "gemini_missing_image_unknown",
    ],
])(
    "nano-banana-3 records only fixed diagnostics for both attempts (%s)",
    async ([finishReason, finish_reason, primary, fallback], {
        paidApiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.gemini.state.status = 200;
        mocks.gemini.state.response = {
            candidates: [
                {
                    finishReason,
                    content: {
                        parts: [
                            { text: "private-output with billing and timeout" },
                        ],
                    },
                },
            ],
        };
        mocks.vercel.state.response = {
            choices: [{ finish_reason, message: { content: "private-reply" } }],
        };
        const { response, wait } = await fetchWorker(
            "/image/private-prompt?model=google/gemini-nano-banana-3",
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status).toBe(502);
        await response.text();
        await wait();
        const { events, errorEvents } = mocks.tinybird.state;
        expect(events).toMatchObject([
            {
                modelProviderUsed: "google",
                isFinal: false,
                errorMessage: primary,
                isBilledUsage: false,
            },
            {
                modelProviderUsed: "vercel",
                isFinal: true,
                errorMessage: fallback,
                isBilledUsage: false,
            },
        ]);
        expect(errorEvents).toContainEqual(
            expect.objectContaining({ message: fallback }),
        );
        expect(JSON.stringify({ events, errorEvents })).not.toContain(
            "private-",
        );
    },
);

test("nano-banana-3 distinguishes a Vercel filter from a primary HTTP error", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "gemini", "vercel");
    mocks.vercel.state.response = {
        choices: [{ finish_reason: "content_filter" }],
    };
    const { response, wait } = await fetchWorker(
        "/image/filter?model=google/gemini-nano-banana-3",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );
    expect(response.status).toBe(400);
    await response.text();
    await wait();
    expect(mocks.tinybird.state.events).toMatchObject([
        { responseStatus: 502, errorMessage: "overloaded" },
        {
            responseStatus: 400,
            errorResponseCode: "content_policy_violation",
            errorMessage: "gemini_content_filter",
        },
    ]);
});

test.for(["no image tokens", "totals disagree"])(
    "nano-banana-3 does not bill Vercel Vertex usage with %s",
    async (failure, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "gemini", "vercel");
        mocks.vercel.state.response = vercelImageResponse(
            failure === "totals disagree"
                ? { ...nanoBanana3VertexUsage, total_tokens: 1904 }
                : nanoBanana3VertexUsage,
            failure === "no image tokens"
                ? {}
                : { outputTokensByModality: { image: 1120 } },
        );
        const { response, wait } = await fetchWorker(
            `/image/nb3%20${encodeURIComponent(failure)}?model=google/gemini-nano-banana-3`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status).toBeGreaterThanOrEqual(500);
        await response.text();
        await wait();
        expect(mocks.tinybird.state.events.at(-1)?.errorMessage).toBe(
            "gemini_invalid_usage",
        );
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
    },
);

test.for([
    "missing usage",
    "invalid usage",
    "no final image",
    "both unavailable",
])(
    "nano-banana-2.1 does not bill failed fallback: %s",
    async (failure, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "vertex", "vercel");
        mocks.vertex.state.status = 503;
        const data = vercelBananaResponse();
        if (failure === "missing usage")
            delete (data as { usage?: unknown }).usage;
        if (failure === "invalid usage") data.usage.total_tokens++;
        if (failure === "no final image") data.choices[0].message.images = [];
        if (failure === "both unavailable") mocks.vercel.state.status = 503;
        mocks.vercel.state.response = data;
        const { response, wait } = await fetchWorker(
            `/image/failure%20${encodeURIComponent(failure)}?model=google/gemini-nano-banana-2.1`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status).toBeGreaterThanOrEqual(500);
        await response.text();
        await wait();
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
        expect(mocks.tinybird.state.errorEvents).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    upstream_host: "ai-gateway.vercel.sh",
                }),
            ]),
        );
    },
);

test("nano-banana-2.1 rejects 4K before calling a provider", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    const { response, wait } = await fetchWorker(
        "/image/star?model=google/gemini-nano-banana-2.1&width=3840&height=2160",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("up to 2K");
    await wait();
    expect(mocks.openrouter.state.requests).toHaveLength(0);
    expect(mocks.vertex.state.requests).toHaveLength(0);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
});

test.for([
    ["hidden fallback", "model=google/gemini-nano-banana-2.1:vercel"],
    [
        "too many references",
        `model=google/gemini-nano-banana-2.1&image=${encodeURIComponent(Array.from({ length: 15 }, () => "https://example.com/image.png").join("|"))}`,
    ],
    [
        "invalid image",
        `model=google/gemini-nano-banana-2.1&image=${encodeURIComponent("http://127.0.0.1/private.png")}`,
    ],
])(
    "nano-banana-2.1 rejects %s without provider calls",
    async ([_name, query], { paidApiKey, mocks }) => {
        await mocks.enable("tinybird", "vertex", "vercel", "openrouter");
        const { response, wait } = await fetchWorker(
            `/image/invalid?${query}`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.status).toBeLessThan(500);
        await response.text();
        await wait();
        expect(mocks.vertex.state.requests).toHaveLength(0);
        expect(mocks.vercel.state.requests).toHaveLength(0);
        expect(mocks.openrouter.state.requests).toHaveLength(0);
    },
);

test("nano-banana-2.1 requires paid credit", async ({ apiKey, mocks }) => {
    await mocks.enable("tinybird", "vertex", "openrouter");
    const { response, wait } = await fetchWorker(
        "/image/star?model=google/gemini-nano-banana-2.1",
        { headers: { authorization: `Bearer ${apiKey}` } },
    );
    expect(response.status).toBe(402);
    await wait();
    expect(mocks.openrouter.state.requests).toHaveLength(0);
});

test("nanobanana-pro preserves 4K Vertex routing and exact billing", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vertex");
    mocks.vertex.state.usageMetadata = {
        promptTokenCount: 14,
        candidatesTokenCount: 2000,
        thoughtsTokenCount: 8,
        totalTokenCount: 2022,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 14 }],
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 2000 }],
    };

    const { response, wait } = await fetchWorker(
        "/image/purple%20hexagon?model=google/gemini-3-pro-image&width=3840&height=2160&seed=42&reasoning=pro",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "google/gemini-3-pro-image",
    );
    expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("14");
    expect(response.headers.get("x-usage-completion-reasoning-tokens")).toBe(
        "8",
    );
    expect(response.headers.get("x-usage-completion-image-tokens")).toBe(
        "2000",
    );
    await response.arrayBuffer();
    await wait();

    expect(mocks.vertex.state.requests).toHaveLength(1);
    expect(mocks.vertex.state.requests[0]).toMatchObject({
        body: {
            generationConfig: {
                imageConfig: { aspectRatio: "16:9", imageSize: "4K" },
            },
        },
    });
    expect(
        (
            mocks.vertex.state.requests[0].body.generationConfig as Record<
                string,
                unknown
            >
        ).thinkingConfig,
    ).toBeUndefined();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        modelRequested: "google/gemini-3-pro-image",
        tokenCountPromptText: 14,
        tokenCountCompletionReasoning: 8,
        tokenCountCompletionImage: 2000,
    });
    const expectedCost = (14 * 2 + 8 * 12 + 2000 * 120) / 1_000_000;
    expect(event.totalCost).toBeCloseTo(expectedCost, 10);
    expect(event.totalPrice).toBe(Number(expectedCost.toFixed(8)));
});
