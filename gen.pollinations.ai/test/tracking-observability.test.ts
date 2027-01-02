import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import type { AgentRunClaims } from "@shared/auth/agent-run-token.ts";
import type { AuthUser } from "@shared/auth/api-key.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import { selectCommunityModelReward } from "@shared/billing/track-helpers.ts";
import {
    COMMUNITY_MODEL_REWARD_RATE,
    type CommunityEndpointRuntime,
    communityEndpointPrices,
    communityModelDefinition,
    communityModelId,
    type ProxyCommunityEndpointRuntime,
} from "@shared/community-endpoints.ts";
import {
    communityEndpoint as communityEndpointTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { handleError, UpstreamError } from "@shared/error.ts";
import { modelInfoFromDefinition } from "@shared/registry/model-info.ts";
import {
    type BillingAdjustment,
    calculateUsageBilling,
    getPriceDefinitionForModel,
    getRegistryModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import {
    openaiUsageToUsage,
    PROVIDER_BILLING_HEADERS,
} from "@shared/registry/usage-headers.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import {
    createTestApiKey,
    createTestUser,
} from "@shared/test/fixtures/index.ts";
import { removeUnset } from "@shared/util.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import type {
    GenerationCacheAdapter,
    GenerationCacheVariables,
} from "@/middleware/generation-cache.ts";
import { logger } from "@/middleware/logger.ts";
import {
    type ModelVariables,
    resolveModelDefinition,
} from "@/middleware/model.ts";
import {
    reduceAdjustmentsToEventFields,
    type StreamProtocol,
    track,
    trackResponse,
} from "@/middleware/track.ts";
import {
    type FallbackAttempt,
    type FallbackCandidate,
    fallbackCandidates,
    isRetryableFallbackError,
} from "../src/fallback.ts";
import { buildTrackingHeaders } from "../src/image/utils/trackingHeaders.ts";
import worker from "../src/index.ts";
import type { GenerationModelEntry } from "../src/model-registry.ts";
import {
    handlePromptAgentResponsesRequest,
    PromptAgentResponsesRequestSchema,
} from "../src/text/agents/responses.ts";
import {
    requireChatCompletionUsage,
    requireChatStreamUsage,
} from "../src/text/chat/usage.ts";
import { responsesToChatStream } from "../src/text/responses/chatResponse.ts";
import { summarizeStreamForLog } from "../src/text/streamSummary.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

afterEach(async () => {
    await resetGenerationModelRegistryCache(env);
    vi.restoreAllMocks();
});

let trackingUser: AuthUser;

function createTestApp(
    user: AuthUser | undefined = trackingUser,
    model: ModelVariables["model"] = {
        requested: "openai/gpt-5.4-nano",
        resolved: "openai/gpt-5.4-nano",
        definition: getRegistryModelDefinition("openai/gpt-5.4-nano"),
    },
    finalEntry?: GenerationModelEntry,
    responseHeaders: Record<string, string> = {},
    generationCache?: GenerationCacheVariables["generationCache"],
    agentRun?: AgentRunClaims,
) {
    const app = new Hono<Env>();

    app.use("*", requestId());
    app.use("*", logger);
    app.use("*", async (c, next) => {
        c.set("auth", {
            user,
            requireUser: () => {
                if (user) return user;
                throw new Error("user should not be required in this test");
            },
            requireModelAccess: () => {},
            ...(agentRun && { agentRun }),
        });
        c.set("balance", {
            getBalance: async () => ({
                tierBalance: 1,
                packBalance: 0,
            }),
        });
        c.set("model", model);
        if (generationCache) c.set("generationCache", generationCache);
        await next();
    });
    app.post("/v1/chat/completions", track("generate.text"), (c) => {
        recordSettledEntry(c.var.track.attempts, finalEntry);
        return new Response(
            JSON.stringify({
                id: "chatcmpl_test",
                object: "chat.completion",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
            }),
            {
                headers: {
                    "content-type": "application/json",
                    "x-model-used": "gpt-5-nano-2025-08-07",
                    "x-usage-prompt-text-tokens": "1000",
                    "x-usage-completion-text-tokens": "500",
                    ...responseHeaders,
                },
            },
        );
    });

    return app;
}

function createCommunityEndpoint(
    ownerUserId: string,
    overrides: Partial<ProxyCommunityEndpointRuntime> = {},
): ProxyCommunityEndpointRuntime {
    return {
        id: "community-endpoint-test",
        ownerUserId,
        modelId: "test-owner/test-model",
        api: "chat_completions",
        name: "test-model",
        title: "Test Model",
        description: null,
        type: "proxy",

        modality: "text",
        imagePricing: "request",
        inputModalities: null,
        baseUrl: "https://community.example.test/openai/chat/completions",
        upstreamModel: "upstream-test-model",
        bearerTokenCiphertext: "encrypted",
        visibility: "public",
        paidOnly: false,
        perUserRpm: null,
        fallbacks: [],
        ...communityEndpointPrices({
            promptTextPrice: 0.0001,
            completionTextPrice: 0.0002,
        }),
        ...overrides,
    };
}

function createCommunityEntry(
    endpoint: CommunityEndpointRuntime,
): GenerationModelEntry {
    const definition = communityModelDefinition(endpoint);
    return {
        id: endpoint.modelId,
        aliases: definition.aliases,
        eventType: "generate.text",
        supportedEndpoints: ["/v1/chat/completions"],
        definition,
        info: modelInfoFromDefinition(endpoint.modelId, definition, {
            community: true,
        }),
        communityEndpoint: endpoint,
        visible: true,
    };
}

// Minimal tracked app for exercising response parsing and billing directly.
function createTrackedResponseApp(
    eventType: "generate.image" | "generate.text" | "generate.audio",
    result: Response | Error,
    model: ModelName = "openai/gpt-5.4-nano",
    streamProtocol?: StreamProtocol,
    communityEndpoint?: CommunityEndpointRuntime,
) {
    const app = new Hono<Env>();

    app.use("*", requestId());
    app.use("*", logger);
    app.use("*", async (c, next) => {
        c.set("auth", {
            user: trackingUser,
            requireUser: () => trackingUser,
            requireModelAccess: () => {},
        });
        c.set("balance", {
            getBalance: async () => ({ tierBalance: 1, packBalance: 0 }),
        });
        c.set("model", {
            requested: model,
            resolved: model,
            definition: getRegistryModelDefinition(model),
            communityEndpoint,
        });
        await next();
    });
    app.all("/upstream", track(eventType), (c) => {
        if (result instanceof Error) throw result;
        const response = result.clone();
        // Only the native Responses route declares its stream protocol.
        if (streamProtocol)
            c.var.track.overrideResponseTracking(
                response.clone(),
                streamProtocol,
            );
        return response;
    });
    app.onError(handleError);

    return app;
}

// App that streams an SSE completion whose chunks arrive with real delays,
// used to assert that endTime/responseTime cover the whole stream duration
// rather than just time-to-first-byte.
function createSseStreamApp(
    chunkDelayMs: number,
    model: ModelVariables["model"] = {
        requested: "openai/gpt-5.4-nano",
        resolved: "openai/gpt-5.4-nano",
        definition: getRegistryModelDefinition("openai/gpt-5.4-nano"),
    },
    includeUsage = true,
    user: AuthUser = trackingUser,
    primaryDelayMs = 0,
    primaryError?: Error,
) {
    const app = new Hono<Env>();

    app.use("*", requestId());
    app.use("*", logger);
    app.use("*", async (c, next) => {
        c.set("auth", {
            user,
            requireUser: () => user,
            requireModelAccess: () => {},
        });
        c.set("balance", {
            getBalance: async () => ({ tierBalance: 1, packBalance: 0 }),
        });
        c.set("model", model);
        await next();
    });
    app.post("/v1/chat/completions", track("generate.text"), async (c) => {
        const candidate = {
            id: model.resolved,
            definition: model.definition,
        };
        if (primaryDelayMs) {
            const startedAt = new Date();
            await new Promise((resolve) => setTimeout(resolve, primaryDelayMs));
            c.var.track.attempts.push({
                candidate,
                startedAt,
                endedAt: new Date(),
                settled: false,
                error:
                    primaryError ??
                    new HTTPException(503, {
                        message: "primary unavailable",
                    }),
            });
        }
        c.var.track.attempts.push({
            candidate: primaryDelayMs
                ? { ...candidate, id: `${model.resolved}:test-fallback` }
                : candidate,
            startedAt: new Date(),
            endedAt: new Date(),
            settled: true,
        });
        const encoder = new TextEncoder();
        const sse = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
        const chunks = [
            sse({
                model: "gpt-5-nano-2025-08-07",
                choices: [{ delta: { content: "hel" } }],
            }),
            sse({
                model: "gpt-5-nano-2025-08-07",
                choices: [{ delta: { content: "lo" } }],
            }),
            ...(includeUsage
                ? [
                      sse({
                          model: "gpt-5-nano-2025-08-07",
                          choices: [],
                          usage: {
                              prompt_tokens: 1000,
                              completion_tokens: 500,
                              total_tokens: 1500,
                          },
                      }),
                  ]
                : []),
            "data: [DONE]\n\n",
        ];
        const body = new ReadableStream<Uint8Array>({
            async start(controller) {
                for (const chunk of chunks) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, chunkDelayMs),
                    );
                    controller.enqueue(encoder.encode(chunk));
                }
                controller.close();
            },
        });
        return new Response(body, {
            headers: { "content-type": "text/event-stream" },
        });
    });

    return app;
}

// App whose text response carries caller-supplied headers, used to assert that
// the x-fallback-target worker header propagates into the Tinybird event.
function createHeaderApp(
    extraHeaders: Record<string, string>,
    user: AuthUser | null = trackingUser,
    status = 200,
    model: ModelName = "openai/gpt-5.4-nano",
    finalEntry?: GenerationModelEntry,
    body: unknown = { choices: [{ message: {} }] },
) {
    const app = new Hono<Env>();

    app.use("*", requestId());
    app.use("*", logger);
    app.use("*", async (c, next) => {
        c.set("auth", {
            user: user ?? undefined,
            requireUser: () => {
                if (user) return user;
                throw new Error("user should not be required in this test");
            },
            requireModelAccess: () => {},
        });
        c.set("balance", {
            getBalance: async () => ({ tierBalance: 1, packBalance: 0 }),
        });
        c.set("model", {
            requested: model,
            resolved: model,
            definition: getRegistryModelDefinition(model),
        });
        await next();
    });
    app.post("/v1/chat/completions", track("generate.text"), (c) => {
        recordSettledEntry(c.var.track.attempts, finalEntry);
        return new Response(JSON.stringify(body), {
            status,
            headers: {
                "content-type": "application/json",
                "x-model-used": "gpt-5-nano-2025-08-07",
                "x-usage-prompt-text-tokens": "10",
                "x-usage-completion-text-tokens": "5",
                ...extraHeaders,
            },
        });
    });

    return app;
}

// Gemini 3 bills each grounding search query found in the reply, so this fee
// is knowable even when the provider omits token usage.
const GEMINI_SEARCH_MODEL = "google/gemini-3-flash-preview";
const GEMINI_SEARCH_FEE = 0.014;
const groundedReply = {
    choices: [
        {
            message: {},
            groundingMetadata: { webSearchQueries: ["pollinations"] },
        },
    ],
};

function createStaticEntry(model: ModelName): GenerationModelEntry {
    const definition = getRegistryModelDefinition(model);
    return {
        id: model,
        aliases: definition.aliases,
        eventType: "generate.text",
        supportedEndpoints: ["/v1/chat/completions"],
        definition,
        info: modelInfoFromDefinition(model, definition),
        visible: true,
    };
}

function recordSettledEntry(
    attempts: FallbackAttempt[],
    entry?: GenerationModelEntry,
): void {
    if (!entry) return;
    const now = new Date();
    attempts.push({
        candidate: {
            id: entry.id,
            definition: entry.definition,
            communityEndpoint: entry.communityEndpoint,
            entry,
        },
        startedAt: now,
        endedAt: now,
        settled: true,
    });
}

async function captureFallbackEvent(extraHeaders: Record<string, string>) {
    const tinybirdRequests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        tinybirdRequests.push(new Request(input, init));
        return new Response("ok");
    });

    const ctx = createExecutionContext();
    await createHeaderApp(extraHeaders).fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model: "openai/gpt-5.4-nano",
                stream: false,
                messages: [{ role: "user", content: "test" }],
            }),
        }),
        {
            DB: env.DB,
            ENVIRONMENT: "test",
            LOG_LEVEL: "debug",
            LOG_FORMAT: "text",
            BETTER_AUTH_SECRET: "test_secret",
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
            TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
        } as CloudflareBindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(tinybirdRequests).toHaveLength(1);
    return (await tinybirdRequests[0].json()) as { fallbackUsed?: boolean };
}

describe("selectCommunityModelReward", () => {
    it("preserves an undefined served price for an eligible public endpoint", () => {
        const endpoint = createCommunityEndpoint("community-owner");

        expect(
            selectCommunityModelReward(undefined, endpoint, undefined),
        ).toStrictEqual({
            userId: endpoint.ownerUserId,
            rewardRate: COMMUNITY_MODEL_REWARD_RATE,
            basePrice: undefined,
        });
    });

    it("rewards only public listings, not unlisted ones", () => {
        const unlisted = createCommunityEndpoint("community-owner", {
            visibility: "unlisted",
        });
        const publicPrimary = createCommunityEndpoint("community-owner");

        expect(selectCommunityModelReward(undefined, unlisted, 0)).toBeNull();
        expect(
            selectCommunityModelReward(publicPrimary, unlisted, 0.01),
        ).toMatchObject({ userId: "community-owner", basePrice: 0.01 });
    });
});

describe("tracking observability", () => {
    beforeEach(async () => {
        const db = drizzle(env.DB);
        const userId = `tracking-observability-${crypto.randomUUID()}`;
        await db.insert(userTable).values({
            id: userId,
            email: `${userId}@test.local`,
            name: "Tracking Observability Test",
            tierBalance: 10_000,
            packBalance: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const [user] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, userId))
            .limit(1);
        if (!user) throw new Error("Expected inserted tracking user");
        trackingUser = user;
    });

    it("emits Tinybird generation events for successful gen requests", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "cf-connecting-ip": "203.0.113.42",
                    referer: "https://example.com/app?query=private-marker",
                },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        expect(tinybirdRequests[0].url).toBe(
            "https://tinybird.test/v0/events?name=generation_event_v2",
        );
        expect(tinybirdRequests[0].headers.get("authorization")).toBe(
            "Bearer test_tinybird_token",
        );
        // Internal accounting canonicalization does not rewrite the provider response.
        expect(response.headers.get("x-model-used")).toBe(
            "gpt-5-nano-2025-08-07",
        );
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            requestPath: "/v1/chat/completions",
            environment: "test",
            eventType: "generate.text",
            responseStatus: 200,
            modelRequested: "openai/gpt-5.4-nano",
            resolvedModelRequested: "openai/gpt-5.4-nano",
            modelUsed: "openai/gpt-5.4-nano",
            modelProviderUsed: expect.any(String),
            userId: trackingUser.id,
            isBilledUsage: true,
            tokenCountPromptText: 1000,
            tokenCountCompletionText: 500,
            ipSubnet: "203.0.113.0",
        });
        expect(event).not.toHaveProperty("referrerUrl");
        expect(event).not.toHaveProperty("referrerDomain");
        expect(event).not.toHaveProperty("cacheHit");
        expect(event).not.toHaveProperty("cacheKey");
        expect(event.totalPrice).toBeGreaterThan(0);
    });

    it("records the paid credit just before an overdrawing charge", async () => {
        await drizzle(env.DB)
            .update(userTable)
            .set({ tierBalance: 0, packBalance: 0.0001 })
            .where(eq(userTable.id, trackingUser.id));
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event.selectedMeterSlug).toBe("v1:meter:pack");
        expect(event.totalPrice).toBeGreaterThan(0.0001);
        expect(event.balances?.["v1:meter:pack"]).toBeCloseTo(0.0001, 8);
    });

    it("records the provider's request ID on the generation event", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        // Handlers that return only a Response pass the ID on this header.
        const app = createHeaderApp({
            "x-upstream-request-id": "azure-request-1",
        });

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(response.headers.has("x-upstream-request-id")).toBe(false);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            upstreamRequestId: "azure-request-1",
        });
    });

    it("tracks provider work but not coalesced cache hits", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const generationCache = {
            adapter: { storage: "text" } as GenerationCacheAdapter,
            key: "same-request",
        };
        const bindings = {
            DB: env.DB,
            ENVIRONMENT: "test",
            LOG_LEVEL: "debug",
            LOG_FORMAT: "text",
            BETTER_AUTH_SECRET: "test_secret",
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
            TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
        } as CloudflareBindings;
        const request = () =>
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            });

        const providerCtx = createExecutionContext();
        await createTestApp(
            trackingUser,
            undefined,
            undefined,
            { "x-cache": "MISS" },
            generationCache,
        ).fetch(request(), bindings, providerCtx);
        await waitOnExecutionContext(providerCtx);

        const joinerCtx = createExecutionContext();
        await createTestApp(
            trackingUser,
            undefined,
            undefined,
            { "x-cache": "HIT" },
            generationCache,
        ).fetch(request(), bindings, joinerCtx);
        await waitOnExecutionContext(joinerCtx);

        expect(tinybirdRequests).toHaveLength(1);
        const providerEvent =
            (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(providerEvent).toMatchObject({
            cacheHit: false,
            cacheType: "MISS",
            isBilledUsage: true,
        });
        expect(providerEvent.cacheKey).toMatch(/^[a-f0-9]{64}$/);
        expect(providerEvent.cacheKey).not.toContain("same-request");
        expect(providerEvent.totalPrice).toBeGreaterThan(0);
    });

    it("tags a run token's generation with the parent request id", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const bindings = {
            DB: env.DB,
            ENVIRONMENT: "test",
            LOG_LEVEL: "debug",
            LOG_FORMAT: "text",
            BETTER_AUTH_SECRET: "test_secret",
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
            TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
        } as CloudflareBindings;

        const ctx = createExecutionContext();
        await createTestApp(trackingUser, undefined, undefined, {}, undefined, {
            parentApiKeyId: "parent-key-id",
            parentRequestId: "req-parent",
            managedAgentId: "agent-listing-id",
            depth: 1,
            issuedAt: 0,
            expiresAt: 0,
        }).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            bindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        // The grouping key the model stats pipe joins on. Without it a run's
        // steps ingest as '' and the run reads as free.
        expect(event.parentRequestId).toBe("req-parent");
        expect(event.requestId).not.toBe("req-parent");
    });

    it.each(["proxy", "endpoint_agent", "code_agent", "prompt_agent"] as const)(
        "records the resolved listing type (%s) for KPI attribution",
        async (type) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const endpoint: CommunityEndpointRuntime = {
                ...createCommunityEndpoint(trackingUser.id),
                type,
            };
            const entry = createCommunityEntry(endpoint);
            const ctx = createExecutionContext();
            const response = await createTestApp(
                trackingUser,
                {
                    requested: endpoint.modelId,
                    resolved: endpoint.modelId,
                    definition: entry.definition,
                    communityEndpoint: endpoint,
                },
                entry,
            ).fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        messages: [{ role: "user", content: "test" }],
                    }),
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(200);
            expect(tinybirdRequests).toHaveLength(1);
            expect(await tinybirdRequests[0].json()).toMatchObject({
                communityEndpointType: type,
                resolvedModelRequested: endpoint.modelId,
                isFinal: true,
            });
        },
    );

    it("leaves the parent request id unset for an ordinary call", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const bindings = {
            DB: env.DB,
            ENVIRONMENT: "test",
            LOG_LEVEL: "debug",
            LOG_FORMAT: "text",
            BETTER_AUTH_SECRET: "test_secret",
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
            TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
        } as CloudflareBindings;

        const ctx = createExecutionContext();
        await createTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            bindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(tinybirdRequests).toHaveLength(1);
        // removeUnset drops it, so ClickHouse's DEFAULT '' fills the column and
        // agent_run_steps excludes the row.
        expect(
            Object.hasOwn(
                (await tinybirdRequests[0].json()) as object,
                "parentRequestId",
            ),
        ).toBe(false);
    });

    it("records missing text usage as an unbilled 502 and logs its body", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createHeaderApp(
            { "x-usage-missing": "true" },
            trackingUser,
            200,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(2);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            totalCost: 0,
            totalPrice: 0,
            modelUsed: "openai/gpt-5.4-nano",
            errorResponseCode: "usage_missing",
        });
        expect(await tinybirdRequests[1].json()).toMatchObject({
            status: 502,
            upstream_status: 200,
            error_code: "usage_missing",
            error_class: "UpstreamUsageError",
        });
        expect(event.modelUsed).toBe("openai/gpt-5.4-nano");
    });

    it("records a stream ending with finish_reason error as failed", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstreamBody = [
            'data: {"model":"gpt-5-nano","choices":[{"index":0,"delta":{"content":"partial output"},"finish_reason":null}]}',
            "",
            'data: {"model":"gpt-5-nano","choices":[{"index":0,"delta":{},"finish_reason":"error","native_finish_reason":"UPSTREAM_ERROR"}]}',
            "",
            'data: {"model":"gpt-5-nano","choices":[{"index":0,"delta":{},"finish_reason":"error","native_finish_reason":"UPSTREAM_ERROR"}],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}',
            "",
            "data: [DONE]",
            "",
        ].join("\n");
        const upstream = new Response(upstreamBody, {
            headers: { "content-type": "text/event-stream" },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe(upstreamBody);
        await waitOnExecutionContext(ctx);

        const generationRequest = tinybirdRequests.find(
            (request) =>
                new URL(request.url).searchParams.get("name") ===
                "generation_event_v2",
        );
        const errorRequest = tinybirdRequests.find(
            (request) =>
                new URL(request.url).searchParams.get("name") === "error_event",
        );
        expect(tinybirdRequests).toHaveLength(2);
        await expect(generationRequest?.json()).resolves.toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            modelUsed: "openai/gpt-5.4-nano",
            errorResponseCode: "upstream_finish_reason_error",
            errorMessage: "Upstream ended generation with finish_reason=error",
        });
        const errorEvent = (await errorRequest?.json()) as Record<
            string,
            unknown
        >;
        expect(errorEvent).toMatchObject({
            kind: "server_error",
            status: 502,
            upstream_status: 200,
            error_code: "upstream_finish_reason_error",
            error_class: "UpstreamFinishReasonError",
            model_requested: "openai/gpt-5.4-nano",
            resolved_model_requested: "openai/gpt-5.4-nano",
        });
        expect(errorEvent).not.toHaveProperty("request_inputs");
        expect(errorEvent).not.toHaveProperty("upstream_body");
        expect(JSON.parse(errorEvent.message as string)).toEqual({
            chunks: 3,
            doneSeen: true,
        });
    });

    it("logs only counts and completion state for a long stream that ends without usage", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const chunks = Array.from({ length: 50 }, (_, index) =>
            JSON.stringify({
                id: `chunk-${index}`,
                model: "gpt-5-nano",
                choices: [
                    {
                        index: 0,
                        delta: { content: "x", reasoning_content: "yy" },
                        finish_reason: null,
                    },
                ],
            }),
        );
        const upstreamBody = [...chunks, "[DONE]"]
            .map((data) => `data: ${data}\n\n`)
            .join("");
        const upstream = new Response(upstreamBody, {
            headers: { "content-type": "text/event-stream" },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe(upstreamBody);
        await waitOnExecutionContext(ctx);

        const generationRequest = tinybirdRequests.find(
            (request) =>
                new URL(request.url).searchParams.get("name") ===
                "generation_event_v2",
        );
        await expect(generationRequest?.json()).resolves.toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            errorResponseCode: "usage_missing",
        });
        const errorRequest = tinybirdRequests.find(
            (request) =>
                new URL(request.url).searchParams.get("name") === "error_event",
        );
        const errorEvent = (await errorRequest?.json()) as Record<
            string,
            unknown
        >;
        expect(JSON.parse(errorEvent.message as string)).toEqual({
            chunks: 50,
            doneSeen: true,
        });
        expect(JSON.stringify(errorEvent)).not.toContain("chunk-");
    });

    it.each([
        [false, "Gemini blocked the request: PROHIBITED_CONTENT", 422],
        [true, "Gemini blocked the request: PROHIBITED_CONTENT", 422],
        [false, "I can't help with that request.", 422],
        [
            false,
            "Upstream error from DeepInfra: Tool call id was 2tpesxk_0 but must be a-z, A-Z, 0-9, with a length of 9.",
            400,
        ],
    ] as const)(
        "tracks a streamed rejection as unbilled 4xx (%s, %s)",
        async (nested, message, status) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const error = {
                code: 400,
                message,
                metadata: { error_type: "invalid_request" },
            };
            const event = nested
                ? { choices: [{ finish_reason: "error", error }] }
                : { choices: [], error };
            const upstreamBody = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
            const ctx = createExecutionContext();
            const response = await createTrackedResponseApp(
                "generate.text",
                new Response(upstreamBody, {
                    headers: { "content-type": "text/event-stream" },
                }),
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        model: "openai/gpt-5.4-nano",
                        stream: true,
                        messages: [{ role: "user", content: "test" }],
                    }),
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            // Already-started streams keep their status and complete provider error.
            expect(response.status).toBe(200);
            await expect(response.text()).resolves.toBe(upstreamBody);
            await waitOnExecutionContext(ctx);
            expect(tinybirdRequests).toHaveLength(1);
            expect(
                new URL(tinybirdRequests[0].url).searchParams.get("name"),
            ).toBe("generation_event_v2");
            await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
                responseStatus: status,
                isBilledUsage: false,
                errorResponseCode:
                    status === 422
                        ? "content_policy_violation"
                        : "upstream_finish_reason_error",
            });
        },
    );

    it.each([
        ["an official", undefined, "overloaded"],
        ["a community", createCommunityEndpoint("owner"), undefined],
    ])(
        "tracks %s model's infrastructure exception through the shared error handler",
        async (_, communityEndpoint, errorSource) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const ctx = createExecutionContext();
            const response = await createTrackedResponseApp(
                "generate.text",
                new HTTPException(503, {
                    message: "Generation coordination is unavailable",
                    cause: Object.assign(new Error("private-marker"), {
                        overloaded: true,
                    }),
                }),
                undefined,
                undefined,
                communityEndpoint,
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        model: "openai/gpt-5.4-nano",
                        messages: [{ role: "user", content: "test" }],
                    }),
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );

            expect(response.status).toBe(503);
            await expect(response.json()).resolves.toMatchObject({
                success: false,
                status: 503,
                error: {
                    code: "SERVICE_UNAVAILABLE",
                    message: "Generation coordination is unavailable",
                },
            });
            await waitOnExecutionContext(ctx);

            const events = await Promise.all(
                tinybirdRequests.map(async (request) => ({
                    name: new URL(request.url).searchParams.get("name"),
                    body: (await request.json()) as Record<string, unknown>,
                })),
            );
            expect(events).toHaveLength(2);
            expect(JSON.stringify(events)).not.toContain("private-marker");
            const generationEvent = events.find(
                ({ name }) => name === "generation_event_v2",
            )?.body;
            expect(generationEvent?.errorSource).toBe(errorSource);
            expect(generationEvent).toMatchObject({
                responseStatus: 503,
                isBilledUsage: false,
                errorResponseCode: "SERVICE_UNAVAILABLE",
                errorMessage: "Generation coordination is unavailable",
            });
            expect(
                events.find(({ name }) => name === "error_event")?.body,
            ).toMatchObject({
                kind: "server_error",
                status: 503,
                error_code: "SERVICE_UNAVAILABLE",
                message: "Generation coordination is unavailable",
            });
        },
    );

    it("tracks usage after a malformed SSE event", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstream = new Response(
            [
                'data: {"model":"gpt-5-nano","choices":[{"delta":{"content":"hi"}}]}',
                "",
                "data: {invalid json",
                "",
                'data: {"model":"gpt-5-nano","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
                "",
                "data: [DONE]",
                "",
            ].join("\n"),
            { headers: { "content-type": "text/event-stream" } },
        );

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            eventType: "generate.text",
            responseStatus: 200,
            isBilledUsage: true,
            tokenCountPromptText: 10,
            tokenCountCompletionText: 5,
        });
        expect(event.totalPrice).toBeGreaterThan(0);
    });
    it("records a flat provider fee but does not bill text with missing usage", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createHeaderApp(
            { "x-usage-missing": "true" },
            trackingUser,
            200,
            GEMINI_SEARCH_MODEL,
            undefined,
            groundedReply,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: GEMINI_SEARCH_MODEL,
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(2);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            modelUsed: GEMINI_SEARCH_MODEL,
            totalCost: GEMINI_SEARCH_FEE,
            totalPrice: 0,
            errorResponseCode: "usage_missing",
            adjustmentCosts: {
                "google.gemini_3.search_query.v1": GEMINI_SEARCH_FEE,
            },
            adjustmentUnits: {
                "google.gemini_3.search_query.v1": 1,
            },
        });
    });

    it("does not bill the quoted flat fee when a fallback omitted usage", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        await createHeaderApp(
            {
                "x-usage-missing": "true",
                "x-model-used": "openai/gpt-5.4-nano",
                "x-fallback-target": "config.targets[1]",
            },
            trackingUser,
            200,
            GEMINI_SEARCH_MODEL,
            createStaticEntry("openai/gpt-5.4-nano"),
            groundedReply,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: GEMINI_SEARCH_MODEL,
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            isBilledUsage: false,
            responseStatus: 502,
            errorResponseCode: "usage_missing",
            fallbackUsed: true,
            modelUsed: "openai/gpt-5.4-nano",
            totalCost: 0,
            totalPrice: 0,
        });
        expect(event.devPrice).toBeCloseTo(
            GEMINI_SEARCH_FEE *
                getRegistryModelDefinition(GEMINI_SEARCH_MODEL).priceMultiplier,
            12,
        );
    });

    it.each([
        ["stop", "usage_zero"],
        ["content_filter", "content_policy_violation"],
    ])(
        "notes why a text answer ending in %s reported zero tokens, without its content",
        async (finishReason, errorResponseCode) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );

            const ctx = createExecutionContext();
            await createHeaderApp(
                {
                    "x-usage-prompt-text-tokens": "0",
                    "x-usage-completion-text-tokens": "0",
                },
                trackingUser,
                200,
                undefined,
                undefined,
                {
                    choices: [
                        {
                            message: { content: "secret" },
                            finish_reason: finishReason,
                        },
                    ],
                    usage: {
                        prompt_tokens: 0,
                        completion_tokens: 0,
                        details: "private-marker",
                    },
                },
            ).fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        model: "openai/gpt-5.4-nano",
                        stream: false,
                        messages: [{ role: "user", content: "test" }],
                    }),
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );

            await waitOnExecutionContext(ctx);

            const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
            expect(event).toMatchObject({
                responseStatus: 200,
                errorResponseCode,
                totalPrice: 0,
            });
            expect(JSON.parse(event.errorMessage as string)).toEqual({
                finishReason,
                contentChars: 6,
                usage: { prompt_tokens: 0, completion_tokens: 0 },
            });
        },
    );

    it("records a served flat cost without marking a zero-price fallback as billed", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        await createHeaderApp(
            {
                "x-usage-missing": "true",
                "x-model-used": GEMINI_SEARCH_MODEL,
                "x-fallback-target": "config.targets[1]",
            },
            trackingUser,
            200,
            "openai/gpt-5.4-nano",
            createStaticEntry(GEMINI_SEARCH_MODEL),
            groundedReply,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            isBilledUsage: false,
            fallbackUsed: true,
            modelUsed: GEMINI_SEARCH_MODEL,
            totalCost: GEMINI_SEARCH_FEE,
            totalPrice: 0,
            devPrice: 0,
        });
    });

    it("records and deducts the effective long-context price sheet", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const model: ModelVariables["model"] = {
            requested: "openai/gpt-5.4",
            resolved: "openai/gpt-5.4",
            definition: getRegistryModelDefinition("openai/gpt-5.4"),
        };

        const ctx = createExecutionContext();
        const response = await createTestApp(trackingUser, model, undefined, {
            "x-model-used": "openai/gpt-5.4",
            "x-usage-prompt-text-tokens": "272001",
            "x-usage-completion-text-tokens": "1000",
        }).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        const expectedCost = 272_001 * (5 / 1e6) + 1_000 * (22.5 / 1e6);
        const expectedPrice = expectedCost * 0.75;
        expect(event).toMatchObject({
            modelRequested: "openai/gpt-5.4",
            resolvedModelRequested: "openai/gpt-5.4",
            costVariant: "long_context",
            tokenPricePromptText: (5 / 1e6) * 0.75,
            tokenPriceCompletionText: (22.5 / 1e6) * 0.75,
            tokenCountPromptText: 272_001,
            tokenCountCompletionText: 1_000,
            isBilledUsage: true,
            totalCost: expectedCost,
            totalPrice: expectedPrice,
            devPrice: expectedPrice,
        });
    });

    it("does not emit Tinybird generation events for cache hits", async () => {
        const tinybirdFetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("ok"));

        const ctx = createExecutionContext();
        const response = await createHeaderApp(
            { "x-cache": "HIT" },
            trackingUser,
            200,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(response.headers.get("x-cache")).toBe("HIT");
        expect(tinybirdFetch).not.toHaveBeenCalled();
    });

    it("records the resolved model on a failed generation", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        // A provider failure: the fallback runner records the provider call.
        const response = await createHeaderApp(
            {},
            trackingUser,
            502,
            "openai/gpt-5.4-nano",
            createStaticEntry("openai/gpt-5.4-nano"),
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(502);
        expect(tinybirdRequests).toHaveLength(1);
        // modelUsed comes from the resolved model, not the upstream
        // x-model-used header, so error rows attribute the failure instead of
        // falling back to the datasource DEFAULT 'undefined'.
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            responseStatus: 502,
            resolvedModelRequested: "openai/gpt-5.4-nano",
            modelUsed: "openai/gpt-5.4-nano",
            isBilledUsage: false,
        });
    });

    it("does not emit Tinybird generation events for unauthenticated requests", async () => {
        const tinybirdFetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("ok"));

        const ctx = createExecutionContext();
        const response = await createHeaderApp({}, null, 401).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(401);
        expect(tinybirdFetch).not.toHaveBeenCalled();
    });

    it("does not trigger auto top-up while post-deduction pack balance is above threshold", async () => {
        const db = drizzle(env.DB);
        const userId = `track-auto-top-up-${crypto.randomUUID()}`;
        await db.insert(userTable).values({
            id: userId,
            email: `${userId}@test.local`,
            name: "Track Auto Top Up Test",
            tierBalance: 0,
            packBalance: 100,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const [user] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, userId))
            .limit(1);
        if (!user) throw new Error("Expected inserted user");

        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
        const enterFetch = vi.fn<typeof env.ENTER.fetch>(async () =>
            Response.json({ status: "created" }),
        );

        const ctx = createExecutionContext();
        const response = await createTestApp(user).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "cf-connecting-ip": "203.0.113.42",
                },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                ...env,
                ENTER: { fetch: enterFetch },
                ENVIRONMENT: "test",
                PLN_ENTER_TOKEN:
                    "test_internal_token_with_enough_length_for_checks",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as unknown as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(enterFetch).not.toHaveBeenCalled();
    });

    it("calls Enter only on the charge that crosses the low-balance threshold", async () => {
        const db = drizzle(env.DB);
        const userId = `track-low-balance-${crypto.randomUUID()}`;
        await db.insert(userTable).values({
            id: userId,
            email: `${userId}@test.local`,
            name: "Track Low Balance Test",
            tierBalance: 0,
            packBalance: 2,
            lastPackPollen: 10,
            autoTopUpEnabled: false,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const [user] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, userId))
            .limit(1);
        if (!user) throw new Error("Expected inserted user");

        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
        const enterFetch = vi.fn<typeof env.ENTER.fetch>(async () =>
            Response.json({ status: "skipped" }),
        );

        // The first charge takes the balance from 2 to just below it; the
        // second starts below, so only the first one calls Enter.
        for (let i = 0; i < 2; i++) {
            const ctx = createExecutionContext();
            const response = await createTestApp(user).fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "cf-connecting-ip": "203.0.113.42",
                    },
                    body: JSON.stringify({
                        model: "openai/gpt-5.4-nano",
                        stream: false,
                        messages: [{ role: "user", content: `test ${i}` }],
                    }),
                }),
                {
                    ...env,
                    ENTER: { fetch: enterFetch },
                    ENVIRONMENT: "test",
                    PLN_ENTER_TOKEN:
                        "test_internal_token_with_enough_length_for_checks",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as unknown as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(200);
        }

        const [after] = await db
            .select({ packBalance: userTable.packBalance })
            .from(userTable)
            .where(eq(userTable.id, userId));
        expect(after?.packBalance).toBeLessThan(2);
        expect(enterFetch).toHaveBeenCalledTimes(1);
    });

    it("emits the credited community model reward amount", async () => {
        // Settled without a hold (no attempt runs here), so the paid balance pays and the reward lands there.
        const db = drizzle(env.DB);
        const payerId = `track-community-payer-${crypto.randomUUID()}`;
        const ownerId = `track-community-owner-${crypto.randomUUID()}`;
        await db.insert(userTable).values([
            {
                id: payerId,
                email: `${payerId}@test.local`,
                name: "Track Community Payer",
                tierBalance: 0,
                packBalance: 1,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            {
                id: ownerId,
                email: `${ownerId}@test.local`,
                name: "Track Community Owner",
                tierBalance: 0,
                packBalance: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ]);
        const [payer] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, payerId))
            .limit(1);
        if (!payer) throw new Error("Expected inserted payer");

        const endpoint = createCommunityEndpoint(ownerId);
        const model: ModelVariables["model"] = {
            requested: endpoint.modelId,
            resolved: endpoint.modelId,
            definition: communityModelDefinition(endpoint),
            communityEndpoint: endpoint,
        };

        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp(payer, model).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: endpoint.modelId,
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                ...env,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as unknown as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(event).toMatchObject({
            resolvedModelRequested: endpoint.modelId,
            communityModelRewardUserId: ownerId,
            communityModelRewardRate: COMMUNITY_MODEL_REWARD_RATE,
            communityModelRewardAmount: 0.15,
            devPrice: 0.2,
            totalPrice: 0.2,
        });
        expect(event).not.toHaveProperty("communityModelRewardModelId");

        const [owner] = await db
            .select({ packBalance: userTable.packBalance })
            .from(userTable)
            .where(eq(userTable.id, ownerId))
            .limit(1);
        expect(owner?.packBalance).toBeCloseTo(0.15, 10);
    });

    it("charges the price the caller asked for and rewards the rescuer on their own", async () => {
        // Settled without a hold (no attempt runs here), so the paid balance pays and the reward lands there.
        const db = drizzle(env.DB);
        const payerId = `track-fallback-payer-${crypto.randomUUID()}`;
        const primaryOwnerId = `track-fallback-primary-${crypto.randomUUID()}`;
        const fallbackOwnerId = `track-fallback-owner-${crypto.randomUUID()}`;
        await db.insert(userTable).values(
            [payerId, primaryOwnerId, fallbackOwnerId].map((id) => ({
                id,
                email: `${id}@test.local`,
                name: id,
                tierBalance: 0,
                packBalance: id === payerId ? 1 : 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            })),
        );
        const [payer] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, payerId))
            .limit(1);
        if (!payer) throw new Error("Expected inserted payer");

        const primaryEndpoint = createCommunityEndpoint(primaryOwnerId);
        // Half the primary's rates, so the price the caller is charged and the
        // one the reward is paid on are distinguishable.
        const fallbackEndpoint = createCommunityEndpoint(fallbackOwnerId, {
            id: "community-endpoint-fallback",
            modelId: "other-owner/cheap-model",
            name: "cheap-model",
            ...communityEndpointPrices({
                promptTextPrice: 0.00005,
                completionTextPrice: 0.0001,
            }),
        });
        const fallbackEntry = createCommunityEntry(fallbackEndpoint);
        const model: ModelVariables["model"] = {
            requested: primaryEndpoint.modelId,
            resolved: primaryEndpoint.modelId,
            definition: communityModelDefinition(primaryEndpoint),
            communityEndpoint: primaryEndpoint,
            fallbackEntries: [fallbackEntry],
        };

        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp(payer, model, fallbackEntry).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: primaryEndpoint.modelId,
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                ...env,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as unknown as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(event).toMatchObject({
            // The requested model id is still what the caller asked for.
            modelRequested: primaryEndpoint.modelId,
            resolvedModelRequested: primaryEndpoint.modelId,
            modelUsed: fallbackEndpoint.modelId,
            // 1000 × 0.0001 + 500 × 0.0002 — the PRIMARY's rates. The caller
            // bought that listing, so the invoice does not move because a
            // cheaper endpoint happened to be the one that was up.
            devPrice: 0.2,
            totalPrice: 0.2,
            communityModelRewardUserId: fallbackOwnerId,
            communityModelRewardRate: COMMUNITY_MODEL_REWARD_RATE,
            // 0.75 × 0.1 — the rescuer is paid on their OWN listing, not on
            // what the caller paid, so the spread stays with Pollinations.
            communityModelRewardAmount: 0.075,
        });

        const balances = await db
            .select({ id: userTable.id, packBalance: userTable.packBalance })
            .from(userTable)
            .where(eq(userTable.id, fallbackOwnerId))
            .limit(1);
        expect(balances[0]?.packBalance).toBeCloseTo(0.075, 10);
        const [primaryOwner] = await db
            .select({ packBalance: userTable.packBalance })
            .from(userTable)
            .where(eq(userTable.id, primaryOwnerId))
            .limit(1);
        expect(primaryOwner?.packBalance).toBe(0);
    });

    it("rewards a public model owner when their private fallback serves", async () => {
        // Settled without a hold (no attempt runs here), so the paid balance pays and the reward lands there.
        const db = drizzle(env.DB);
        const payerId = `track-private-fallback-payer-${crypto.randomUUID()}`;
        const ownerId = `track-private-fallback-owner-${crypto.randomUUID()}`;
        await db.insert(userTable).values(
            [payerId, ownerId].map((id) => ({
                id,
                email: `${id}@test.local`,
                name: id,
                tierBalance: 0,
                packBalance: id === payerId ? 1 : 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            })),
        );
        const [payer] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, payerId))
            .limit(1);
        if (!payer) throw new Error("Expected inserted payer");

        const primaryEndpoint = createCommunityEndpoint(ownerId);
        const fallbackEndpoint = createCommunityEndpoint(ownerId, {
            id: "community-endpoint-private-fallback",
            modelId: "test-owner/private-fallback",
            name: "private-fallback",
            visibility: "private",
            ...communityEndpointPrices({
                promptTextPrice: 0.00005,
                completionTextPrice: 0.0001,
            }),
        });
        const fallbackEntry = createCommunityEntry(fallbackEndpoint);
        const model: ModelVariables["model"] = {
            requested: primaryEndpoint.modelId,
            resolved: primaryEndpoint.modelId,
            definition: communityModelDefinition(primaryEndpoint),
            communityEndpoint: primaryEndpoint,
            fallbackEntries: [fallbackEntry],
        };

        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp(payer, model, fallbackEntry).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: primaryEndpoint.modelId,
                    stream: false,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                ...env,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as unknown as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(event).toMatchObject({
            resolvedModelRequested: primaryEndpoint.modelId,
            totalPrice: 0.2,
            communityModelRewardUserId: ownerId,
            communityModelRewardRate: COMMUNITY_MODEL_REWARD_RATE,
            communityModelRewardAmount: 0.075,
        });

        const [owner] = await db
            .select({ packBalance: userTable.packBalance })
            .from(userTable)
            .where(eq(userTable.id, ownerId))
            .limit(1);
        expect(owner?.packBalance).toBeCloseTo(0.075, 10);
    });

    it("does not bill image generation that returns a JSON (non-image) content-type", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        // Upstream returned a JSON error body with HTTP 200 instead of an image.
        const upstream = new Response(JSON.stringify({ error: "boom" }), {
            headers: { "content-type": "application/json" },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "GET",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            eventType: "generate.image",
            responseStatus: 200,
            isBilledUsage: false,
            modelUsed: "openai/gpt-5.4-nano",
        });
    });

    it("bills timestamped audio JSON without copying base64 audio into analytics", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstream = Response.json(
            {
                audio_base64: "large-audio-payload",
                alignment: { characters: ["H", "i"] },
            },
            {
                headers: {
                    "x-model-used": "elevenlabs/eleven-v3",
                    "x-usage-completion-audio-tokens": "2",
                    "x-pollinations-response-format": "audio-with-timestamps",
                },
            },
        );

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.audio",
            upstream,
            "elevenlabs/eleven-v3",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(event).toMatchObject({
            eventType: "generate.audio",
            isBilledUsage: true,
            tokenCountCompletionAudio: 2,
            totalPrice: 0.00016,
        });
        expect(JSON.stringify(event)).not.toContain("large-audio-payload");
    });

    it("bills plain-text speech-to-text responses from usage headers", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstream = new Response("hello world", {
            headers: {
                "content-type": "text/plain; charset=utf-8",
                "x-model-used": "assemblyai/universal-3.5-pro",
                "x-usage-prompt-audio-seconds": "6",
            },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.audio",
            upstream,
            "assemblyai/universal-3.5-pro",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            eventType: "generate.audio",
            isBilledUsage: true,
            tokenCountPromptAudioSeconds: 6,
            totalCost: 0.00035,
            totalPrice: 0.00035,
        });
    });

    it("bills Wan reference-video seconds through headers and emits one event", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstream = new Response("video", {
            headers: {
                "content-type": "video/mp4",
                "x-model-used": "alibaba/wan-3.0",
                "x-usage-prompt-video-seconds": "3",
                "x-usage-completion-video-seconds": "5",
            },
        });
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            upstream,
            "alibaba/wan-3.0",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            tokenCountPromptVideoSeconds: 3,
            tokenPricePromptVideoSeconds: 0.068,
            tokenCountCompletionVideoSeconds: 5,
            isBilledUsage: true,
            totalCost: 0.544,
            totalPrice: 0.544,
        });
    });

    it.each([
        [5, 0.125],
        [6.25, 0.15625],
    ])(
        "charges MiniMax Turbo at provider cost for %s reported units",
        async (units, totalCost) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const model = "minimax/minimax-h3-max-turbo";
            const upstream = new Response("video", {
                headers: {
                    "content-type": "video/mp4",
                    ...buildTrackingHeaders(model, {
                        actualModel: model,
                        usage: { completionVideoSeconds: 5 },
                        providerBilling: { units, unitCost: 0.025 },
                    }),
                },
            });
            const balanceBefore = await getUserBalance(
                drizzle(env.DB),
                trackingUser.id,
            );
            const ctx = createExecutionContext();
            const response = await createTrackedResponseApp(
                "generate.image",
                upstream,
                model,
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream", {
                    method: "POST",
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(200);
            expect(tinybirdRequests).toHaveLength(1);
            await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
                modelUsed: model,
                isBilledUsage: true,
                tokenCountCompletionVideoSeconds: 5,
                tokenPriceCompletionVideoSeconds: 0,
                adjustmentUnits: {
                    "fal.minimax_h3_max_turbo.provider_units.v1": units,
                },
                adjustmentCosts: {
                    "fal.minimax_h3_max_turbo.provider_units.v1": totalCost,
                },
                totalCost,
                totalPrice: totalCost,
            });
            const balanceAfter = await getUserBalance(
                drizzle(env.DB),
                trackingUser.id,
            );
            expect(balanceAfter.tierBalance).toBe(balanceBefore.tierBalance);
            expect(balanceAfter.packBalance).toBeCloseTo(
                balanceBefore.packBalance - totalCost,
            );
        },
    );

    it("records a free generation whose provider receipt is zero", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const model = "sandflow/dust-v1-9b";
        const upstream = new Response("glb", {
            headers: {
                "content-type": "model/gltf-binary",
                ...buildTrackingHeaders(model, {
                    actualModel: model,
                    usage: { completionImageTokens: 1 },
                    providerBilling: { units: 0, unitCost: 1 },
                }),
            },
        });
        const balanceBefore = await getUserBalance(
            drizzle(env.DB),
            trackingUser.id,
        );
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            upstream,
            model,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(200);
        // Without this event the catalog sees only the model's failures.
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            modelUsed: model,
            responseStatus: 200,
            totalCost: 0,
            totalPrice: 0,
        });
        expect(await getUserBalance(drizzle(env.DB), trackingUser.id)).toEqual(
            balanceBefore,
        );
    });

    it.each([
        ["missing", undefined],
        ["empty", ""],
        ["blank", " "],
    ])("rejects a provider receipt with %s units", async (_name, units) => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const model = "minimax/minimax-h3-max-turbo";
        const headers = new Headers({
            "content-type": "video/mp4",
            ...buildTrackingHeaders(model, {
                actualModel: model,
                usage: { completionVideoSeconds: 5 },
            }),
            [PROVIDER_BILLING_HEADERS.unitCost]: "0.025",
        });
        if (units !== undefined)
            headers.set(PROVIDER_BILLING_HEADERS.units, units);
        const balanceBefore = await getUserBalance(
            drizzle(env.DB),
            trackingUser.id,
        );
        const ctx = createExecutionContext();
        const run = async () => {
            await createTrackedResponseApp(
                "generate.image",
                new Response("video", { headers }),
                model,
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream", {
                    method: "POST",
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
        };
        // An incomplete receipt must never price a paid generation at zero.
        await expect(run()).rejects.toThrow("Invalid provider billing receipt");
        expect(tinybirdRequests).toHaveLength(0);
        expect(await getUserBalance(drizzle(env.DB), trackingUser.id)).toEqual(
            balanceBefore,
        );
    });

    it("records JSON error usage as provider cost without a wallet debit", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const before = await getUserBalance(drizzle(env.DB), trackingUser.id);
        const rejection = UpstreamError.fromProvider(422, {
            responseBody: JSON.stringify({
                error: { code: "content_policy_violation" },
                usage: {
                    prompt_tokens: 7,
                    completion_tokens: 0,
                    total_tokens: 7,
                },
            }),
        });
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            rejection,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream"),
            {
                ...env,
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(422);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            responseStatus: 422,
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptText: 7,
            tokenCountCompletionText: 0,
        });
        expect(event.totalCost).toBeGreaterThan(0);
        expect(await getUserBalance(drizzle(env.DB), trackingUser.id)).toEqual(
            before,
        );
    });

    it("bills a failed video for the usage the provider charged", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const rejection = UpstreamError.fromProvider(422, {
            message: "The generated video was rejected",
            billedUsage: { completionVideoSeconds: 5 },
        });
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            rejection,
            "x-ai/grok-imagine-video",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "GET",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(422);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as {
            totalPrice: number;
        };
        expect(event).toMatchObject({
            responseStatus: 422,
            isBilledUsage: true,
            tokenCountCompletionVideoSeconds: 5,
        });
        expect(event.totalPrice).toBeGreaterThan(0);
    });

    it("records the provider charge for a lost result without billing it", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const rejection = UpstreamError.fromProvider(422, {
            message: "The generated video could not be downloaded",
            absorbedUsage: { completionVideoSeconds: 5 },
        });
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            rejection,
            "x-ai/grok-imagine-video",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "GET",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(422);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as {
            totalCost: number;
        };
        expect(event).toMatchObject({
            responseStatus: 422,
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountCompletionVideoSeconds: 5,
        });
        expect(event.totalCost).toBeGreaterThan(0);
    });

    it("bills a failed video at the resolution the provider reported", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const failedPrice = async (resolution?: string) => {
            const ctx = createExecutionContext();
            await createTrackedResponseApp(
                "generate.image",
                UpstreamError.fromProvider(502, {
                    message: "The upscaled video could not be downloaded",
                    billedUsage: { completionVideoSeconds: 4 },
                    billedPricingInput: resolution ? { resolution } : undefined,
                }),
                "prunaai/p-video-upscale",
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream"),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            const event = (await tinybirdRequests.at(-1)?.json()) as {
                totalPrice: number;
            };
            return event.totalPrice;
        };
        // The request asked for the default 1080p; Replicate rendered 4K.
        const requested = await failedPrice();
        expect(requested).toBeGreaterThan(0);
        expect(await failedPrice("4k")).toBeCloseTo(requested * 4);
    });

    it("does not bill ordinary TTS when a provider returns JSON with HTTP 200", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstream = Response.json(
            { error: "unexpected provider response" },
            {
                headers: {
                    "x-model-used": "elevenlabs/eleven-v3",
                    "x-usage-completion-audio-tokens": "2",
                },
            },
        );

        const ctx = createExecutionContext();
        await createTrackedResponseApp(
            "generate.audio",
            upstream,
            "elevenlabs/eleven-v3",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            eventType: "generate.audio",
            isBilledUsage: false,
        });
    });

    it("bills 3D generation that returns a model/ content-type", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        // 3D models share the "generate.image" EventType but respond with a
        // model/* content-type (e.g. model/gltf-binary), not image/ or video/.
        const upstream = new Response(new Uint8Array([1, 2, 3]), {
            headers: {
                "content-type": "model/gltf-binary",
                "x-model-used": "triposr",
                "x-usage-completion-image-tokens": "1",
            },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.image",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "GET",
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            eventType: "generate.image",
            responseStatus: 200,
            isBilledUsage: true,
        });
    });

    it("does not bill a streamed text request that returns a non-SSE content-type", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        // stream: true was requested but upstream returned JSON, not SSE.
        const upstream = new Response(JSON.stringify({ error: "boom" }), {
            headers: {
                "content-type": "application/json",
                "x-model-used": "gpt-5-nano-2025-08-07",
                "x-usage-prompt-text-tokens": "1000",
                "x-usage-completion-text-tokens": "500",
            },
        });

        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        await expect(tinybirdRequests[0].json()).resolves.toMatchObject({
            eventType: "generate.text",
            responseStatus: 200,
            isBilledUsage: false,
        });
    });

    it("captures endTime at stream completion so responseTime covers the whole request", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        // 4 chunks × 50ms upstream delay; first-byte capture would record ~0ms.
        const ctx = createExecutionContext();
        const response = await createSseStreamApp(50).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as {
            responseTime: number;
            startTime: string;
            endTime: string;
            tokenCountCompletionText: number;
            modelUsed: string;
            isBilledUsage: boolean;
        };
        expect(event.responseTime).toBeGreaterThanOrEqual(100);
        expect(
            new Date(event.endTime).getTime() -
                new Date(event.startTime).getTime(),
        ).toBeGreaterThanOrEqual(100);
        expect(event.tokenCountCompletionText).toBe(500);
        expect(event.modelUsed).toBe("openai/gpt-5.4-nano");
        expect(event.isBilledUsage).toBe(true);
    });

    it("separates a rescued stream's attempt duration from the full request", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const ctx = createExecutionContext();
        const response = await createSseStreamApp(
            25,
            undefined,
            true,
            trackingUser,
            100,
            Object.assign(new Error("primary unavailable"), {
                status: 503,
                responseBody: JSON.stringify({
                    usage: {
                        prompt_tokens: 7,
                        completion_tokens: 2,
                        total_tokens: 9,
                    },
                }),
            }),
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(2);
        const [primary, fallback] = await Promise.all(
            tinybirdRequests.map(
                async (request) => request.json() as Promise<TinybirdEvent>,
            ),
        );
        expect(primary.isFinal).toBe(false);
        expect(primary).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptText: 7,
            tokenCountCompletionText: 2,
        });
        expect(primary.totalCost).toBeGreaterThan(0);
        expect(primary.attemptResponseTime).toBe(primary.responseTime);
        expect(primary.attemptResponseTime).toBeGreaterThanOrEqual(100);
        expect(fallback.fallbackUsed).toBe(true);
        expect(fallback.isFinal).toBe(true);
        // Includes all streamed chunks, rather than stopping at headers.
        expect(fallback.attemptResponseTime).toBeGreaterThanOrEqual(75);
        expect(
            Number(fallback.responseTime) -
                Number(fallback.attemptResponseTime),
        ).toBeGreaterThanOrEqual(100);
        expect(fallback.tokenCountCompletionText).toBe(500);
        expect(fallback.isBilledUsage).toBe(true);
    });

    it.each([false, true])(
        "handles an opening Mistral stream error through fallback (fallback also fails: %s)",
        async (fallbackFails) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 0, packBalance: 10 },
            });
            const db = drizzle(env.DB);
            const before = await getUserBalance(db, caller.userId);
            const calls: string[] = [];
            const events: Record<string, unknown>[] = [];
            const errors: Record<string, unknown>[] = [];
            const failed =
                'data: {"model":"unknown","choices":[],"error":{"code":503,"message":"Service temporarily unavailable due to high load, please retry.","metadata":{"error_type":"provider_overloaded"}}}\n\n' +
                "data: [DONE]\n\n";
            const succeeded =
                'data: {"choices":[{"index":0,"delta":{"content":"fallback answer"},"finish_reason":null}]}\n\n' +
                'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500,"total_tokens":1500}}\n\n' +
                "data: [DONE]\n\n";
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const request = new Request(input, init);
                    const url = new URL(request.url);
                    if (
                        url.hostname === "portkey.test" ||
                        url.hostname === "openrouter.ai"
                    ) {
                        calls.push(url.hostname);
                        const body = (await request.json()) as Record<
                            string,
                            unknown
                        >;
                        expect(body.stream).toBe(true);
                        return new Response(
                            url.hostname === "portkey.test" || fallbackFails
                                ? failed
                                : succeeded,
                            {
                                headers: {
                                    "content-type": "text/event-stream",
                                },
                            },
                        );
                    }
                    if (url.pathname === "/v0/events") {
                        const rows = (await request.text())
                            .split("\n")
                            .filter(Boolean)
                            .map((line) => JSON.parse(line));
                        if (url.searchParams.get("name") === "error_event")
                            errors.push(...rows);
                        else if (
                            url.searchParams.get("name") ===
                            "generation_event_v2"
                        )
                            events.push(...rows);
                    }
                    return Response.json({ data: [] });
                },
            );
            const bindings = withInlineGenerationCoordinator({
                ...env,
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                OPENROUTER_API_KEY: "test-openrouter-key",
            });
            const ctx = createExecutionContext();
            const prompt = `opening error ${crypto.randomUUID()}`;
            const request = () =>
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "mistralai/mistral-small-4",
                        stream: true,
                        messages: [
                            {
                                role: "user",
                                content: prompt,
                            },
                        ],
                    }),
                });
            const response = await worker.fetch(request(), bindings, ctx);
            const body = await response.text();
            await waitOnExecutionContext(ctx);

            expect(calls).toEqual(["portkey.test", "openrouter.ai"]);
            expect(response.status, body).toBe(fallbackFails ? 503 : 200);
            expect(events).toHaveLength(2);
            expect(events[0]).toMatchObject({
                responseStatus: 503,
                isFinal: false,
                isBilledUsage: false,
            });
            expect(events[1]).toMatchObject({
                modelUsed: "mistralai/mistral-small-4:openrouter",
                responseStatus: fallbackFails ? 503 : 200,
                isFinal: true,
                isBilledUsage: !fallbackFails,
            });
            const after = await getUserBalance(db, caller.userId);
            if (fallbackFails) {
                expect(after).toEqual(before);
                expect(errors).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            upstream_host: "openrouter.ai",
                            upstream_status: 503,
                            status: 503,
                        }),
                    ]),
                );
            } else {
                expect(body).toBe(succeeded);
                expect(
                    events.filter((event) => event.isBilledUsage),
                ).toHaveLength(1);
                expect(before.packBalance - after.packBalance).toBeCloseTo(
                    Number(events[1].totalPrice),
                    10,
                );
                expect(after.tierBalance).toBe(before.tierBalance);
                const cachedCtx = createExecutionContext();
                const cached = await worker.fetch(
                    request(),
                    bindings,
                    cachedCtx,
                );
                expect(cached.headers.get("x-cache")).toBe("HIT");
                await expect(cached.text()).resolves.toBe(succeeded);
                await waitOnExecutionContext(cachedCtx);
                expect(calls).toHaveLength(2);
                expect(events).toHaveLength(2);
                expect(await getUserBalance(db, caller.userId)).toEqual(after);
            }
        },
    );

    it.each(["valid", "missing", "malformed", "recovered"])(
        "settles community Chat with %s usage/delivery and no model metadata",
        async (usageKind) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 0, packBalance: 10 },
            });
            const db = drizzle(env.DB);
            const before = await getUserBalance(db, caller.userId);
            const publisher = `usage-${crypto.randomUUID().slice(0, 8)}`;
            const endpoint = createCommunityEndpoint(
                await createTestUser({ githubUsername: publisher }),
                {
                    id: crypto.randomUUID(),
                    modelId: `${publisher}/test-model`,
                    paidOnly: false,
                    bearerTokenCiphertext: await encryptSecret(
                        "test-upstream-key",
                        env.BETTER_AUTH_SECRET,
                    ),
                },
            );
            await db.insert(communityEndpointTable).values({
                id: endpoint.id,
                ownerUserId: endpoint.ownerUserId,
                name: endpoint.name,
                title: endpoint.title,
                type: "proxy",
                baseUrl: endpoint.baseUrl,
                upstreamModel: endpoint.upstreamModel,
                visibility: "public",
                payload: JSON.stringify({
                    api: "chat_completions",
                    modality: "text",
                    imagePricing: "request",
                    inputModalities: ["text"],
                    perUserRpm: null,
                    fallbacks: [],
                    paidOnly: false,
                    bearerTokenCiphertext: endpoint.bearerTokenCiphertext,
                    prices: communityEndpointPrices(endpoint),
                }),
            });
            await resetGenerationModelRegistryCache(env);
            const model = endpoint.modelId;
            const events: Record<string, unknown>[] = [];
            let upstreamCalls = 0;
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const request = new Request(input, init);
                    const url = new URL(request.url);
                    if (request.url === endpoint.baseUrl) {
                        upstreamCalls++;
                        expect(init?.redirect).toBe("manual");
                        expect(request.headers.get("authorization")).toBe(
                            "Bearer test-upstream-key",
                        );
                        const terminal =
                            usageKind === "missing"
                                ? {}
                                : {
                                      usage: {
                                          prompt_tokens:
                                              usageKind === "malformed"
                                                  ? -1
                                                  : 10,
                                          completion_tokens: 5,
                                          total_tokens: 15,
                                      },
                                  };
                        if (usageKind === "recovered") {
                            return Response.json({
                                choices: [
                                    {
                                        index: 0,
                                        message: {
                                            role: "assistant",
                                            content: "saved result",
                                        },
                                        finish_reason: "stop",
                                    },
                                ],
                                ...terminal,
                            });
                        }
                        return new Response(
                            'data: {"choices":[{"index":0,"delta":{"content":"streamed"},"finish_reason":null}]}\n\n' +
                                `data: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`,
                            {
                                headers: {
                                    "Content-Type": "text/event-stream",
                                },
                            },
                        );
                    }
                    if (url.pathname === "/v0/events") {
                        events.push(
                            ...(await request.text())
                                .split("\n")
                                .filter(Boolean)
                                .map((line) => JSON.parse(line)),
                        );
                    }
                    return Response.json({ data: [] });
                },
            );
            const bindings = withInlineGenerationCoordinator(env);
            const getByName = bindings.GENERATION_COORDINATOR.getByName.bind(
                bindings.GENERATION_COORDINATOR,
            );
            const startAndWait = vi.fn(async (job, body) => {
                await getByName("recovery-test").startAndWait(job, body);
                throw new Error(
                    "RPC connection lost after cache write and settlement",
                );
            });
            if (usageKind === "recovered") {
                bindings.GENERATION_COORDINATOR = {
                    getByName: () => ({
                        startAndWait,
                        join: async () => null,
                    }),
                } as unknown as CloudflareBindings["GENERATION_COORDINATOR"];
            }
            const ctx = createExecutionContext();
            const request = (): Parameters<typeof worker.fetch>[0] =>
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model,
                        stream: usageKind !== "recovered",
                        messages: [
                            { role: "user", content: "stream usage check" },
                        ],
                    }),
                });
            const response = await worker.fetch(request(), bindings, ctx);
            const body = await response.text();
            await waitOnExecutionContext(ctx);
            expect(response.status, body).toBe(200);
            if (usageKind === "recovered") {
                expect(
                    await env.TEXT_BUCKET.head(
                        startAndWait.mock.calls[0][0].cache.key,
                    ),
                ).not.toBeNull();
                const rejoinCtx = createExecutionContext();
                const rejoined = await worker.fetch(
                    request(),
                    bindings,
                    rejoinCtx,
                );
                expect(rejoined.headers.get("x-cache")).toBe("HIT");
                expect(await rejoined.text()).toBe(body);
                await waitOnExecutionContext(rejoinCtx);
            }
            expect(upstreamCalls).toBe(1);
            const after = await getUserBalance(db, caller.userId);
            const rows = events.filter(
                (event) => event.modelRequested === model,
            );
            expect(rows).toHaveLength(1);
            if (usageKind === "valid" || usageKind === "recovered") {
                const expectedPrice = calculateUsageBilling({
                    model,
                    usage: { promptTextTokens: 10, completionTextTokens: 5 },
                    servedBy: communityModelDefinition(endpoint),
                }).price.totalPrice;
                expect(expectedPrice).toBeGreaterThan(0);
                expect(body).not.toContain('"error"');
                expect(rows[0]).toMatchObject({
                    isBilledUsage: true,
                    // A legacy request alias still attributes billing to the canonical ID.
                    modelUsed: communityModelId(publisher, endpoint.name),
                    tokenCountPromptText: 10,
                    tokenCountCompletionText: 5,
                    totalPrice: expectedPrice,
                });
                expect(before.packBalance - after.packBalance).toBeCloseTo(
                    expectedPrice,
                    9,
                );
                if (usageKind === "recovered") {
                    expect(startAndWait).toHaveBeenCalledTimes(1);
                    expect(response.headers.get("x-cache")).toBe("HIT");
                    expect(body).toContain("saved result");
                    expect(
                        events.filter((event) => event.kind === "server_error"),
                    ).toHaveLength(0);
                }
            } else {
                expect(body).toContain('"error"');
                expect(rows[0]).toMatchObject({
                    isBilledUsage: false,
                    totalPrice: 0,
                });
                expect(after.packBalance).toBe(before.packBalance);
            }
        },
    );

    it("bills cache-write tokens reported by a Chat stream", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const model = "anthropic/claude-haiku-4.5";
        const usage = {
            prompt_tokens: 1_000,
            prompt_tokens_details: {
                cached_tokens: 200,
                cache_write_tokens: 100,
            },
            completion_tokens: 500,
            total_tokens: 1_500,
        };
        const upstream = new Response(
            `data: ${JSON.stringify({
                model,
                choices: [],
                usage,
            })}\n\ndata: [DONE]\n\n`,
            {
                headers: {
                    "content-type": "text/event-stream",
                    "x-model-used": model,
                },
            },
        );
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
            model,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "test" }],
                    stream: true,
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        const prices = getPriceDefinitionForModel(
            getRegistryModelDefinition(model),
        );
        const expectedPrice =
            700 * (prices.promptTextTokens ?? 0) +
            200 * (prices.promptCachedTokens ?? 0) +
            100 * (prices.promptCacheWriteTokens ?? 0) +
            500 * (prices.completionTextTokens ?? 0);
        expect(event).toMatchObject({
            tokenCountPromptText: 700,
            tokenCountPromptCached: 200,
            tokenCountPromptCacheWrite: 100,
            tokenCountCompletionText: 500,
            totalPrice: expectedPrice,
            isBilledUsage: true,
        });
    });

    it("keeps video input and image output tokens reported by a Chat stream", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const model = "anthropic/claude-haiku-4.5";
        const usage = {
            prompt_tokens: 1_000,
            prompt_tokens_details: { video_tokens: 900 },
            completion_tokens: 600,
            completion_tokens_details: { image_tokens: 500 },
            total_tokens: 1_600,
        };
        const ctx = createExecutionContext();
        await createTrackedResponseApp(
            "generate.text",
            new Response(
                `data: ${JSON.stringify({ model, choices: [], usage })}\n\ndata: [DONE]\n\n`,
                {
                    headers: {
                        "content-type": "text/event-stream",
                        "x-model-used": model,
                    },
                },
            ),
            model,
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "test" }],
                    stream: true,
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(tinybirdRequests).toHaveLength(1);
        expect(await tinybirdRequests[0].json()).toMatchObject({
            tokenCountPromptText: 100,
            tokenCountPromptVideo: 900,
            tokenCountCompletionText: 100,
            tokenCountCompletionImage: 500,
        });
    });

    it("bills direct Responses stream terminal usage exactly once", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const upstreamResponse = {
            object: "response",
            model: "upstream-model",
            status: "completed",
            usage: {
                input_tokens: 1000,
                input_tokens_details: { cached_tokens: 200 },
                output_tokens: 500,
                output_tokens_details: { reasoning_tokens: 100 },
                total_tokens: 1500,
            },
        };
        const upstream = new Response(
            `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: upstreamResponse,
            })}\n\n`,
            {
                headers: {
                    "content-type": "text/event-stream",
                    "x-model-used": "openai/gpt-5.4-nano",
                },
            },
        );
        const ctx = createExecutionContext();
        const response = await createTrackedResponseApp(
            "generate.text",
            upstream,
            "openai/gpt-5.4-nano",
            "responses",
        ).fetch(
            new Request("https://gen.pollinations.ai/upstream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    input: "test",
                    stream: true,
                }),
            }),
            {
                DB: env.DB,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(1);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            eventType: "generate.text",
            modelUsed: "openai/gpt-5.4-nano",
            tokenCountPromptText: 800,
            tokenCountPromptCached: 200,
            tokenCountCompletionText: 400,
            tokenCountCompletionReasoning: 100,
            isBilledUsage: true,
        });
        expect(event.totalPrice).toBeGreaterThan(0);
    });

    // A second terminal must not add searches or replace a reported cost.
    it.each([
        {
            route: "Sonar searches",
            model: "perplexity/sonar",
            usage: (outputTokens: number, searches: number) => ({
                input_tokens: 10,
                output_tokens: outputTokens,
                total_tokens: 10 + outputTokens,
                tool_calls_details: { search_web: { invocation: searches } },
            }),
            first: [1100, 1],
            second: [100, 2],
            price: 0.0052525,
        },
        {
            route: "OpenRouter reported cost",
            model: "mistralai/mistral-5-flash",
            usage: (outputTokens: number, cost: number) => ({
                input_tokens: 10,
                output_tokens: outputTokens,
                total_tokens: 10 + outputTokens,
                cost,
            }),
            first: [100, 0.001],
            second: [999, 0.009],
            price: 0.001 * 1.055,
        },
    ] as const)(
        "bills a direct Responses stream's first terminal: $route",
        async ({ model, usage, first, second, price }) => {
            const tinybirdRequests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    tinybirdRequests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const terminal = ([tokens, extra]: readonly [number, number]) =>
                `event: response.completed\ndata: ${JSON.stringify({
                    type: "response.completed",
                    response: {
                        object: "response",
                        model,
                        status: "completed",
                        usage: usage(tokens, extra),
                    },
                })}\n\n`;
            const upstream = new Response(terminal(first) + terminal(second), {
                headers: {
                    "content-type": "text/event-stream",
                    "x-model-used": model,
                },
            });
            const ctx = createExecutionContext();
            const response = await createTrackedResponseApp(
                "generate.text",
                upstream,
                model,
                "responses",
            ).fetch(
                new Request("https://gen.pollinations.ai/upstream", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        model,
                        input: "test",
                        stream: true,
                    }),
                }),
                {
                    DB: env.DB,
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    BETTER_AUTH_SECRET: "test_secret",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(200);
            expect(tinybirdRequests).toHaveLength(1);
            const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
            expect(event).toMatchObject({
                isBilledUsage: true,
                tokenCountCompletionText: first[0],
            });
            expect(event.totalPrice).toBeCloseTo(price, 9);
        },
    );

    it("marks a community endpoint stream that ended without usage", async () => {
        const db = drizzle(env.DB);
        const payerId = `track-community-payer-${crypto.randomUUID()}`;
        const ownerId = `track-community-owner-${crypto.randomUUID()}`;
        await db.insert(userTable).values([
            {
                id: payerId,
                email: `${payerId}@test.local`,
                name: "Track Community Payer",
                tierBalance: 1,
                packBalance: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            {
                id: ownerId,
                email: `${ownerId}@test.local`,
                name: "Track Community Owner",
                tierBalance: 0,
                packBalance: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ]);
        const [payer] = await db
            .select()
            .from(userTable)
            .where(eq(userTable.id, payerId))
            .limit(1);
        if (!payer) throw new Error("Expected inserted payer");

        const endpoint = createCommunityEndpoint(ownerId);
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createSseStreamApp(
            0,
            {
                requested: endpoint.modelId,
                resolved: endpoint.modelId,
                definition: communityModelDefinition(endpoint),
                communityEndpoint: endpoint,
            },
            false,
            payer,
        ).fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: endpoint.modelId,
                    stream: true,
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                ...env,
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                BETTER_AUTH_SECRET: "test_secret",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as unknown as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);
        expect(tinybirdRequests).toHaveLength(2);
        const event = (await tinybirdRequests[0].json()) as TinybirdEvent;
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            totalPrice: 0,
            errorResponseCode: "usage_missing",
        });
        const error = await tinybirdRequests[1].json();
        expect(error).toMatchObject({ error_code: "usage_missing" });
        expect(error).not.toHaveProperty("upstream_body");

        const [after] = await db
            .select({ tierBalance: userTable.tierBalance })
            .from(userTable)
            .where(eq(userTable.id, payerId))
            .limit(1);
        expect(after?.tierBalance).toBe(1);
    });

    it("records fallbackUsed=true for a non-primary target", async () => {
        const event = await captureFallbackEvent({
            "x-fallback-target": "config.targets[1]",
        });
        expect(event.fallbackUsed).toBe(true);
    });

    it("records fallbackUsed=false for the primary target", async () => {
        const event = await captureFallbackEvent({
            "x-fallback-target": "config.targets[0]",
        });
        expect(event.fallbackUsed).toBe(false);
    });

    it("records fallbackUsed=false when no fallback header is present", async () => {
        const event = await captureFallbackEvent({});
        expect(event.fallbackUsed).toBe(false);
    });
});

function requestTrackingFixture(
    streamRequested = false,
    model: ModelName = "openai/gpt-5.4-nano",
    streamProtocol?: StreamProtocol,
) {
    const definition = getRegistryModelDefinition(model);
    const modelCostDefinition = definition.cost;
    const modelPriceDefinition = getPriceDefinitionForModel(definition);
    if (!modelCostDefinition || !modelPriceDefinition) {
        throw new Error(`Missing cost/price definition for ${model}`);
    }
    return {
        modelRequested: model,
        resolvedModelRequested: model,
        modelProvider: definition.provider,
        modelDefinition: definition,
        modelCostDefinition,
        modelPriceDefinition,
        streamRequested,
        streamProtocol,
    };
}

function candidateFixture(
    model: ModelName = "openai/gpt-5.4-nano",
): FallbackCandidate {
    return {
        id: model,
        definition: getRegistryModelDefinition(model),
    };
}

describe("trackResponse provider-charged failures", () => {
    it("bills a failed Vercel search at the charge Vercel reported", async () => {
        const model = await resolveModelDefinition(
            "gemini-search",
            "generate.text",
            env,
        );
        const candidate = fallbackCandidates(model).find(
            (entry) => entry.definition?.provider === "vercel",
        );
        if (!candidate?.definition) throw new Error("Missing Vercel route");
        const search = {
            choices: [{ message: { role: "assistant", content: "" } }],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                total_tokens: 120,
                cost: 0.007,
            },
        };
        const tracking = await trackResponse(
            "generate.text",
            {
                ...requestTrackingFixture(
                    false,
                    "google/gemini-2.5-flash-lite:search",
                ),
                modelRequested: model.requested,
            },
            new Response(null, { status: 502 }),
            candidate,
            undefined,
            new UpstreamError(502, {
                message: "Vercel search returned no answer to format",
                billedUsage: openaiUsageToUsage(search.usage),
                billedOutput: search,
            }),
        );
        expect(tracking.isBilledUsage).toBe(true);
        expect(tracking.cost?.totalCost).toBeCloseTo(0.007, 12);
        // The listing marks up the reported charge by OpenRouter's 5.5% fee.
        expect(tracking.price?.totalPrice).toBeCloseTo(0.007 * 1.055, 12);
    });
});

describe("trackResponse modelUsed", () => {
    it("bills the caller-selected model at its own price, not the first model's", async () => {
        const model = await resolveModelDefinition(
            "openai-fast,qwen3.7-flash",
            "generate.text",
            env,
        );
        const candidate = fallbackCandidates(model).find(
            (entry) => entry.id === "qwen/qwen3.7-flash",
        );
        expect(candidate).toBeDefined();
        if (!candidate?.definition)
            throw new Error("Missing caller-selected model");
        const tracking = await trackResponse(
            "generate.text",
            {
                ...requestTrackingFixture(false, "openai/gpt-5-nano"),
                modelRequested: model.requested,
            },
            Response.json(
                { choices: [] },
                {
                    headers: {
                        "x-model-used": "qwen/qwen3.7-flash",
                        "x-usage-prompt-cached-tokens": "1000000",
                        "x-usage-prompt-cache-type": "ephemeral",
                    },
                },
            ),
            candidate,
        );
        const definition = candidate.definition;
        const expected = calculateUsageBilling({
            model: candidate.id,
            usage: { promptCachedTokens: 1_000_000 },
            servedBy: definition,
            input: { hasExplicitCacheHit: true },
        });
        expect(tracking.cost?.totalCost).toBeCloseTo(
            expected.cost.totalCost,
            12,
        );
        expect(tracking.price?.totalPrice).toBeCloseTo(
            expected.price.totalPrice,
            12,
        );
        expect(tracking.modelUsed).toBe("qwen/qwen3.7-flash");
    });

    it.each([
        "not JSON",
        "null",
        JSON.stringify({ error: { message: "blocked" } }),
        JSON.stringify({ usage: { prompt_tokens: 7, total_tokens: 7 } }),
        JSON.stringify({
            usage: { prompt_tokens: -1, completion_tokens: 0, total_tokens: 0 },
        }),
    ])(
        "does not fabricate cost from invalid JSON error usage: %s",
        async (responseBody) => {
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(),
                new Response(null, { status: 422 }),
                candidateFixture(),
                undefined,
                UpstreamError.fromProvider(422, { responseBody }),
            );
            expect(tracking.isBilledUsage).toBe(false);
            expect(tracking.usage).toBeUndefined();
            expect(tracking.cost).toBeUndefined();
        },
    );

    it.each(["HTTP", "SSE"] as const)(
        "tracks valid %s Responses error usage without billing it",
        async (transport) => {
            const model = "openai/gpt-6.3-astra";
            const body = JSON.stringify({
                message: "provider failed",
                usage: {
                    input_tokens: 1000,
                    input_tokens_details: {
                        audio_tokens: 200,
                        video_tokens: 300,
                    },
                    output_tokens: 0,
                    total_tokens: 1000,
                },
            });
            const stream = transport === "SSE";
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(stream, model, "responses"),
                stream
                    ? new Response(`event: error\ndata: ${body}\n\n`, {
                          headers: {
                              "content-type": "text/event-stream",
                              "x-model-used": model,
                          },
                      })
                    : new Response(null, { status: 502 }),
                candidateFixture(model),
                undefined,
                stream
                    ? undefined
                    : UpstreamError.fromProvider(502, { responseBody: body }),
            );
            expect(tracking.isBilledUsage).toBe(false);
            expect(tracking.usage).toMatchObject({
                promptTextTokens: 500,
                promptAudioTokens: 200,
                promptVideoTokens: 300,
            });
            expect(tracking.cost?.totalCost).toBeCloseTo(0.008, 12);
        },
    );

    it("prices JSON error usage by the attempted route and preserves cache metadata", async () => {
        const model = "qwen/qwen3.8-max" as const;
        const candidate = candidateFixture(model);
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(),
            new Response(null, { status: 422 }),
            candidate,
            undefined,
            UpstreamError.fromProvider(422, {
                responseBody: JSON.stringify({
                    model: "untrusted-upstream-model-name",
                    usage: {
                        prompt_tokens: 1000,
                        completion_tokens: 0,
                        total_tokens: 1000,
                        prompt_tokens_details: {
                            cached_tokens: 1000,
                            cache_type: "ephemeral",
                        },
                    },
                }),
            }),
        );
        expect(tracking).toMatchObject({
            isBilledUsage: false,
            modelUsed: model,
            fallbackUsed: true,
            usage: { promptCachedTokens: 1000 },
        });
        expect(tracking.cost?.totalCost).toBe(
            calculateUsageBilling({
                model: "openai/gpt-5.4-nano",
                usage: { promptCachedTokens: 1000 },
                servedBy: getRegistryModelDefinition(model),
                quotedBy: getRegistryModelDefinition("openai/gpt-5.4-nano"),
                input: { hasExplicitCacheHit: true },
            }).cost.totalCost,
        );
    });

    it("attributes a failed generation to the resolved model", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(),
            new Response("upstream exploded", { status: 502 }),
            candidateFixture(),
        );
        expect(tracking).toMatchObject({
            responseStatus: 502,
            cacheHit: false,
            isBilledUsage: false,
            modelUsed: "openai/gpt-5.4-nano",
        });
    });

    it("attributes an unexpected content-type to the attempted route", async () => {
        const tracking = await trackResponse(
            "generate.image",
            requestTrackingFixture(),
            // A JSON error body served with HTTP 200 instead of an image.
            Response.json({ error: "boom" }),
            { ...candidateFixture(), id: "internal-fallback" },
        );
        expect(tracking).toMatchObject({
            responseStatus: 200,
            isBilledUsage: false,
            modelUsed: "internal-fallback",
        });
    });

    it("attributes a 200 with unextractable usage to the resolved model", async () => {
        // A well-formed SSE stream that never carries a usage object, so
        // extraction returns no ModelUsage and the request is not billed.
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(
                'data: {"model":"gpt-5-nano","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
                { headers: { "content-type": "text/event-stream" } },
            ),
            candidateFixture(),
        );
        expect(tracking).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            modelUsed: "openai/gpt-5.4-nano",
            errorTracking: { errorResponseCode: "usage_missing" },
        });
    });

    it("preserves stream-read errors without billing earlier valid usage", async () => {
        const error = {
            message: "upstream connection reset",
            type: "upstream_error",
            code: "upstream_stream_error",
        };
        const events = [
            {
                choices: [],
                usage: {
                    prompt_tokens: 10,
                    completion_tokens: 20,
                    total_tokens: 30,
                },
            },
            { error },
        ];
        const body = `${events
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join("")}data: [DONE]\n\n`;
        const stream = new Response(body).body;
        if (!stream) throw new Error("Missing test stream");
        const validated = requireChatStreamUsage(stream);
        const [client, billing] = validated.tee();
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(billing, {
                headers: { "content-type": "text/event-stream" },
            }),
            candidateFixture(),
        );
        expect(await new Response(client).text()).toBe(body);
        expect(tracking).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            errorTracking: {
                errorResponseCode: "upstream_stream_error",
                errorMessage: expect.not.stringContaining(error.message),
            },
            streamSummary: { chunks: events.length },
        });
    });

    it.each([400, 429, 502])(
        "tracks a streamed agent model rejection (%i) through Responses and Chat",
        async (status) => {
            const request = PromptAgentResponsesRequestSchema.parse({
                model: crypto.randomUUID(),
                input: "hello",
                stream: true,
            });
            const response = await handlePromptAgentResponsesRequest(
                request,
                new AbortController().signal,
                {
                    config: {
                        systemPrompt: "Answer briefly",
                        baseModel: "openai-fast",
                        mcpServers: [],
                    },
                    genBaseUrl: "https://gen.test",
                    apiKey: "ag_test",
                    fetcher: async () =>
                        Response.json(
                            { error: { message: "Request rejected" } },
                            { status },
                        ),
                },
            );
            const source = response.clone().body;
            if (!source) throw new Error("Missing agent stream");
            const chat = new Response(
                responsesToChatStream(source, request.model),
                {
                    headers: response.headers,
                },
            );
            for (const stream of [response, chat]) {
                const tracking = await trackResponse(
                    "generate.text",
                    requestTrackingFixture(true),
                    stream,
                    candidateFixture(),
                );
                expect(tracking).toMatchObject({
                    responseStatus: status,
                    isBilledUsage: false,
                    errorTracking: {
                        errorResponseCode: "agent_error",
                        errorMessage: "agent_error",
                    },
                });
            }
        },
    );

    it("classifies choice errors without keeping their messages", async () => {
        const error = {
            message: "tool call aborted: rate limited",
            code: "agent_error",
        };
        const body = `data: ${JSON.stringify({
            choices: [{ finish_reason: "error", error }],
            usage: {
                prompt_tokens: 10,
                completion_tokens: 0,
                total_tokens: 10,
            },
        })}\n\ndata: [DONE]\n\n`;
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(body, {
                headers: { "content-type": "text/event-stream" },
            }),
            candidateFixture(),
        );
        expect(tracking).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            errorTracking: {
                errorResponseCode: "agent_error",
                errorMessage: expect.not.stringContaining(error.message),
            },
        });
    });

    it("discards free-form codes and messages on terminal stream errors", async () => {
        const error = {
            message: "Agent reused a tool call ID",
            type: "upstream_error",
            code: "private-marker",
        };
        const body = `data: ${JSON.stringify({
            choices: [],
            usage: {
                prompt_tokens: 10,
                completion_tokens: 20,
                total_tokens: 30,
            },
        })}\n\ndata: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`;
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(body, {
                headers: { "content-type": "text/event-stream" },
            }),
            candidateFixture(),
        );
        expect(tracking).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            errorTracking: {
                errorResponseCode: "upstream_finish_reason_error",
                errorMessage:
                    "Upstream ended generation with finish_reason=error",
            },
        });
    });

    it("only keeps stream counts and completion state, even for oversized terminal errors", () => {
        const streamEvents = [
            { content: "x".repeat(20_000) },
            { error: { message: "terminal detail" } },
        ];
        expect(summarizeStreamForLog({ streamEvents })).toEqual({
            chunks: 2,
            doneSeen: false,
        });
        expect(
            summarizeStreamForLog({ error: "provider detail" }),
        ).toBeUndefined();
    });

    it("does not attribute a model to a cache hit", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(),
            Response.json({ choices: [] }, { headers: { "x-cache": "HIT" } }),
            candidateFixture(),
        );
        expect(tracking.cacheHit).toBe(true);
        expect(tracking.isBilledUsage).toBe(false);
        expect(tracking.responseStatus).toBe(200);
        expect(tracking.modelUsed).toBeUndefined();
    });

    it("keeps Qwen Max's OpenRouter fallback cost separate from the direct explicit-cache quote", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(false, "qwen/qwen3.8-max"),
            Response.json(
                { choices: [] },
                {
                    headers: {
                        "x-model-used": "qwen/qwen3.8-max:openrouter:alibaba",
                        "x-usage-prompt-cached-tokens": "1000000",
                        "x-usage-prompt-cache-type": "ephemeral",
                    },
                },
            ),
            candidateFixture("qwen/qwen3.8-max:openrouter:alibaba"),
        );
        expect(tracking.cost?.totalCost).toBeCloseTo(0.25 * 1.055, 12);
        expect(tracking.price?.totalPrice).toBeCloseTo(0.17, 12);
    });

    it.each([
        ["qwen/qwen3.7-flash", "context_256k_explicit_cache", 0.02, 0.04],
        ["qwen/qwen3.8-max", "explicit_cache", 0.17, 0.25],
        ["qwen/qwen3.8-max-0902", "explicit_cache", 0.17, 0.25],
    ] as const)(
        "prices %s explicit-cache hits from response metadata",
        async (model, variant, explicitRate, _implicitRate) => {
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(false, model),
                Response.json(
                    { choices: [] },
                    {
                        headers: {
                            "x-model-used": model,
                            "x-usage-prompt-cached-tokens": "1000000",
                            "x-usage-prompt-cache-type": "ephemeral",
                        },
                    },
                ),
                candidateFixture(model),
            );

            // Both the quote and serving cost use the direct explicit-cache rate.
            expect(tracking.costVariant).toBe(variant);
            expect(tracking.cost?.totalCost).toBeCloseTo(explicitRate, 12);
            expect(tracking.price?.totalPrice).toBeCloseTo(explicitRate, 12);
        },
    );

    it.each([
        ["qwen/qwen3.7-flash", "context_256k_explicit_cache", 0.02, 0.04],
        ["qwen/qwen3.8-max", "explicit_cache", 0.17, 0.25],
        ["qwen/qwen3.8-max-0902", "explicit_cache", 0.17, 0.25],
    ] as const)(
        "uses %s implicit rate unless the response confirms an explicit hit",
        async (model, _variant, _explicitRate, implicitRate) => {
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(false, model),
                Response.json(
                    { choices: [] },
                    {
                        headers: {
                            "x-model-used": model,
                            "x-usage-prompt-cached-tokens": "1000000",
                        },
                    },
                ),
                candidateFixture(model),
                // Even a stale request-side hint must not override what the
                // provider actually reported on the response.
                { hasExplicitCacheHit: true },
            );

            expect(tracking.cost?.totalCost).toBeCloseTo(implicitRate, 12);
            expect(tracking.price?.totalPrice).toBeCloseTo(implicitRate, 12);
        },
    );

    it.each([
        ["qwen/qwen3.7-flash", "context_256k_explicit_cache", 0.02, 0.04],
        ["qwen/qwen3.8-max", "explicit_cache", 0.17, 0.25],
        ["qwen/qwen3.8-max-0902", "explicit_cache", 0.17, 0.25],
    ] as const)(
        "prices streamed %s explicit-cache hits from terminal usage",
        async (model, variant, explicitRate, _implicitRate) => {
            const usageEvent = JSON.stringify({
                model: model,
                choices: [],
                usage: {
                    prompt_tokens: 1_000_000,
                    completion_tokens: 0,
                    total_tokens: 1_000_000,
                    prompt_tokens_details: {
                        cached_tokens: 1_000_000,
                        cache_type: "ephemeral",
                    },
                },
            });
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(true, model),
                new Response(`data: ${usageEvent}\n\ndata: [DONE]\n\n`, {
                    headers: {
                        "content-type": "text/event-stream",
                        "x-model-used": model,
                    },
                }),
                candidateFixture(model),
            );

            expect(tracking.costVariant).toBe(variant);
            expect(tracking.cost?.totalCost).toBeCloseTo(explicitRate, 12);
            expect(tracking.price?.totalPrice).toBeCloseTo(explicitRate, 12);
        },
    );
});

describe("trackResponse missing usage", () => {
    it.each([
        [false, true],
        [false, false],
        [true, true],
    ])(
        "classifies content_filter without changing usage billing (usage present: %s, [DONE] sent: %s)",
        async (hasUsage, done) => {
            const event = {
                model: "openai/gpt-5.4-nano",
                choices: [{ delta: {}, finish_reason: "content_filter" }],
                usage: hasUsage
                    ? {
                          prompt_tokens: 2,
                          completion_tokens: 1,
                          total_tokens: 3,
                      }
                    : null,
            };
            const upstream = new Blob([
                `data: ${JSON.stringify(event)}\n\n${done ? "data: [DONE]\n\n" : ""}`,
            ]).stream();
            const [client, tracked] = requireChatStreamUsage(upstream).tee();
            const [clientBody, tracking] = await Promise.all([
                new Response(client).text(),
                trackResponse(
                    "generate.text",
                    requestTrackingFixture(true),
                    new Response(tracked, {
                        headers: { "content-type": "text/event-stream" },
                    }),
                    candidateFixture(),
                ),
            ]);
            // The client sees the same rejection that tracking records.
            expect(clientBody).not.toContain("usage_missing");
            if (hasUsage) expect(clientBody).toContain("data: [DONE]");
            else {
                expect(clientBody).toContain(
                    '"code":"content_policy_violation"',
                );
                expect(clientBody).not.toContain("[DONE]");
            }
            expect(tracking.responseStatus).toBe(hasUsage ? 200 : 422);
            expect(tracking.isBilledUsage).toBe(hasUsage);
            expect(tracking.errorTracking?.errorResponseCode).toBe(
                hasUsage ? undefined : "content_policy_violation",
            );
            if (hasUsage) expect(tracking.cost?.totalCost).toBeGreaterThan(0);
            else expect(tracking.cost?.totalCost).toBe(0);
        },
    );

    // OpenRouter's Responses skin keeps its typed error class beside `error`.
    it.each([
        ["JSON", "refusal", 422],
        ["SSE", "refusal", 422],
        ["JSON", "permission_denied", 502],
        ["SSE", "permission_denied", 502],
    ])(
        "records an OpenRouter Responses %s failure typed %s",
        async (transport, errorType, status) => {
            const failed = {
                id: "resp_1",
                object: "response",
                status: "failed",
                output: [],
                error: {
                    code: "server_error",
                    // The type decides, whatever the wording says.
                    message:
                        errorType === "refusal"
                            ? "Provider returned error"
                            : "Request blocked by the content filter",
                },
                error_type: errorType,
            };
            const response =
                transport === "JSON"
                    ? Response.json(failed, {
                          headers: { "x-model-used": "openai/gpt-5.4-nano" },
                      })
                    : new Response(
                          `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: failed })}\n\n`,
                          { headers: { "content-type": "text/event-stream" } },
                      );
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(transport === "SSE"),
                response,
                candidateFixture(),
            );
            expect(tracking.responseStatus).toBe(status);
            expect(tracking.isBilledUsage).toBe(false);
        },
    );

    it("rejects a filtered JSON completion without usage as a content policy error", () => {
        let error: unknown;
        try {
            requireChatCompletionUsage({
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: null },
                        finish_reason: "content_filter",
                    },
                ],
            } as Parameters<typeof requireChatCompletionUsage>[0]);
        } catch (caught) {
            error = caught;
        }
        expect(error).toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
        });
        // A moderation rejection must not move on to another provider.
        expect(isRetryableFallbackError(error)).toBe(false);
    });

    it("does not bill earlier usage when the stream subsequently fails validation", async () => {
        const event = {
            model: "openai/gpt-5.4-nano",
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        };
        // Usage arrived, but the provider disconnected without [DONE].
        const upstream = new Blob([
            `data: ${JSON.stringify(event)}\n\n`,
        ]).stream();
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(requireChatStreamUsage(upstream), {
                headers: { "content-type": "text/event-stream" },
            }),
            candidateFixture(),
        );
        expect(tracking.responseStatus).toBe(502);
        expect(tracking.isBilledUsage).toBe(false);
        expect(tracking.cost?.totalCost).toBeGreaterThan(0);
        expect(tracking.errorTracking?.errorResponseCode).toBe("usage_missing");
        expect(tracking.streamSummary).toMatchObject({
            chunks: 2,
            doneSeen: false,
        });
    });

    it("records that [DONE] arrived when the validator rejects a stream there", async () => {
        const chunk = {
            choices: [{ delta: { content: "partial" }, finish_reason: null }],
        };
        // The validator swallows this [DONE]; the tracker must still see it.
        const upstream = new Blob([
            `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        ]).stream();
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            new Response(requireChatStreamUsage(upstream), {
                headers: { "content-type": "text/event-stream" },
            }),
            candidateFixture(),
        );
        expect(tracking.responseStatus).toBe(502);
        expect(tracking.errorTracking?.errorResponseCode).toBe("usage_missing");
        expect(tracking.streamSummary).toMatchObject({
            chunks: 2,
            doneSeen: true,
        });
    });

    it.each([
        { choices: null },
        { choices: [{ content_filter_results: "unrecognized metadata" }] },
        { prompt_filter_results: [{}] },
    ])(
        "does not mistake valid usage for a failure because of unrelated metadata: %j",
        async (metadata) => {
            const event = {
                model: "openai/gpt-5.4-nano",
                ...metadata,
                usage: {
                    prompt_tokens: 2,
                    completion_tokens: 1,
                    total_tokens: 3,
                },
            };
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(true),
                new Response(
                    `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
                    {
                        headers: { "content-type": "text/event-stream" },
                    },
                ),
                candidateFixture(),
            );
            expect(tracking.responseStatus).toBe(200);
            expect(tracking.isBilledUsage).toBe(true);
            expect(tracking.errorTracking).toBeUndefined();
        },
    );

    const emptyStream = () =>
        new Response("data: [DONE]\n\n", {
            headers: { "content-type": "text/event-stream" },
        });

    it("marks a text response that carried no billable usage at all", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true),
            emptyStream(),
            candidateFixture(),
        );
        expect(tracking.isBilledUsage).toBe(false);
        expect(tracking.errorTracking).toMatchObject({
            errorResponseCode: "usage_missing",
        });
        // Reserved for upstream hostnames; the provider is already on the row.
        expect(tracking.errorTracking?.errorSource).toBeUndefined();
    });

    it("retains a knowable provider fee without billing incomplete text", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true, GEMINI_SEARCH_MODEL),
            new Response(
                `data: ${JSON.stringify(groundedReply)}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
            ),
            candidateFixture(GEMINI_SEARCH_MODEL),
        );
        expect(tracking.isBilledUsage).toBe(false);
        expect(tracking.responseStatus).toBe(502);
        expect(tracking.cost?.totalCost).toBeGreaterThan(0);
        expect(tracking.errorTracking?.errorResponseCode).toBe("usage_missing");
    });
});

describe("trackResponse community proxy usage", () => {
    // Cheap enough that both token ceilings stay under the price ceiling.
    const proxy = createCommunityEndpoint("proxy-usage-owner", {
        promptTextPrice: 0.000001,
        completionTextPrice: 0.000002,
    });
    const agent: CommunityEndpointRuntime = {
        ...proxy,
        type: "endpoint_agent",
    };
    const served = (endpoint: CommunityEndpointRuntime): FallbackCandidate => ({
        id: endpoint.modelId,
        definition: communityModelDefinition(endpoint),
        communityEndpoint: endpoint,
    });
    const json = (usage: Record<string, string>) =>
        Response.json(
            { choices: [] },
            { headers: { "x-model-used": proxy.modelId, ...usage } },
        );
    const stream = (body: string) =>
        new Response(body, {
            headers: { "content-type": "text/event-stream" },
        });
    const overCompletion = { "x-usage-completion-text-tokens": "200001" };
    // A field the Responses usage schema does not check.
    const cacheWrites = (count: unknown) => () =>
        stream(
            `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: {
                    object: "response",
                    model: "upstream-test-model",
                    status: "completed",
                    usage: {
                        input_tokens: 1,
                        output_tokens: 1,
                        total_tokens: 2,
                        input_tokens_details: {
                            cache_creation_input_tokens: count,
                        },
                    },
                },
            })}\n\n`,
        );

    it.each<[string, () => Response, StreamProtocol?]>([
        ["Chat JSON completion tokens", () => json(overCompletion)],
        [
            "reasoning added to visible output",
            () =>
                json({
                    "x-usage-completion-text-tokens": "150000",
                    "x-usage-completion-reasoning-tokens": "50001",
                }),
        ],
        [
            "cached prompt tokens",
            () =>
                json({
                    "x-usage-prompt-text-tokens": "1",
                    "x-usage-prompt-cached-tokens": "2000000",
                }),
        ],
        [
            "a Chat stream's terminal usage",
            () =>
                stream(
                    `data: ${JSON.stringify({
                        model: "upstream-test-model",
                        choices: [],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 200_001,
                            total_tokens: 200_011,
                        },
                    })}\n\ndata: [DONE]\n\n`,
                ),
        ],
        [
            "a Responses stream's terminal usage",
            () =>
                stream(
                    `event: response.completed\ndata: ${JSON.stringify({
                        type: "response.completed",
                        response: {
                            object: "response",
                            model: "upstream-test-model",
                            status: "completed",
                            usage: {
                                input_tokens: 10,
                                output_tokens: 200_001,
                                total_tokens: 200_011,
                            },
                        },
                    })}\n\n`,
                ),
            "responses",
        ],
        // A counter that is not a number is not within the ceiling either.
        ["a count that is not a number", cacheWrites("bad"), "responses"],
        // Read as 2,000,001 prompt tokens less 2,000,000 cache writes: a sum
        // of 1, billed as the 2,000,001.
        [
            "a negative count that cancels the rest",
            cacheWrites(-2_000_000),
            "responses",
        ],
    ])(
        "does not bill a proxy past the ceiling: %s",
        async (_name, response, streamProtocol) => {
            const reply = response();
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(
                    reply.headers.get("content-type") === "text/event-stream",
                    undefined,
                    streamProtocol,
                ),
                reply,
                served(proxy),
            );
            expect(tracking).toMatchObject({
                responseStatus: 502,
                isBilledUsage: false,
                usage: {},
                errorTracking: { errorResponseCode: "usage_invalid" },
            });
            expect(tracking.price).toBeUndefined();
        },
    );

    // An empty answer is an error the provider still charged for. The text
    // handler normalizes its usage as reported, with no schema in between.
    // The total counts the reasoning on top, so the details are kept as
    // they are and none is capped to the completion tokens.
    const emptyAnswer = (imageTokens: unknown, completionTokens = 10) =>
        openaiUsageToUsage({
            prompt_tokens: 1,
            completion_tokens: completionTokens,
            total_tokens: completionTokens + 2,
            completion_tokens_details: {
                image_tokens: imageTokens as never,
                reasoning_tokens: 1,
            },
        });

    it.each([
        [
            "past the ceiling",
            { promptTextTokens: 1, completionTextTokens: 200_001 },
            false,
        ],
        [
            "at the ceiling",
            { promptTextTokens: 1, completionTextTokens: 200_000 },
            true,
        ],
        ["a null count is a missing one", emptyAnswer(null), true],
        // Text that reads as a number turns the sum into text, and text is
        // never over a ceiling: this one billed 2,000,001 completion tokens.
        ["a hex string count", emptyAnswer("0x1", 2_000_001), false],
        ["a hex string count on a small answer", emptyAnswer("0x1"), false],
        ["a numeric string count", emptyAnswer("1"), false],
        ["a word for a count", emptyAnswer("bad"), false],
        ["a boolean count", emptyAnswer(true), false],
        ["an infinite count", emptyAnswer(Number.POSITIVE_INFINITY), false],
        ["a negative count", emptyAnswer(-5), false],
    ])(
        "bills a proxy's failed answer only within the ceiling: %s",
        async (_name, billedUsage, isBilledUsage) => {
            const tracking = await trackResponse(
                "generate.text",
                requestTrackingFixture(),
                new Response(null, { status: 502 }),
                served(proxy),
                undefined,
                new UpstreamError(502, {
                    message: "Provider returned an empty response",
                    billedUsage,
                }),
            );
            expect(tracking).toMatchObject({
                responseStatus: 502,
                isBilledUsage,
            });
        },
    );

    it.each([
        [
            "a proxy exactly at both ceilings",
            "generate.text",
            served(proxy),
            {
                "x-usage-prompt-text-tokens": "2000000",
                "x-usage-completion-text-tokens": "200000",
            },
        ],
        // An agent's usage is the sum of its own steps, and it is free.
        ["an agent", "generate.text", served(agent), overCompletion],
        [
            "a registry model",
            "generate.text",
            candidateFixture(),
            overCompletion,
        ],
        // Embedding batches are sized by their input, not by one answer.
        [
            "a proxy's embeddings",
            "generate.embedding",
            served(proxy),
            { "x-usage-prompt-text-tokens": "2000001" },
        ],
    ] as const)(
        "still bills %s",
        async (_name, eventType, candidate, usage) => {
            const tracking = await trackResponse(
                eventType,
                requestTrackingFixture(),
                json(usage),
                candidate,
            );
            expect(tracking).toMatchObject({
                responseStatus: 200,
                isBilledUsage: true,
            });
        },
    );

    // $50 per million tokens, the most a listing can charge.
    const pricey = createCommunityEndpoint("proxy-usage-owner", {
        promptTextPrice: 0.00005,
        completionTextPrice: 0.00005,
    });
    const quotedAs = (endpoint: CommunityEndpointRuntime) => ({
        ...requestTrackingFixture(),
        modelDefinition: communityModelDefinition(endpoint),
    });

    it.each([
        ["$5 exactly", pricey, pricey, 100_000, true],
        ["more than $5", pricey, pricey, 100_001, false],
        // The owner's reward follows the price of the model that served.
        ["a fallback's own price over $5", proxy, pricey, 100_001, false],
        ["a caller's price over $5", pricey, proxy, 100_001, false],
    ])(
        "bills a proxy call only within the price ceiling: %s",
        async (_name, requested, serving, tokens, isBilledUsage) => {
            const answered = await trackResponse(
                "generate.text",
                quotedAs(requested),
                json({ "x-usage-completion-text-tokens": String(tokens) }),
                served(serving),
            );
            expect(answered).toMatchObject({
                responseStatus: isBilledUsage ? 200 : 502,
                isBilledUsage,
            });

            const failed = await trackResponse(
                "generate.text",
                quotedAs(requested),
                new Response(null, { status: 502 }),
                served(serving),
                undefined,
                new UpstreamError(502, {
                    message: "Provider returned an empty response",
                    billedUsage: { completionTextTokens: tokens },
                }),
            );
            expect(failed.isBilledUsage).toBe(isBilledUsage);
        },
    );

    it.each([
        ["$5", 5, true],
        ["more than $5", 5.01, false],
    ])(
        "bills a disconnected proxy stream only within the price ceiling: %s",
        async (_name, held, isBilledUsage) => {
            const tracking = await trackResponse(
                "generate.text",
                {
                    ...requestTrackingFixture(true, undefined, "chat"),
                    disconnect: { deadline: AbortSignal.abort(), held },
                },
                stream("data: {}\n\n"),
                served(pricey),
            );
            expect(tracking).toMatchObject({
                responseStatus: 499,
                isBilledUsage,
                errorTracking: { errorResponseCode: "client_disconnected" },
            });
        },
    );

    // A stream's usage names every bucket, most of them zero.
    it("still bills a proxy's streamed answer with zero counts", async () => {
        const tracking = await trackResponse(
            "generate.text",
            requestTrackingFixture(true, undefined, "responses"),
            cacheWrites(0)(),
            served(proxy),
        );
        expect(tracking).toMatchObject({
            responseStatus: 200,
            isBilledUsage: true,
        });
    });
});

function makeAdjustment(
    ruleId: string,
    cost: number,
    units: number,
): BillingAdjustment {
    return {
        ruleId,
        kind: "search_request",
        unit: "request",
        units,
        unitCost: units === 0 ? 0 : cost / units,
        cost,
        price: cost,
    };
}

describe("reduceAdjustmentsToEventFields", () => {
    it("returns undefined map fields when there are no adjustments", () => {
        expect(reduceAdjustmentsToEventFields(undefined)).toEqual({});
        expect(reduceAdjustmentsToEventFields([])).toEqual({});
    });

    it("maps a single adjustment to keyed cost/units records", () => {
        expect(
            reduceAdjustmentsToEventFields([
                makeAdjustment("openrouter.google.web_search.v1", 0.042, 3),
            ]),
        ).toEqual({
            adjustmentCosts: { "openrouter.google.web_search.v1": 0.042 },
            adjustmentUnits: { "openrouter.google.web_search.v1": 3 },
        });
    });

    it("maps two distinct rule ids into both records", () => {
        expect(
            reduceAdjustmentsToEventFields([
                makeAdjustment("openrouter.google.web_search.v1", 0.042, 3),
                makeAdjustment("perplexity.web_search.v1", 0.006, 1),
            ]),
        ).toEqual({
            adjustmentCosts: {
                "openrouter.google.web_search.v1": 0.042,
                "perplexity.web_search.v1": 0.006,
            },
            adjustmentUnits: {
                "openrouter.google.web_search.v1": 3,
                "perplexity.web_search.v1": 1,
            },
        });
    });

    it("survives the JSON.stringify(removeUnset(event)) ingestion round-trip", () => {
        // Mirror shared/events.ts sendToTinybird: body = JSON.stringify(removeUnset(event)).
        const withAdjustments = {
            id: "evt_with",
            isBilledUsage: true,
            ...reduceAdjustmentsToEventFields([
                makeAdjustment("openrouter.google.web_search.v1", 0.042, 3),
            ]),
        } as unknown as TinybirdEvent;
        const parsedWith = JSON.parse(
            JSON.stringify(removeUnset(withAdjustments)),
        );
        expect(parsedWith.adjustmentCosts).toEqual({
            "openrouter.google.web_search.v1": 0.042,
        });
        expect(parsedWith.adjustmentUnits).toEqual({
            "openrouter.google.web_search.v1": 3,
        });

        // No adjustments → neither key is present in the serialized payload
        // (removeUnset drops undefined; ClickHouse DEFAULT map() fills them).
        const withoutAdjustments = {
            id: "evt_without",
            isBilledUsage: true,
            ...reduceAdjustmentsToEventFields([]),
        } as unknown as TinybirdEvent;
        const serializedWithout = JSON.stringify(
            removeUnset(withoutAdjustments),
        );
        expect(serializedWithout).not.toContain("adjustmentCosts");
        expect(serializedWithout).not.toContain("adjustmentUnits");
        const parsedWithout = JSON.parse(serializedWithout);
        expect(parsedWithout).not.toHaveProperty("adjustmentCosts");
        expect(parsedWithout).not.toHaveProperty("adjustmentUnits");
    });
});

describe("trackResponse model identity", () => {
    const model = "google/gemini-3.7-flash" as const;
    const usage = {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
    };

    function response() {
        return Response.json(
            {
                id: "gen-provider-123",
                model: "google/gemini-3.7-flash-upstream",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
                usage,
            },
            {
                headers: {
                    "x-model-used": model,
                    "x-usage-prompt-text-tokens": "1000",
                    "x-usage-completion-text-tokens": "50",
                },
            },
        );
    }

    it("records the exact fallback ID while keeping the original price", async () => {
        const route = `${model}:openrouter:vertex-global` as const;
        const sameModel = await trackResponse(
            "generate.text",
            requestTrackingFixture(false, model),
            response(),
            candidateFixture(route),
        );
        const differentModel = await trackResponse(
            "generate.text",
            requestTrackingFixture(),
            response(),
            candidateFixture(route),
        );
        for (const tracking of [sameModel, differentModel]) {
            expect(tracking).toMatchObject({
                modelUsed: route,
                modelProviderUsed: "openrouter",
                fallbackUsed: true,
            });
        }
        // A fallback still charges the customer's original quote.
        expect(differentModel.price).not.toEqual(sameModel.price);
    });

    it.each([200, 502])(
        "distinguishes Azure and AWS routes on HTTP %i",
        async (status) => {
            const primary = "openai/gpt-6-astra" as const;
            const fallback = "openai/gpt-6-astra:aws" as const;
            for (const attempted of [primary, fallback]) {
                const tracking = await trackResponse(
                    "generate.text",
                    requestTrackingFixture(false, primary),
                    status === 200
                        ? response()
                        : new Response(null, { status }),
                    candidateFixture(attempted),
                );
                expect(tracking).toMatchObject({
                    responseStatus: status,
                    modelUsed: attempted,
                    modelProviderUsed: attempted === primary ? "azure" : "aws",
                    fallbackUsed: attempted !== primary,
                });
            }
        },
    );
});
