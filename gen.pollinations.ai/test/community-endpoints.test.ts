import {
    createExecutionContext,
    createScheduledController,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { Buffer } from "node:buffer";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { getLogger } from "@logtape/logtape";
import {
    AGENT_RUN_TOKEN_TTL_SECONDS,
    type AgentRunClaims,
    MAX_AGENT_RUN_DEPTH,
    signAgentRunToken,
    verifyAgentRunToken,
} from "@shared/auth/agent-run-token.ts";
import { COMMUNITY_MODEL_ALLOWED_GITHUB_IDS } from "@shared/auth/github-id-list.ts";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    reserveWalletHold,
    UNPAID_REQUESTS_AT_ONCE,
} from "@shared/billing/wallet-holds.ts";
import {
    communityAudioSpeechUrl,
    communityAudioTranscriptionsUrl,
    communityChatCompletionsUrl,
    communityEmbeddingsUrl,
    communityImageEditsUrl,
    communityImageGenerationsUrl,
    communityResponsesUrl,
    normalizeCommunityAssetUrl,
    validateCommunityEndpointUrl,
} from "@shared/community-endpoint-urls.ts";
import {
    CODE_AGENT_BASE_URL_PLACEHOLDER,
    COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
    COMMUNITY_ENDPOINT_PRICE_FIELDS,
    type CommunityEndpointApi,
    type CommunityEndpointImagePricing,
    type CommunityEndpointModality,
    type CommunityEndpointPrices,
    type CommunityEndpointRuntime,
    communityEndpointPriceFieldsForModality,
    communityEndpointPrices,
    communityEndpointSupportedEndpoints,
    communityModelDefinition,
    communityModelId,
    communityPriceDefinition,
    type EndpointAgentCapability,
    type EndpointAgentCommunityEndpointRuntime,
    isCommunityEndpointOwnerAllowed,
    isCommunityFallbackPricingAllowed,
    legacyCommunityModelId,
    MAX_COMMUNITY_PRICE_PER_IMAGE,
    MAX_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    MAX_COMMUNITY_PRICE_PER_SECOND,
    MAX_COMMUNITY_PRICE_PER_TOKEN,
    MAX_COMMUNITY_PRICE_PER_VIDEO_SECOND,
    MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    MIN_COMMUNITY_PRICE_PER_TOKEN,
    normalizeCommunityEndpointBearerToken,
    normalizeCommunityEndpointImagePricing,
    normalizeCommunityEndpointInputModalities,
    normalizeCommunityEndpointModality,
    normalizeCommunityProviderUrl,
    PROMPT_AGENT_BASE_URL_PLACEHOLDER,
    type PromptAgentListingPayload,
    type ProxyListingPayload,
    parseCommunityModelId,
    parseListingPayload,
    resolveEffectiveProxyListing,
} from "@shared/community-endpoints.ts";
import { MAX_COMMUNITY_MEDIA_RESPONSE_BYTES } from "@shared/community-media.ts";
import {
    communityEndpoint as communityEndpointTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { handleError } from "@shared/error.ts";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { pcmToWav } from "@shared/pcm-to-wav.ts";
import { DEFAULT_AUDIO_MODEL } from "@shared/registry/audio.ts";
import { DEFAULT_EMBEDDING_MODEL } from "@shared/registry/embeddings.ts";
import { DEFAULT_IMAGE_MODEL } from "@shared/registry/image.ts";
import { DEFAULT_3D_MODEL } from "@shared/registry/model3d.ts";
import { DEFAULT_REALTIME_MODEL } from "@shared/registry/realtime.ts";
import {
    calculateUsageBilling,
    getRegistryModelDefinition,
    type ModelInputModality,
    type ModelOutputModality,
} from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import {
    FALLBACK_TARGET_HEADER,
    MODEL_USED_HEADER,
    USAGE_TYPE_HEADERS,
} from "@shared/registry/usage-headers.ts";
import { DEFAULT_DECISION_MODEL } from "@shared/schemas/decisions.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import {
    createTestApiKey,
    createTestUser,
    test as fixtureTest,
} from "@shared/test/fixtures/index.ts";
import { generateText } from "ai";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono, type MiddlewareHandler } from "hono";
import OpenAI from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import {
    callCommunitySpeechEndpoint,
    callCommunityTranscriptionEndpoint,
} from "../src/audio/communityEndpoint.ts";
import { getCommunityModelSnapshot } from "../src/community-models.ts";
import {
    callCommunityImageEndpoint,
    callCommunityVideoEndpoint,
} from "../src/image/communityEndpoint.ts";
import worker from "../src/index.ts";
import { resolveModelDefinition } from "../src/middleware/model.ts";
import { TEXT_BALANCE_NOTICE_ENABLED } from "../src/middleware/text-balance-notice.ts";
import { getGenerationModelRegistry } from "../src/model-registry.ts";
import {
    communityEndpointFetch,
    communityEndpointGatewayContext,
} from "../src/text/communityEndpoint.ts";
import { generateTextPortkey } from "../src/text/generateTextPortkey.ts";
import { audioAttemptCost } from "../src/utils/wallet-hold.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const db = drizzle(env.DB);

fixtureTest(
    "official agent ownership transfer changes callable model IDs",
    async () => {
        const sourceUserId = await createTestUser({
            githubId: 240205932,
            githubUsername: "pollinations-router",
        });
        const destinationUserId = await createTestUser({
            githubId: 314960022,
            githubUsername: "pollinations-ai",
        });
        const listings = [
            ["e1363e66-54b8-49c3-a897-08d99629885f", "floret"],
            ["9a0db868-29cb-4e78-9d44-ba2be6551337", "midijourney"],
            ["3ba66897-e040-41b5-8cf5-7c561ee5c52f", "polli"],
        ] as const;
        await insertCommunityEndpoints(
            listings.map(([id, name]) => ({
                id,
                ownerUserId: sourceUserId,
                name,
                title: name,
                description: null,
                type:
                    name === "midijourney" ? "prompt_agent" : "endpoint_agent",
                visibility: "public",
                baseUrl:
                    name === "midijourney"
                        ? PROMPT_AGENT_BASE_URL_PLACEHOLDER
                        : `https://${name}.example.com/v1/chat/completions`,
                upstreamModel: name === "midijourney" ? id : name,
                createdAt: new Date(),
                updatedAt: new Date(),
            })),
        );
        const oldPolli = communityModelId("pollinations-router", "polli");
        const newPolli = communityModelId("pollinations-ai", "polli");
        const oldKey = await createTestApiKey({ allowedModels: ["text"] });

        const catalogIdsFor = async (key: string) => {
            const response = await fetchGen(
                new Request("https://gen.pollinations.ai/v1/models", {
                    headers: { Authorization: `Bearer ${key}` },
                }),
            );
            expect(response.status).toBe(200);
            const body = (await response.json()) as { data: { id: string }[] };
            return body.data.map((model) => model.id);
        };

        await resetGenerationModelRegistryCache(env);
        expect(await catalogIdsFor(oldKey.key)).toContain(oldPolli);
        await db
            .update(communityEndpointTable)
            .set({ ownerUserId: destinationUserId })
            .where(eq(communityEndpointTable.ownerUserId, sourceUserId));
        await resetGenerationModelRegistryCache(env);
        const registry = await getGenerationModelRegistry(env);
        for (const [, name] of listings) {
            expect(
                registry.resolve(communityModelId("pollinations-router", name)),
            ).toBeNull();
            expect(
                registry.resolve(
                    legacyCommunityModelId("pollinations-router", name),
                ),
            ).toBeNull();
            const current = registry.resolve(
                communityModelId("pollinations-ai", name),
            );
            expect(current?.communityEndpoint?.ownerUserId).toBe(
                destinationUserId,
            );
            expect(
                registry.resolve(
                    legacyCommunityModelId("pollinations-ai", name),
                ),
            ).toBe(current);
        }
        // A text key keeps the agent under its new ID.
        expect(await catalogIdsFor(oldKey.key)).toContain(newPolli);
    },
);

fixtureTest(
    "banned owners' public models and agents leave the registry",
    async () => {
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: "banned-owner",
        });
        await insertCommunityEndpoints({
            id: "ban-model",
            ownerUserId,
            name: "model",
            description: "Test",
            type: "proxy",
            visibility: "public",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        await insertCommunityEndpoints({
            id: "ban-agent",
            ownerUserId,
            name: "agent",
            description: "Test",
            type: "prompt_agent",
            visibility: "public",
            baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
            upstreamModel: "ban-agent",
            payload: JSON.stringify({
                prompt: "Test",
                baseModel: DEFAULT_TEXT_MODEL,
                mcpServers: [],
            }),
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const before = await loadedCommunityModels();
        expect(
            before.filter(
                (row) => row.communityEndpoint.ownerUserId === ownerUserId,
            ),
        ).toHaveLength(2);
        await db
            .update(userTable)
            .set({ banned: true })
            .where(eq(userTable.id, ownerUserId));
        // A missing shared snapshot must not restore the owner's former
        // permissions from stale community data.
        const { keys } = await env.KV.list({ prefix: "community-catalog:" });
        await env.KV.delete(keys[0].name);
        const unavailable = await getGenerationModelRegistry(env);
        expect(unavailable.visibleEntries().length).toBeGreaterThan(0);
        expect(unavailable.resolve(before[0].id)).toBeNull();
        const context = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            env,
            context,
        );
        await waitOnExecutionContext(context);
        expect(
            (await loadedCommunityModels()).filter(
                (row) => row.communityEndpoint.ownerUserId === ownerUserId,
            ),
        ).toHaveLength(0);
        await db
            .update(userTable)
            .set({ banned: false })
            .where(eq(userTable.id, ownerUserId));
        await resetGenerationModelRegistryCache(env);
        expect(
            (await loadedCommunityModels()).filter(
                (row) => row.communityEndpoint.ownerUserId === ownerUserId,
            ),
        ).toHaveLength(2);
    },
);

async function loadedCommunityModels() {
    const snapshot = await getCommunityModelSnapshot(env);
    if (!snapshot) throw new Error("Expected a fresh community catalog");
    return snapshot.entries;
}

type CommunityEndpointInsert = typeof communityEndpointTable.$inferInsert;
type CommunityEndpointFixture = Omit<CommunityEndpointInsert, "title"> &
    Partial<CommunityEndpointPrices> & {
        title?: string;
        modality?: CommunityEndpointModality;
        imagePricing?: CommunityEndpointImagePricing;
        inputModalities?: ModelInputModality[] | null;
        outputModalities?: ModelOutputModality[];
        capabilities?: EndpointAgentCapability[];
        baseUrl?: string | null;
        api?: CommunityEndpointApi | null;
        upstreamModel?: string;
        agentConfig?: PromptAgentListingPayload;
        bearerTokenCiphertext?: string | null;
        perUserRpm?: number | null;
        fallbacks?: string[] | null;
    };

/**
 * Insert rows the way Enter writes them. Tests can keep their readable flat
 * fixtures while this helper packs the variant fields into `payload`.
 */
async function insertCommunityEndpoints(
    values: CommunityEndpointFixture | CommunityEndpointFixture[],
) {
    const rows = (Array.isArray(values) ? values : [values]).map((row) => {
        const type = row.type ?? "proxy";
        const {
            modality: rawModality,
            imagePricing: rawImagePricing,
            inputModalities: rawInputModalities,
            outputModalities,
            capabilities,
            baseUrl,
            api: rawApi,
            upstreamModel,
            agentConfig,
            bearerTokenCiphertext,
            perUserRpm,
            fallbacks,
            promptTextPrice: _promptTextPrice,
            promptCachedPrice: _promptCachedPrice,
            promptCacheWritePrice: _promptCacheWritePrice,
            promptAudioPrice: _promptAudioPrice,
            promptImagePrice: _promptImagePrice,
            completionTextPrice: _completionTextPrice,
            completionReasoningPrice: _completionReasoningPrice,
            completionAudioPrice: _completionAudioPrice,
            completionImagePrice: _completionImagePrice,
            completionVideoPrice: _completionVideoPrice,
            ...listing
        } = row;
        const modality = normalizeCommunityEndpointModality(rawModality);
        const api = rawApi ?? (modality === "text" ? "chat_completions" : null);
        const payload =
            type === "prompt_agent"
                ? (agentConfig ?? {
                      systemPrompt: "Test prompt agent.",
                      baseModel: "openai",
                      mcpServers: [],
                  })
                : type === "endpoint_agent"
                  ? {
                        perUserRpm: perUserRpm ?? null,
                        api,
                        inputModalities: rawInputModalities ?? undefined,
                        outputModalities,
                        capabilities,
                    }
                  : {
                        paidOnly: false,
                        bearerTokenCiphertext:
                            bearerTokenCiphertext ?? "test-ciphertext",
                        api,
                        modality,
                        imagePricing:
                            normalizeCommunityEndpointImagePricing(
                                rawImagePricing,
                            ),
                        inputModalities:
                            normalizeCommunityEndpointInputModalities(
                                rawInputModalities ?? undefined,
                                modality,
                            ),
                        perUserRpm: perUserRpm ?? null,
                        fallbacks: fallbacks ?? [],
                        prices: communityEndpointPrices(row),
                    };
        return {
            ...listing,
            title: row.title ?? row.name,
            type,
            baseUrl:
                type === "prompt_agent"
                    ? PROMPT_AGENT_BASE_URL_PLACEHOLDER
                    : rawApi === undefined &&
                        api === "chat_completions" &&
                        baseUrl
                      ? communityChatCompletionsUrl(baseUrl)
                      : (baseUrl ?? ""),
            upstreamModel:
                type === "prompt_agent" ? row.id : (upstreamModel ?? row.name),
            payload: JSON.stringify(payload),
        };
    });
    await db.insert(communityEndpointTable).values(rows);
    // Publish as the next minute cron would.
    await resetGenerationModelRegistryCache(env);
}
const testLog = getLogger(["test", "community-endpoints"]);
const COMMUNITY_ENDPOINT_ALLOWED_TEST_GITHUB_ID = 36901823;
// user.github_id is unique, so every test owner needs its own id. Rotate
// through the allowlist to keep each one both distinct and allowed.
let allowedGithubIdCursor = 0;
function nextAllowedGithubId(): number {
    const ids = COMMUNITY_MODEL_ALLOWED_GITHUB_IDS;
    const id = ids[allowedGithubIdCursor % ids.length];
    allowedGithubIdCursor += 1;
    if (id === undefined) throw new Error("empty community model allowlist");
    return id;
}
const COMMUNITY_ENDPOINT_DENIED_TEST_GITHUB_ID = 999_999_999;
const TEST_PNG_BASE64 = "iVBORw0KGgo=";
const TEST_PNG_BYTES = [137, 80, 78, 71, 13, 10, 26, 10];
const TEST_INVALID_IMAGE_BASE64 = "bm90IGFuIGltYWdl";
const TEST_COMMUNITY_IMAGE_URL = "http://api.example.com/assets/image.png";
const TEST_INPUT_IMAGE_URL = "https://input.example.com/source.png";
const TEST_MP4_BASE64 = "AAAAFGZ0eXBpc29tAAAAAGlzb20AAAAJbWRhdAA=";
const TEST_BARE_MP4_BASE64 = "AAAAFGZ0eXBpc29tAAAAAGlzb20=";
const TEST_MP4_BYTES = [
    0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 105, 115,
    111, 109, 0, 0, 0, 9, 109, 100, 97, 116, 0,
];

function isChatCompletionsRequest(request: Request): boolean {
    return new URL(request.url).pathname.endsWith("/v1/chat/completions");
}

function isCommunityImageGenerationsRequest(request: Request): boolean {
    return new URL(request.url).pathname.endsWith("/images/generations");
}

function isCommunityImageEditsRequest(request: Request): boolean {
    return new URL(request.url).pathname.endsWith("/images/edits");
}

beforeEach(async () => {
    await resetGenerationModelRegistryCache(env);
});

afterEach(async () => {
    await resetGenerationModelRegistryCache(env);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function maturePendingCommunityEndpoint(id: string): Promise<void> {
    await db
        .update(communityEndpointTable)
        .set({
            pendingAt: new Date(
                Date.now() - COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1,
            ),
        })
        .where(eq(communityEndpointTable.id, id));
    await resetGenerationModelRegistryCache(env);
}

async function createEnterCommunityApi(): Promise<Hono<Env>> {
    const routePath = new URL(
        "../../enter.pollinations.ai/src/routes/community-endpoints.ts",
        import.meta.url,
    ).href;
    const { communityEndpointsRoutes } = (await import(routePath)) as {
        communityEndpointsRoutes: Hono;
    };
    // In Enter the account router authenticates before this router runs.
    const { auth } = (await import(
        new URL(
            "../../enter.pollinations.ai/src/middleware/auth.ts",
            import.meta.url,
        ).href
    )) as {
        auth: (options: {
            allowSessionCookie: boolean;
            allowApiKey: boolean;
        }) => MiddlewareHandler;
    };
    return new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            await next();
        })
        .use("*", auth({ allowSessionCookie: false, allowApiKey: true }))
        .route("/api/community-endpoints", communityEndpointsRoutes)
        .onError(handleError);
}

async function createEnterFrontendApi(): Promise<Hono<Env>> {
    const routePath = new URL(
        "../../enter.pollinations.ai/src/frontend-api.ts",
        import.meta.url,
    ).href;
    const { frontendApi } = (await import(routePath)) as {
        frontendApi: Hono;
    };
    return (
        new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                await next();
            })
            .route("/api", frontendApi)
            // Mirror production: enter's root app registers handleError
            // (enter.pollinations.ai/src/index.ts), which maps ValidationError
            // to a 400 instead of Hono's default 500.
            .onError(handleError)
    );
}

const enterTestEnv = {
    ...env,
    // Enter’s test Worker has no action limiter. Gen’s binding is for sandbox creation.
    ACTION_RATE_LIMITER: undefined,
    GEN_BASE_URL: "https://gen.pollinations.ai",
};

async function fetchEnterApi(
    app: Hono<Env>,
    request: Request,
    envOverride: typeof env = enterTestEnv,
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await app.fetch(request, envOverride, ctx);
    // Publish Enter's writes as the next minute cron would.
    if (request.method !== "GET") await resetGenerationModelRegistryCache(env);
    return response;
}

async function fetchGen(
    input: RequestInfo | URL,
    init?: RequestInit,
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(input, init),
        withInlineGenerationCoordinator(env),
        ctx,
    );
    const body = response.body ? await response.arrayBuffer() : null;
    await waitOnExecutionContext(ctx);
    return new Response(body, response);
}

// The account API is bearer-only: the dashboard calls it with a short-lived
// session token, signed here for the user.
async function sessionAuthorization(userId: string): Promise<string> {
    return `Bearer ${await signSessionToken(env, userId)}`;
}

async function expectCommunityChatRequest(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    expected: {
        customHost: string;
        bearerToken: string;
        upstreamModel: string;
        body: Record<string, unknown>;
    },
): Promise<void> {
    const request = new Request(input, init);

    expect(isChatCompletionsRequest(request)).toBe(true);
    expect(request.headers.get("authorization")).toBe(
        `Bearer ${expected.bearerToken}`,
    );
    expect(request.url).toBe(communityChatCompletionsUrl(expected.customHost));
    expect(request.headers.has("x-portkey-provider")).toBe(false);
    expect(request.headers.has("x-portkey-custom-host")).toBe(false);
    expect(request.headers.has("x-portkey-model")).toBe(false);
    await expect(request.json()).resolves.toMatchObject({
        model: expected.upstreamModel,
        ...expected.body,
    });
}

async function expectCommunityImageGenerationsRequest(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    expected: {
        bearerToken: string;
        body: Record<string, unknown>;
    },
): Promise<void> {
    const request = new Request(input, init);

    expect(isCommunityImageGenerationsRequest(request)).toBe(true);
    expect(request.headers.get("authorization")).toBe(
        `Bearer ${expected.bearerToken}`,
    );
    expect(request.headers.get("content-type")).toContain("application/json");
    const body = await request.json();
    expect(body).toMatchObject(expected.body);
    expect(body).not.toHaveProperty("response_format");
}

function isBillingFetch(request: Request): boolean {
    return (
        request.url.startsWith("https://api.europe-west2.gcp.tinybird.co/") ||
        request.url.startsWith("http://localhost:7181/")
    );
}

/** Tinybird ingest bodies are newline-delimited JSON, one row per event. */
function parseIngestedEvents(body: string): Record<string, unknown>[] {
    return body
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function createCommunityFallbackPair({
    prefix,
    modality = "text",
    primaryName = "primary",
    fallbackName = "cheap",
    primaryPerUserRpm,
    fallbackPerUserRpm,
    privateFallback = false,
}: {
    prefix: string;
    modality?: CommunityEndpointModality;
    primaryName?: string;
    fallbackName?: string;
    primaryPerUserRpm?: number;
    fallbackPerUserRpm?: number;
    // The primary owner's own private model, the only private fallback allowed.
    privateFallback?: boolean;
}) {
    const primaryToken = "sk_primary_token";
    const fallbackToken = "sk_fallback_token";
    const suffix = crypto.randomUUID().slice(0, 8);
    const primaryOwner = `${prefix}-primary-${suffix}`;
    const primaryUserId = await createTestUser({
        githubId: nextAllowedGithubId(),
        githubUsername: primaryOwner,
    });
    const fallbackOwner = privateFallback
        ? primaryOwner
        : `${prefix}-fallback-${suffix}`;
    const fallbackUserId = privateFallback
        ? primaryUserId
        : await createTestUser({
              githubId: nextAllowedGithubId(),
              githubUsername: fallbackOwner,
          });
    const primaryModelId = communityModelId(primaryOwner, primaryName);
    const fallbackModelId = communityModelId(fallbackOwner, fallbackName);
    const primaryHostname = `${prefix}-primary.example.com`;
    const fallbackHostname = `${prefix}-fallback.example.com`;
    const primaryHost = `https://${primaryHostname}/v1`;
    const fallbackHost = `https://${fallbackHostname}/v1`;
    const primaryUpstreamModel = `${primaryName}-upstream`;
    const fallbackUpstreamModel = `${fallbackName}-upstream`;
    const priceFields = (price: number) =>
        modality === "image"
            ? {
                  promptTextPrice: 0,
                  completionTextPrice: 0,
                  completionImagePrice: price,
              }
            : { promptTextPrice: price, completionTextPrice: price };
    const [primaryPrice, fallbackPrice] =
        modality === "image"
            ? [0.02, 0.01]
            : [0.2 / 1_000_000, 0.1 / 1_000_000];

    await insertCommunityEndpoints([
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: primaryUserId,
            visibility: "public",
            perUserRpm: primaryPerUserRpm,
            name: primaryName,
            modality,
            baseUrl: primaryHost,
            upstreamModel: primaryUpstreamModel,
            bearerTokenCiphertext: await encryptSecret(
                primaryToken,
                env.BETTER_AUTH_SECRET,
            ),
            ...priceFields(primaryPrice),
            fallbacks: [fallbackModelId],
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: fallbackUserId,
            visibility: privateFallback ? "private" : "public",
            perUserRpm: fallbackPerUserRpm,
            name: fallbackName,
            modality,
            baseUrl: fallbackHost,
            upstreamModel: fallbackUpstreamModel,
            bearerTokenCiphertext: await encryptSecret(
                fallbackToken,
                env.BETTER_AUTH_SECRET,
            ),
            ...priceFields(fallbackPrice),
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    ]);

    return {
        primaryModelId,
        fallbackModelId,
        primaryHost,
        fallbackHost,
        primaryHostname,
        fallbackHostname,
        primaryUpstreamModel,
        fallbackUpstreamModel,
        primaryToken,
        fallbackToken,
    };
}

describe("community text header deadline", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("aborts a request still awaiting headers at 300 seconds", async () => {
        const caller = new AbortController();
        const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
            (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    signal?.addEventListener("abort", () =>
                        reject(signal.reason),
                    );
                }),
        );
        const result = communityEndpointFetch("https://provider.test", {
            signal: caller.signal,
        }).catch((error) => error);
        const signal = fetchMock.mock.calls[0]?.[1]?.signal;
        vi.advanceTimersByTime(299_999);
        expect(signal?.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(signal?.aborted).toBe(true);
        await expect(result).resolves.toMatchObject({ name: "TimeoutError" });
        expect(caller.signal.aborted).toBe(false);
    });

    it("clears the deadline after headers and keeps caller cancellation", async () => {
        const caller = new AbortController();
        const upstream = new Response("data: token\n\n", {
            headers: { "Content-Type": "text/event-stream" },
        });
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(upstream);
        const response = await communityEndpointFetch("https://provider.test", {
            signal: caller.signal,
        });
        const signal = fetchMock.mock.calls[0]?.[1]?.signal;
        vi.advanceTimersByTime(300_000);
        expect(signal?.aborted).toBe(false);
        await expect(response.text()).resolves.toBe("data: token\n\n");
        caller.abort();
        expect(signal?.aborted).toBe(true);
    });
});

describe("community endpoint helpers", () => {
    it("resolves pending visibility and pricing as one effective listing", () => {
        const current: ProxyListingPayload = {
            bearerTokenCiphertext: "current-credential",
            api: "chat_completions",
            paidOnly: false,
            modality: "text",
            imagePricing: "request",
            speechPricing: "character",
            inputModalities: ["text"],
            perUserRpm: null,
            fallbacks: ["owner/current-fallback"],
            prices: communityEndpointPrices({ promptTextPrice: 0.1 }),
        };
        const pending: ProxyListingPayload = {
            ...current,
            bearerTokenCiphertext: "stale-credential",
            paidOnly: true,
            speechPricing: "byte",
            fallbacks: ["owner/stale-fallback"],
            prices: communityEndpointPrices({ promptTextPrice: 0.2 }),
        };
        const pendingAt = new Date(0);
        const state = {
            visibility: "private" as const,
            payload: current,
            pendingVisibility: "public" as const,
            pendingPayload: pending,
            pendingAt,
        };

        const queued = resolveEffectiveProxyListing(
            state,
            COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1,
        );
        expect(queued).toMatchObject({
            pendingReady: false,
            visibility: "private",
            payload: current,
            pending: { visibility: "public", payload: pending },
        });
        expect(queued.pending?.effectiveAt.getTime()).toBe(
            COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
        );

        const effective = resolveEffectiveProxyListing(
            state,
            COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
        );
        expect(effective).toMatchObject({
            pendingReady: true,
            visibility: "public",
            pending: null,
            payload: {
                bearerTokenCiphertext: "current-credential",
                paidOnly: true,
                speechPricing: "byte",
                fallbacks: ["owner/current-fallback"],
                prices: { promptTextPrice: 0.2 },
            },
        });
    });

    it.each([null, undefined])(
        "parses media payloads without a text API (%s)",
        (api) => {
            const payload = parseListingPayload(
                "proxy",
                JSON.stringify({
                    bearerTokenCiphertext: "ciphertext",
                    paidOnly: false,
                    modality: "image",
                    api,
                    imagePricing: "request",
                    inputModalities: ["image", "image"],
                    perUserRpm: null,
                    fallbacks: ["owner/model"],
                    prices: { completionImagePrice: 0.2 },
                }),
            );

            expect(payload).toMatchObject({
                bearerTokenCiphertext: "ciphertext",
                api: null,
                paidOnly: false,
                modality: "image",
                imagePricing: "request",
                // Listings stored before the speech unit existed bill per
                // character.
                speechPricing: "character",
                inputModalities: ["image"],
                perUserRpm: null,
                fallbacks: ["owner/model"],
                prices: {
                    promptTextPrice: 0,
                    completionImagePrice: 0.2,
                    completionVideoPrice: 0,
                },
            });
        },
    );

    it("rejects stored payloads that do not match their listing schema", () => {
        const textPayload = {
            bearerTokenCiphertext: "ciphertext",
            paidOnly: false,
            modality: "text",
            imagePricing: "request",
            inputModalities: ["text"],
            perUserRpm: null,
            fallbacks: [],
            prices: {},
        };
        expect(
            parseListingPayload("proxy", JSON.stringify(textPayload)),
        ).toBeNull();
        expect(
            parseListingPayload(
                "proxy",
                JSON.stringify({
                    ...textPayload,
                    api: "chat_completions",
                }),
            ),
        ).toMatchObject({ api: "chat_completions" });
        const { paidOnly: _, ...withoutPaidOnly } = textPayload;
        expect(
            parseListingPayload(
                "proxy",
                JSON.stringify({
                    ...withoutPaidOnly,
                    api: "chat_completions",
                }),
            ),
        ).toBeNull();
        expect(parseListingPayload("proxy", "not json")).toBeNull();
        expect(
            parseListingPayload("proxy", JSON.stringify({ prices: {} })),
        ).toBeNull();
        expect(
            parseListingPayload(
                "prompt_agent",
                JSON.stringify({ systemPrompt: "Missing base model" }),
            ),
        ).toBeNull();
        expect(
            parseListingPayload(
                "code_agent",
                JSON.stringify({
                    repository: "https://github.com/example/agents",
                    deployedCommitSha: "a".repeat(40),
                }),
            ),
        ).toEqual({
            repository: "https://github.com/example/agents",
            deployedCommitSha: "a".repeat(40),
        });
        expect(
            parseListingPayload(
                "code_agent",
                JSON.stringify({ repository: "https://example.com/agents" }),
            ),
        ).toBeNull();
        expect(
            parseListingPayload(
                "endpoint_agent",
                JSON.stringify({ perUserRpm: -1 }),
            ),
        ).toBeNull();
        expect(
            parseListingPayload(
                "proxy",
                JSON.stringify({
                    paidOnly: false,
                    bearerTokenCiphertext: "ciphertext",
                    modality: "image",
                    imagePricing: "request",
                    inputModalities: ["unsupported"],
                    perUserRpm: null,
                    fallbacks: [],
                    prices: {},
                }),
            ),
        ).toBeNull();
    });

    it("checks the community endpoint owner GitHub ID allowlist", () => {
        expect(
            isCommunityEndpointOwnerAllowed({
                githubId: COMMUNITY_ENDPOINT_ALLOWED_TEST_GITHUB_ID,
            }),
        ).toBe(true);
        expect(
            isCommunityEndpointOwnerAllowed({
                githubId: COMMUNITY_ENDPOINT_DENIED_TEST_GITHUB_ID,
            }),
        ).toBe(false);
        expect(isCommunityEndpointOwnerAllowed({ githubId: 101795137 })).toBe(
            true,
        );
        expect(isCommunityEndpointOwnerAllowed({ githubId: 183505255 })).toBe(
            true,
        );
        expect(isCommunityEndpointOwnerAllowed({ githubId: 235942848 })).toBe(
            false,
        );
        expect(isCommunityEndpointOwnerAllowed({ githubId: null })).toBe(false);
    });

    it("normalizes bearer tokens with or without the scheme", () => {
        expect(normalizeCommunityEndpointBearerToken("sk_test")).toBe(
            "sk_test",
        );
        expect(
            normalizeCommunityEndpointBearerToken("  Bearer sk_test  "),
        ).toBe("sk_test");
        expect(() => normalizeCommunityEndpointBearerToken("Bearer ")).toThrow(
            "API bearer token is required",
        );
    });

    it("round-trips community model ids", () => {
        const modelId = communityModelId(
            "voodoohop",
            "provider/path/model-name",
        );
        const legacyModelId = legacyCommunityModelId(
            "voodoohop",
            "provider/path/model-name",
        );

        expect(modelId).toBe("community/voodoohop/provider/path/model-name");
        expect(legacyModelId).toBe("voodoohop/provider/path/model-name");
        expect(parseCommunityModelId(modelId)).toEqual({
            ownerGithubUsername: "voodoohop",
            modelName: "provider/path/model-name",
        });
        expect(parseCommunityModelId(legacyModelId)).toEqual({
            ownerGithubUsername: "voodoohop",
            modelName: "provider/path/model-name",
        });
        expect(parseCommunityModelId("openai")).toBeNull();
    });

    it("validates endpoint URLs without rewriting them", () => {
        const endpoint = "https://api.example.com/v1/?version=1";
        expect(validateCommunityEndpointUrl(endpoint)).toBe(endpoint);
        expect(communityChatCompletionsUrl("https://api.example.com/v1")).toBe(
            "https://api.example.com/v1/chat/completions",
        );
        expect(communityChatCompletionsUrl(endpoint)).toBe(
            "https://api.example.com/v1/chat/completions?version=1",
        );
        expect(communityImageGenerationsUrl("https://api.example.com/v1")).toBe(
            "https://api.example.com/v1/images/generations",
        );
        expect(communityImageEditsUrl("https://api.example.com/v1")).toBe(
            "https://api.example.com/v1/images/edits",
        );
        expect(
            communityChatCompletionsUrl(
                "https://api.example.com/v1/chat/completions/?version=1",
            ),
        ).toBe("https://api.example.com/v1/chat/completions/?version=1");
        expect(
            communityImageGenerationsUrl(
                "https://api.example.com/v1/images/generations?version=1",
            ),
        ).toBe("https://api.example.com/v1/images/generations?version=1");
        expect(
            communityImageEditsUrl(
                "https://api.example.com/v1/images/generations",
            ),
        ).toBe("https://api.example.com/v1/images/edits");
        expect(
            communityImageGenerationsUrl(
                "https://api.example.com/v1/images/edits",
            ),
        ).toBe("https://api.example.com/v1/images/generations");
        expect(
            normalizeCommunityAssetUrl(
                "http://api.example.com/assets/image.png#fragment",
                "https://api.example.com/v1",
            ),
        ).toBe("http://api.example.com/assets/image.png");
        expect(() =>
            normalizeCommunityAssetUrl(
                "http://169.254.169.254/image.png",
                "https://api.example.com/v1",
            ),
        ).toThrow("Image URL cannot target a private host");
        expect(() =>
            normalizeCommunityAssetUrl(
                "http://cdn.example.com/image.png",
                "https://api.example.com/v1",
            ),
        ).toThrow("HTTP image URL must use the endpoint host");
        expect(() =>
            validateCommunityEndpointUrl("http://api.example.com/v1"),
        ).toThrow("Endpoint URL must use https");
        expect(() =>
            validateCommunityEndpointUrl("https://localhost/v1"),
        ).toThrow("Endpoint URL cannot target a private host");
        expect(() =>
            validateCommunityEndpointUrl(" https://api.example.com/v1 "),
        ).toThrow("Endpoint URL cannot include surrounding whitespace");
        expect(() =>
            validateCommunityEndpointUrl(`${endpoint}#section`),
        ).toThrow("Endpoint URL cannot include a fragment");
        expect(() =>
            validateCommunityEndpointUrl(
                "https://user:password@api.example.com/generate",
            ),
        ).toThrow("Endpoint URL cannot include credentials");
    });

    it("derives the OpenAI-compatible audio transcription URL", () => {
        expect(
            communityAudioTranscriptionsUrl("https://api.example.com/v1"),
        ).toBe("https://api.example.com/v1/audio/transcriptions");
        expect(
            communityAudioTranscriptionsUrl(
                "https://api.example.com/v1/audio/transcriptions",
            ),
        ).toBe("https://api.example.com/v1/audio/transcriptions");
    });

    it("restricts community transcription models to the transcription endpoint", () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/transcription",
            title: "Transcription",
            description: null,
            paidOnly: false,
            modality: "transcription",
            ...communityEndpointPrices({}),
        });
        expect(definition.supportedEndpoints).toEqual([
            "/v1/audio/transcriptions",
        ]);
    });

    it("derives the OpenAI-compatible audio speech URL", () => {
        expect(communityAudioSpeechUrl("https://api.example.com/v1")).toBe(
            "https://api.example.com/v1/audio/speech",
        );
        expect(
            communityAudioSpeechUrl("https://api.example.com/v1/audio/speech"),
        ).toBe("https://api.example.com/v1/audio/speech");
    });

    it("restricts community speech models to the speech endpoint", () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/speech",
            title: "Speech",
            description: null,
            paidOnly: false,
            modality: "speech",
            ...communityEndpointPrices({}),
        });
        expect(definition.supportedEndpoints).toEqual(["/v1/audio/speech"]);
    });

    it("advertises community speech on the existing public audio routes", () => {
        expect(communityEndpointSupportedEndpoints("speech", ["text"])).toEqual(
            ["/v1/audio/speech"],
        );
    });

    it("advertises community videos on the existing public media routes", () => {
        expect(communityEndpointSupportedEndpoints("video", ["text"])).toEqual([
            "/v1/images/generations",
            "/image/{prompt}",
            "/video/{prompt}",
        ]);
    });

    it("normalizes public community provider URLs", () => {
        expect(
            normalizeCommunityProviderUrl(" https://example.com/models#top "),
        ).toBe("https://example.com/models");
        expect(() =>
            normalizeCommunityProviderUrl("http://example.com"),
        ).toThrow("Provider URL must use https");
        expect(() =>
            normalizeCommunityProviderUrl("https://user:pass@example.com"),
        ).toThrow("Provider URL cannot include credentials");
    });

    it("uses the required community endpoint title", () => {
        const modelDefinition = communityModelDefinition({
            modelId: "community/voodoohop/openai",
            title: "OpenAI Community",
            description: "OpenAI via community endpoint",
            paidOnly: false,
            ...communityEndpointPrices({
                promptTextPrice: 0.1,
                completionTextPrice: 0.1,
            }),
        });

        expect(modelDefinition.title).toBe("OpenAI Community");
        expect(modelDefinition.aliases).toEqual(["voodoohop/openai"]);
        expect(modelDefinition.description).toBe(
            "OpenAI via community endpoint",
        );
    });

    it("carries the owner's paid-only choice onto the model definition", () => {
        const prices = communityEndpointPrices({ promptTextPrice: 0.1 });

        expect(
            communityModelDefinition({
                modelId: "voodoohop/openai",
                title: "OpenAI",
                description: null,
                paidOnly: false,
                ...prices,
            }).paidOnly,
        ).toBe(false);

        expect(
            communityModelDefinition({
                modelId: "voodoohop/openai",
                title: "OpenAI",
                description: null,
                paidOnly: true,
                ...prices,
            }).paidOnly,
        ).toBe(true);
    });

    it("prefers a stored title over the description", () => {
        const modelDefinition = communityModelDefinition({
            modelId: "voodoohop/openai",
            title: "OpenAI Fast",
            description: "OpenAI via community endpoint",
            paidOnly: false,
            ...communityEndpointPrices({ promptTextPrice: 0.1 }),
        });

        expect(modelDefinition.title).toBe("OpenAI Fast");
        // Description stays its own field so both can render independently.
        expect(modelDefinition.description).toBe(
            "OpenAI via community endpoint",
        );
    });

    it("projects a provider profile onto the community model publisher", () => {
        const modelDefinition = communityModelDefinition({
            modelId: "voodoohop/openai",
            title: "OpenAI Fast",
            description: null,
            paidOnly: false,
            providerName: "Example AI",
            providerUrl: "https://example.com/",
            ...communityEndpointPrices({}),
        });

        expect(modelDefinition.publisher).toBe("Example AI");
        expect(modelDefinition.brandUrl).toBe("https://example.com/");
    });

    it("builds community image models with one fixed per-image price", () => {
        const modelId = "voodoohop/flux";
        const definition = communityModelDefinition({
            modelId,
            title: "Community Image",
            description: "Community image model",
            paidOnly: false,
            modality: "image",
            ...communityEndpointPrices({
                promptTextPrice: 0.2,
                completionImagePrice: 0.03,
            }),
        });

        expect(definition).toMatchObject({
            category: "image",
            inputModalities: ["text"],
            flatRate: true,
            cost: { completionImageTokens: 0.03 },
        });
        expect(definition.cost).not.toHaveProperty("promptTextTokens");
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: { completionImageTokens: 1 },
                servedBy: definition,
            }).price.totalPrice,
        ).toBe(0.03);
    });

    it("advertises image edits only for models with image input", () => {
        expect(
            communityEndpointSupportedEndpoints("image", ["text"]),
        ).not.toContain("/v1/images/edits");
        expect(
            communityEndpointSupportedEndpoints("image", ["text", "image"]),
        ).toContain("/v1/images/edits");
    });

    it("builds token-priced community image models when the probe detected usage", () => {
        const modelId = "voodoohop/gptimage";
        const definition = communityModelDefinition({
            modelId,
            title: "GPT Image",
            description: "Token-priced image model",
            paidOnly: false,
            modality: "image",
            imagePricing: "tokens",
            inputModalities: ["text", "image"],
            ...communityEndpointPrices({
                promptTextPrice: 0.000005,
                promptImagePrice: 0.00001,
                completionImagePrice: 0.00004,
            }),
        });

        expect(definition).toMatchObject({
            category: "image",
            inputModalities: ["text", "image"],
            flatRate: false,
            cost: {
                promptTextTokens: 0.000005,
                promptImageTokens: 0.00001,
                completionImageTokens: 0.00004,
            },
        });
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: {
                    promptTextTokens: 100,
                    promptImageTokens: 0,
                    completionImageTokens: 1000,
                },
                servedBy: definition,
            }).price.totalPrice,
        ).toBeCloseTo(0.000005 * 100 + 0.00004 * 1000, 10);
    });

    it("builds community video models billed per generated second", () => {
        const modelId = "voodoohop/video";
        const definition = communityModelDefinition({
            modelId,
            title: "Community Video",
            description: "Community video model",
            paidOnly: false,
            modality: "video",
            inputModalities: ["text", "image", "audio", "video"],
            ...communityEndpointPrices({ completionVideoPrice: 0.08 }),
        });

        expect(definition).toMatchObject({
            category: "video",
            inputModalities: ["text", "image", "audio", "video"],
            outputModalities: ["video"],
            cost: { completionVideoSeconds: 0.08 },
        });
        expect(definition).not.toHaveProperty("videoCapabilities");
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: { completionVideoSeconds: 4.5 },
                servedBy: definition,
            }).price.totalPrice,
        ).toBeCloseTo(0.36, 10);
    });

    it("builds token-priced community embedding models", () => {
        const modelId = "voodoohop/bge";
        const definition = communityModelDefinition({
            modelId,
            title: "Community Embedding",
            description: "Community embedding model",
            paidOnly: false,
            modality: "embedding",
            ...communityEndpointPrices({
                promptTextPrice: 0.00001,
            }),
        });

        expect(definition).toMatchObject({
            category: "embedding",
            inputModalities: ["text"],
            outputModalities: ["embedding"],
            cost: { promptTextTokens: 0.00001 },
        });
        expect(definition).not.toHaveProperty("flatRate");
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: { promptTextTokens: 1000 },
                servedBy: definition,
            }).price.totalPrice,
        ).toBeCloseTo(0.00001 * 1000, 10);
    });

    it("builds the community embeddings upstream URL from the endpoint base URL", () => {
        expect(communityEmbeddingsUrl("https://example.com/v1")).toBe(
            "https://example.com/v1/embeddings",
        );
        expect(
            communityEmbeddingsUrl("https://example.com/v1/embeddings"),
        ).toBe("https://example.com/v1/embeddings");
    });

    it("keeps zero prices as explicit zero rates in the price definition", () => {
        const definition = communityPriceDefinition(
            communityEndpointPrices({ promptTextPrice: 0.5 }),
            "text",
        );

        expect(definition.promptTextTokens).toBe(0.5);
        expect(definition.completionTextTokens).toBe(0);
        expect(definition).not.toHaveProperty("completionVideoSeconds");
        // Every usage type gets an explicit rate, so billing never treats an
        // intentionally-free bucket as a missing conversion rate.
        expect(Object.keys(definition)).toHaveLength(
            communityEndpointPriceFieldsForModality("text").length,
        );
    });

    it('defaults input modalities to ["text"] when not declared', () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/openai",
            title: "OpenAI Community",
            description: "OpenAI via community endpoint",
            paidOnly: false,
            ...communityEndpointPrices({
                promptTextPrice: 0.1,
                completionTextPrice: 0.1,
            }),
        });

        expect(definition.inputModalities).toEqual(["text"]);
    });

    it("preserves explicitly declared input modalities", () => {
        const definition = communityModelDefinition({
            modelId: "marcosfrgames08/glm-4.6v-flash",
            title: "GLM Vision",
            description: "Vision model",
            paidOnly: false,
            inputModalities: ["image", "video"],
            ...communityEndpointPrices({
                promptTextPrice: 0.1,
                completionTextPrice: 0.1,
            }),
        });

        expect(definition.inputModalities).toEqual(["image", "video"]);
    });

    it("maps owner-declared catalog metadata onto text models", () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/openai",
            title: "OpenAI Community",
            description: "OpenAI via community endpoint",
            paidOnly: false,
            advertised: {
                capabilities: ["tool_calling", "reasoning"],
                contextLength: 128000,
            },
            ...communityEndpointPrices({}),
        });

        expect(definition).toMatchObject({
            tools: true,
            reasoning: true,
            contextLength: 128000,
        });
    });

    it("does not advertise text metadata after a model changes modality", () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/gptimage",
            title: "GPT Image",
            description: "Image model",
            paidOnly: false,
            modality: "image",
            advertised: {
                capabilities: ["tool_calling", "reasoning"],
                contextLength: 128000,
            },
            ...communityEndpointPrices({}),
        });

        expect(definition.tools).toBeUndefined();
        expect(definition.reasoning).toBeUndefined();
        expect(definition.contextLength).toBeUndefined();
    });

    it("filters inputs that image endpoints cannot accept", () => {
        const definition = communityModelDefinition({
            modelId: "voodoohop/gptimage",
            title: "GPT Image",
            description: "Image model",
            paidOnly: false,
            modality: "image",
            inputModalities: ["text", "audio"],
            ...communityEndpointPrices({
                promptTextPrice: 0.2,
                completionImagePrice: 0.03,
            }),
        });

        expect(definition.inputModalities).toEqual(["text"]);
    });

    it("builds community transcription models billed per audio second", () => {
        const modelId = "voodoohop/whisper";
        const definition = communityModelDefinition({
            modelId,
            title: "Community Transcription",
            description: "Community transcription model",
            paidOnly: false,
            modality: "transcription",
            ...communityEndpointPrices({ promptAudioPrice: 0.0000445 }),
        });

        expect(definition).toMatchObject({
            category: "audio",
            inputModalities: ["audio"],
            outputModalities: ["text"],
            supportedEndpoints: ["/v1/audio/transcriptions"],
            cost: { promptAudioSeconds: 0.0000445 },
        });
        expect(definition).not.toHaveProperty("flatRate");
        expect(definition.cost).not.toHaveProperty("promptTextTokens");
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: { promptAudioSeconds: 60 },
                servedBy: definition,
            }).price.totalPrice,
        ).toBeCloseTo(0.0000445 * 60, 10);
    });

    it("keeps the transcription price as the only billed bucket for its modality", () => {
        const definition = communityPriceDefinition(
            communityEndpointPrices({ promptAudioPrice: 0.00002 }),
            "transcription",
        );
        expect(definition).toEqual({ promptAudioSeconds: 0.00002 });
    });

    it("prices transcription audio in per-second units, not per 1M", () => {
        const [field] =
            communityEndpointPriceFieldsForModality("transcription");
        expect(field).toMatchObject({
            key: "promptAudioPrice",
            usageType: "promptAudioSeconds",
            priceUnit: "second",
        });
        expect(MAX_COMMUNITY_PRICE_PER_SECOND).toBeGreaterThan(0);
        expect(MAX_COMMUNITY_PRICE_PER_SECOND).toBeLessThan(
            MAX_COMMUNITY_PRICE_PER_MILLION_TOKENS,
        );
    });

    it("builds community speech models billed per input character", () => {
        const modelId = "voodoohop/kokoro";
        const definition = communityModelDefinition({
            modelId,
            title: "Community Speech",
            description: "Community speech model",
            paidOnly: false,
            modality: "speech",
            ...communityEndpointPrices({ completionAudioPrice: 0.00002 }),
        });

        expect(definition).toMatchObject({
            category: "audio",
            inputModalities: ["text"],
            outputModalities: ["audio"],
            supportedEndpoints: ["/v1/audio/speech"],
            cost: { completionAudioTokens: 0.00002 },
        });
        expect(definition).not.toHaveProperty("flatRate");
        expect(definition.cost).not.toHaveProperty("promptTextTokens");
        // Prices are stored per token internally (the dashboard displays per
        // 1M), matching the first-party TTS completion-audio fields.
        expect(
            calculateUsageBilling({
                model: modelId,
                usage: { completionAudioTokens: 1_000_000 },
                servedBy: definition,
            }).price.totalPrice,
        ).toBeCloseTo(20, 10);
    });

    it("holds a byte-priced speech model per UTF-8 byte", () => {
        const speech = (
            modality: "speech" | "text",
            speechPricing?: "character" | "byte",
        ) =>
            communityModelDefinition({
                modelId: "voodoohop/kokoro",
                title: "Community Speech",
                description: null,
                paidOnly: false,
                modality,
                speechPricing,
                ...communityEndpointPrices({ completionAudioPrice: 1 }),
            });
        // 1 + 3 + 4 UTF-8 bytes, 1 + 1 + 2 UTF-16 code units.
        const input = "A你🙂";

        const perByte = speech("speech", "byte");
        expect(perByte.priceUnits).toEqual({
            completionAudioTokens: { unit: "byte" },
        });
        expect(audioAttemptCost(perByte, { input })).toBe(8);

        for (const definition of [
            speech("speech", "character"),
            speech("speech"),
        ]) {
            expect(definition).not.toHaveProperty("priceUnits");
            expect(audioAttemptCost(definition, { input })).toBe(4);
        }
        // The unit only applies to speech listings.
        expect(speech("text", "byte")).not.toHaveProperty("priceUnits");
    });

    it("keeps the speech price as the only billed bucket for its modality", () => {
        const definition = communityPriceDefinition(
            communityEndpointPrices({ completionAudioPrice: 0.00002 }),
            "speech",
        );
        expect(definition).toEqual({ completionAudioTokens: 0.00002 });
    });

    it("prices speech audio per token against the shared completion-audio field", () => {
        const [field] = communityEndpointPriceFieldsForModality("speech");
        expect(field).toMatchObject({
            key: "completionAudioPrice",
            usageType: "completionAudioTokens",
            priceUnit: "million",
            rawUsagePaths: ["completionAudioTokens"],
        });
    });

    describe("fallback target pricing", () => {
        const uniformPrices = (price: number) =>
            communityEndpointPrices(
                Object.fromEntries(
                    COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => [
                        field.key,
                        price,
                    ]),
                ),
            );

        it("allows an equally priced target", () => {
            expect(
                isCommunityFallbackPricingAllowed(
                    uniformPrices(0.5),
                    uniformPrices(0.5),
                ),
            ).toBe(true);
        });

        it("allows a target that is cheaper on every field", () => {
            expect(
                isCommunityFallbackPricingAllowed(
                    uniformPrices(0.5),
                    uniformPrices(0.25),
                ),
            ).toBe(true);
        });

        it("rejects a target that is more expensive on any single field", () => {
            // Every price column, so a newly added one cannot silently escape
            // the same-or-lower rule.
            for (const field of COMMUNITY_ENDPOINT_PRICE_FIELDS) {
                expect(
                    isCommunityFallbackPricingAllowed(uniformPrices(0.5), {
                        ...uniformPrices(0.5),
                        [field.key]: 0.51,
                    }),
                ).toBe(false);
            }
        });
    });

    describe("community image endpoint billing", () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        const secret = "test-secret";
        const imageParams = {
            model: "gpt-image-1",
            width: 1024,
            height: 1024,
            quality: "medium",
            transparent: false,
            image: [],
        } as unknown as Parameters<typeof callCommunityImageEndpoint>[2];

        async function imageEndpoint(
            imagePricing: CommunityEndpointRuntime["imagePricing"],
        ): Promise<CommunityEndpointRuntime> {
            return {
                type: "proxy",
                id: "community-endpoint-id",
                ownerUserId: "owner-id",
                modelId: "voodoohop/gptimage",
                api: null,
                name: "gptimage",
                title: "GPT Image",
                description: null,
                modality: "image",
                imagePricing,
                inputModalities: null,
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "gpt-image-1",
                visibility: "public",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    secret,
                ),
                ...communityEndpointPrices({ completionImagePrice: 0.03 }),
            };
        }

        const OPENAI_IMAGE_USAGE = {
            input_tokens: 12,
            output_tokens: 1056,
            total_tokens: 1068,
            input_tokens_details: { text_tokens: 12, image_tokens: 0 },
        };

        it("bills request-priced endpoints one image even when usage is returned", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        data: [{ b64_json: "iVBORw0KGgo=" }],
                        usage: OPENAI_IMAGE_USAGE,
                    }),
                ),
            );

            const result = await callCommunityImageEndpoint(
                await imageEndpoint("request"),
                "a sprout",
                imageParams,
                secret,
            );
            expect(result.trackingData?.usage).toEqual({
                completionImageTokens: 1,
            });
        });

        it("bills token-priced endpoints with the provider-returned usage", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        data: [{ b64_json: TEST_PNG_BASE64 }],
                        usage: OPENAI_IMAGE_USAGE,
                    }),
                ),
            );

            const result = await callCommunityImageEndpoint(
                await imageEndpoint("tokens"),
                "a sprout",
                imageParams,
                secret,
            );
            expect(result.trackingData?.usage).toEqual({
                promptTextTokens: 12,
                promptImageTokens: 0,
                completionImageTokens: 1056,
            });
        });

        it("fails token-priced endpoints that stop returning usage", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        data: [{ b64_json: "iVBORw0KGgo=" }],
                    }),
                ),
            );

            await expect(
                callCommunityImageEndpoint(
                    await imageEndpoint("tokens"),
                    "a sprout",
                    imageParams,
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 502,
                message: expect.stringContaining("image token usage"),
            });
        });

        // "a sprout" is 8 bytes, so up to 1,032 text tokens; 65,536 tokens per
        // input image; 1024x1024 output is at most 16,384 tokens.
        it.each([
            [1032, 0, 16_384, 0, "bills"],
            [1033, 0, 16_384, 0, "rejects"],
            [12, 1, 16_384, 0, "rejects"],
            [12, 0, 16_385, 0, "rejects"],
            [12, 65_536, 16_384, 1, "bills"],
            [12, 65_537, 16_384, 1, "rejects"],
        ])(
            "text %i, input image %i, output %i tokens with %i input images: %s",
            async (text, inputImage, output, inputImages, outcome) => {
                vi.stubGlobal(
                    "fetch",
                    vi.fn(async (input) =>
                        String(input) === TEST_INPUT_IMAGE_URL
                            ? new Response(new Uint8Array(TEST_PNG_BYTES))
                            : Response.json({
                                  data: [{ b64_json: "iVBORw0KGgo=" }],
                                  usage: {
                                      input_tokens: text + inputImage,
                                      output_tokens: output,
                                      total_tokens: text + inputImage + output,
                                      input_tokens_details: {
                                          text_tokens: text,
                                          image_tokens: inputImage,
                                      },
                                  },
                              }),
                    ),
                );

                const call = callCommunityImageEndpoint(
                    await imageEndpoint("tokens"),
                    "a sprout",
                    {
                        ...imageParams,
                        image: Array(inputImages).fill(TEST_INPUT_IMAGE_URL),
                    },
                    secret,
                );
                if (outcome === "bills") {
                    await expect(call).resolves.toMatchObject({
                        trackingData: {
                            usage: { completionImageTokens: output },
                        },
                    });
                } else {
                    await expect(call).rejects.toMatchObject({ status: 502 });
                }
            },
        );

        it("forwards edits as multipart and bills provider image-token usage", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url === TEST_INPUT_IMAGE_URL) {
                    return new Response(new Uint8Array(TEST_PNG_BYTES));
                }

                expect(request.url).toBe(
                    "https://api.example.com/v1/images/edits",
                );
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_saved_token",
                );
                expect(request.headers.get("content-type")).toContain(
                    "multipart/form-data",
                );
                const formData = await request.formData();
                expect(formData.get("model")).toBe("gpt-image-1");
                expect(formData.get("prompt")).toBe("make it blue");
                expect(formData.get("size")).toBe("1024x1024");
                expect(formData.get("quality")).toBe("medium");
                expect(formData.get("image")).toBeInstanceOf(File);
                // n is optional and defaults to one; some edit endpoints
                // reject it (reported for Azure MAI-Image-2.7).
                expect(formData.get("n")).toBeNull();

                return Response.json({
                    data: [{ b64_json: TEST_PNG_BASE64 }],
                    usage: {
                        input_tokens: 54,
                        output_tokens: 1056,
                        total_tokens: 1110,
                        input_tokens_details: {
                            text_tokens: 12,
                            image_tokens: 42,
                        },
                    },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const result = await callCommunityImageEndpoint(
                await imageEndpoint("tokens"),
                "make it blue",
                { ...imageParams, image: [TEST_INPUT_IMAGE_URL] },
                secret,
            );

            expect(result.trackingData?.usage).toEqual({
                promptTextTokens: 12,
                promptImageTokens: 42,
                completionImageTokens: 1056,
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it("preserves an upstream unsupported-edit error", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input, init) => {
                    const request = new Request(input, init);
                    if (request.url === TEST_INPUT_IMAGE_URL) {
                        return new Response(new Uint8Array(TEST_PNG_BYTES));
                    }
                    return Response.json(
                        { error: { message: "Image edits are not supported" } },
                        { status: 405 },
                    );
                }),
            );

            await expect(
                callCommunityImageEndpoint(
                    await imageEndpoint("request"),
                    "make it blue",
                    { ...imageParams, image: [TEST_INPUT_IMAGE_URL] },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 405,
                message: expect.stringContaining(
                    "Image edits are not supported",
                ),
            });
        });
    });

    describe("community video endpoint billing", () => {
        const secret = "test-secret";

        async function videoEndpoint(): Promise<CommunityEndpointRuntime> {
            return {
                type: "proxy",
                id: "community-video-endpoint-id",
                ownerUserId: "owner-id",
                modelId: "voodoohop/video",
                api: null,
                name: "video",
                title: "Video",
                description: null,
                modality: "video",
                imagePricing: "request",
                inputModalities: ["text"],
                baseUrl: "https://api.example.com/generate-video",
                upstreamModel: "video-1",
                visibility: "public",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    secret,
                ),
                ...communityEndpointPrices({ completionVideoPrice: 0.08 }),
            };
        }

        it("forwards the requested duration but bills provider-reported seconds", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const request = new Request(input, init);
                expect(request.url).toBe(
                    "https://api.example.com/generate-video",
                );
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_saved_token",
                );
                await expect(request.json()).resolves.toEqual({
                    prompt: "a sprout",
                    duration: 4,
                    image: [
                        "https://media.example.com/start.jpg",
                        "https://media.example.com/end.jpg",
                    ],
                    reference_images: ["https://media.example.com/style.jpg"],
                    reference_videos: ["https://media.example.com/motion.mp4"],
                    reference_audios: ["https://media.example.com/audio.mp3"],
                });
                return Response.json({
                    data: [{ b64_json: TEST_MP4_BASE64 }],
                    usage: { duration: 3.5 },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const result = await callCommunityVideoEndpoint(
                await videoEndpoint(),
                "a sprout",
                {
                    duration: 4,
                    image: [
                        "https://media.example.com/start.jpg",
                        "https://media.example.com/end.jpg",
                    ],
                    reference_images: ["https://media.example.com/style.jpg"],
                    reference_videos: ["https://media.example.com/motion.mp4"],
                    reference_audios: ["https://media.example.com/audio.mp3"],
                },
                secret,
            );

            expect(result.mimeType).toBe("video/mp4");
            expect(result.durationSeconds).toBe(3.5);
            expect(result.trackingData.usage).toEqual({
                completionVideoSeconds: 3.5,
            });
            expect(Array.from(result.buffer)).toEqual(TEST_MP4_BYTES);
        });

        it("downloads URL responses and still validates the MP4 payload", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url.endsWith("/generate-video")) {
                    await expect(request.json()).resolves.toEqual({
                        prompt: "a sprout",
                        duration: 3,
                    });
                    return Response.json({
                        data: [
                            {
                                url: "https://api.example.com/assets/clip.mp4",
                            },
                        ],
                        usage: { duration: 3 },
                    });
                }
                expect(request.url).toBe(
                    "https://api.example.com/assets/clip.mp4",
                );
                expect(request.redirect).toBe("manual");
                return new Response(new Uint8Array(TEST_MP4_BYTES), {
                    headers: { "Content-Type": "video/mp4" },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const result = await callCommunityVideoEndpoint(
                await videoEndpoint(),
                "a sprout",
                { duration: 3 },
                secret,
            );

            expect(result.durationSeconds).toBe(3);
            expect(Array.from(result.buffer)).toEqual(TEST_MP4_BYTES);
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it("maps URL response stream failures to a provider error", async () => {
            const fetchMock = vi.fn(async (input) => {
                const url = String(input);
                if (url.endsWith("/generate-video")) {
                    return Response.json({
                        data: [
                            {
                                url: "https://api.example.com/assets/clip.mp4",
                            },
                        ],
                        usage: { duration: 3 },
                    });
                }
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.error(
                                new Error("upstream stream failed"),
                            );
                        },
                    }),
                );
            });
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    { duration: 3 },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 502,
                message: "Endpoint video could not be read",
            });
        });

        it("rejects a non-MP4 payload", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        data: [{ b64_json: TEST_INVALID_IMAGE_BASE64 }],
                        usage: { duration: 2 },
                    }),
                ),
            );

            await expect(
                callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    { duration: 2 },
                    secret,
                ),
            ).rejects.toMatchObject({ status: 502 });
        });

        it("rejects an MP4 brand header without media boxes", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        data: [{ b64_json: TEST_BARE_MP4_BASE64 }],
                        usage: { duration: 2 },
                    }),
                ),
            );

            await expect(
                callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    { duration: 2 },
                    secret,
                ),
            ).rejects.toMatchObject({ status: 502 });
        });

        it("leaves an omitted duration to the provider and bills its usage", async () => {
            const fetchMock = vi.fn(async (_input, init) => {
                expect(JSON.parse(init.body)).toEqual({ prompt: "a sprout" });
                return Response.json({
                    data: [{ b64_json: TEST_MP4_BASE64 }],
                    usage: { duration: 6.25 },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    {},
                    secret,
                ),
            ).resolves.toMatchObject({
                durationSeconds: 6.25,
                trackingData: { usage: { completionVideoSeconds: 6.25 } },
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it.each([undefined, null, {}, { duration: null }])(
            "falls back to requested duration when usage is missing: %j",
            async (usage) => {
                vi.stubGlobal(
                    "fetch",
                    vi.fn(async () =>
                        Response.json({
                            data: [{ b64_json: TEST_MP4_BASE64 }],
                            usage,
                        }),
                    ),
                );
                await expect(
                    callCommunityVideoEndpoint(
                        await videoEndpoint(),
                        "a sprout",
                        { duration: 5 },
                        secret,
                    ),
                ).resolves.toMatchObject({
                    durationSeconds: 5,
                    trackingData: { usage: { completionVideoSeconds: 5 } },
                });
            },
        );

        it.each([{ duration: 0 }, { duration: -1 }, { duration: "5" }])(
            "rejects invalid reported usage %j even when duration was requested",
            async (usage) => {
                vi.stubGlobal(
                    "fetch",
                    vi.fn(async () =>
                        Response.json({
                            data: [{ b64_json: TEST_MP4_BASE64 }],
                            usage,
                        }),
                    ),
                );
                await expect(
                    callCommunityVideoEndpoint(
                        await videoEndpoint(),
                        "a sprout",
                        { duration: 5 },
                        secret,
                    ),
                ).rejects.toMatchObject({
                    status: 502,
                    message: expect.stringContaining("usage.duration"),
                });
            },
        );

        it.each([
            [{ duration: 5 }, 6, "bills"],
            [{ duration: 5 }, 6.5, "rejects"],
            [{}, 121, "bills"],
            [{}, 121.5, "rejects"],
        ])(
            "requested %j, reported %s seconds: %s",
            async (params, duration, outcome) => {
                vi.stubGlobal(
                    "fetch",
                    vi.fn(async () =>
                        Response.json({
                            data: [{ b64_json: TEST_MP4_BASE64 }],
                            usage: { duration },
                        }),
                    ),
                );

                const call = callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    params,
                    secret,
                );
                if (outcome === "bills") {
                    await expect(call).resolves.toMatchObject({
                        trackingData: {
                            usage: { completionVideoSeconds: duration },
                        },
                    });
                } else {
                    await expect(call).rejects.toMatchObject({
                        status: 502,
                        message: expect.stringContaining("usage.duration"),
                    });
                }
            },
        );

        it("preserves upstream video failures", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(
                        { error: { message: "GPU unavailable" } },
                        { status: 503 },
                    ),
                ),
            );

            await expect(
                callCommunityVideoEndpoint(
                    await videoEndpoint(),
                    "a sprout",
                    { duration: 3 },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 503,
                message: expect.stringContaining("GPU unavailable"),
            });
        });
    });

    describe("community transcription endpoint billing", () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        const secret = "test-secret";

        async function transcriptionEndpoint(): Promise<CommunityEndpointRuntime> {
            return {
                type: "proxy",
                id: "community-endpoint-id",
                ownerUserId: "owner-id",
                modelId: "voodoohop/whisper",
                api: null,
                name: "whisper",
                title: "Whisper",
                description: null,
                modality: "transcription",
                imagePricing: "request",
                inputModalities: ["audio"],
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "whisper-1",
                visibility: "public",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    secret,
                ),
                ...communityEndpointPrices({ promptAudioPrice: 0.0000445 }),
            };
        }

        const audioFile = new File(
            [pcmToWav(new Uint8Array(32_000), 16_000)],
            "sample.wav",
            { type: "audio/wav" },
        );
        const transcriptionOptions = {
            file: audioFile,
            language: "en",
            responseFormat: "json",
        };

        it("forwards the file and bills the upstream-reported audio seconds", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const request = new Request(input, init);
                expect(request.url).toBe(
                    "https://api.example.com/v1/audio/transcriptions",
                );
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_saved_token",
                );
                expect(request.headers.get("content-type")).toContain(
                    "multipart/form-data",
                );
                const formData = await request.formData();
                expect(formData.get("model")).toBe("whisper-1");
                expect(formData.get("file")).toBeInstanceOf(File);
                expect(formData.get("language")).toBe("en");
                expect(formData.get("response_format")).toBe("verbose_json");

                return Response.json({
                    text: "Hello world",
                    usage: { duration: 12.5 },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                transcriptionOptions,
                secret,
            );

            expect(response.status).toBe(200);
            // The shared formatter re-emits the OpenAI json shape: the
            // upstream's usage block is normalized to usage.seconds.
            expect(await response.json()).toEqual({
                text: "Hello world",
                usage: { type: "duration", seconds: 12.5 },
            });
            expect(response.headers.get(MODEL_USED_HEADER)).toBe(
                "voodoohop/whisper",
            );
            expect(
                response.headers.get(USAGE_TYPE_HEADERS.promptAudioSeconds),
            ).toBe("12.5");
        });

        it("accepts whisper-style usage.seconds", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        text: "Hello",
                        usage: { seconds: 3 },
                    }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile },
                secret,
            );
            expect(
                response.headers.get(USAGE_TYPE_HEADERS.promptAudioSeconds),
            ).toBe("3");
        });

        it("accepts a top-level duration, which is where whisper verbose_json puts it", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({ text: "Hello", duration: 8.25 }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile },
                secret,
            );
            expect(
                response.headers.get(USAGE_TYPE_HEADERS.promptAudioSeconds),
            ).toBe("8.25");
        });

        it("explains the verbose_json requirement when the endpoint rejects it", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(
                        { error: { message: "unsupported response_format" } },
                        { status: 400 },
                    ),
                ),
            );

            const call = callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile },
                secret,
            );
            await expect(call).rejects.toThrow("response_format=verbose_json");
            await expect(call).rejects.toMatchObject({ status: 502 });
        });

        // Each upload may report its measured audio plus a 30-second window,
        // at most 24 hours.
        const uploads = {
            "1-second WAV": pcmToWav(new Uint8Array(32_000), 16_000),
            "quiet 200-second WAV": pcmToWav(new Uint8Array(20_000), 50),
            "100,000-second WAV": pcmToWav(new Uint8Array(200_000), 1),
            // One second of Opus whose timestamps start at one hour.
            "1-second clip of a stream": Uint8Array.from(
                atob(
                    "T2dnUwACAAAAAAAAAACnwdhfAAAAANq4X8ABE09wdXNIZWFkAQE4AUAfAAAAAABPZ2dTAAAAAAAAAAAAAKfB2F8BAAAA+/X/eQEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABLh0TQoAAAAAp8HYXwIAAADXjAE+EQ8ODg4ODg4ODg4ODg4ODg4OGAL5jsjhz5S+lx76gm6wGAIrLMOM2AvXBba9ENIYAissw4zYC9cFtr0Q0hgCKyzDjNgL1wW2vRDSGAIrLMOM2AvXBba9ENIYAissw4zYC9cFtr0Q0hgCKyzDjNgL1wW2vRDSGAIrLMOM2AvXBba9ENIYAissw4zYC9cFtr0Q0hgCKyzDjNgL1wW2vRDSGAIrLMOM2AvXBba9ENIYAissw4zYC9cFtr0Q0hgCKyzDjNgL1wW2vRDSGAIrLMOM2AvXBba9ENIYAissw4zYC9cFtr0Q0hgCKyzDjNgL1wW2vRDSGAIrLMOM2AvXBba9ENI=",
                ),
                (char) => char.charCodeAt(0),
            ),
        };
        it.each([
            ["1-second WAV", 31, "bills"],
            ["1-second WAV", 31.5, "rejects"],
            ["1-second clip of a stream", 30, "bills"],
            ["1-second clip of a stream", 40, "rejects"],
            ["quiet 200-second WAV", 230, "bills"],
            ["quiet 200-second WAV", 230.5, "rejects"],
            ["100,000-second WAV", 86_430, "bills"],
            ["100,000-second WAV", 86_430.5, "rejects"],
        ] as const)(
            "%s reporting %s seconds: %s",
            async (upload, seconds, outcome) => {
                vi.stubGlobal(
                    "fetch",
                    vi.fn(async () =>
                        Response.json({ text: "Hello", usage: { seconds } }),
                    ),
                );

                const call = callCommunityTranscriptionEndpoint(
                    await transcriptionEndpoint(),
                    {
                        file: new File([uploads[upload]], "sample.wav", {
                            type: "audio/wav",
                        }),
                    },
                    secret,
                );
                if (outcome === "bills") {
                    const response = await call;
                    expect(
                        response.headers.get(
                            USAGE_TYPE_HEADERS.promptAudioSeconds,
                        ),
                    ).toBe(String(seconds));
                } else {
                    await expect(call).rejects.toMatchObject({ status: 502 });
                }
            },
        );

        it.each([
            ["unreadable bytes", new Uint8Array(4_000)],
            ["a WAV without samples", pcmToWav(new Uint8Array(0), 16_000)],
        ])("refuses %s before calling the endpoint", async (_, bytes) => {
            const fetchMock = vi.fn();
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                callCommunityTranscriptionEndpoint(
                    await transcriptionEndpoint(),
                    { file: new File([bytes], "sample.wav") },
                    secret,
                ),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("fails rather than billing zero when the upstream reports no duration", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => Response.json({ text: "Hello" })),
            );

            await expect(
                callCommunityTranscriptionEndpoint(
                    await transcriptionEndpoint(),
                    { file: audioFile },
                    secret,
                ),
            ).rejects.toMatchObject({ status: 502 });
        });

        it("asks upstream for verbose_json even when the caller wants text, then formats down", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const formData = await new Request(input, init).formData();
                // text carries no usage object, so requesting it upstream would
                // make the request unbillable. verbose_json is what the probe
                // verified, and where whisper reports the duration.
                expect(formData.get("response_format")).toBe("verbose_json");
                return Response.json({
                    text: "Hello world",
                    usage: { seconds: 4 },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile, responseFormat: "text" },
                secret,
            );

            expect(response.headers.get("content-type")).toContain(
                "text/plain",
            );
            expect(await response.text()).toBe("Hello world");
            expect(
                response.headers.get(USAGE_TYPE_HEADERS.promptAudioSeconds),
            ).toBe("4");
        });

        it("serves verbose_json from the metered upstream body", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        text: "Hello world",
                        language: "en",
                        usage: { seconds: 6 },
                    }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile, responseFormat: "verbose_json" },
                secret,
            );

            expect(await response.json()).toMatchObject({
                text: "Hello world",
                task: "transcribe",
                language: "en",
                duration: 6,
            });
        });

        it("serves the endpoint's own segments and words, not an invented one", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        text: "Hello world. Goodbye.",
                        language: "en",
                        duration: 6,
                        segments: [
                            { id: 0, start: 0, end: 2.5, text: "Hello world." },
                            { id: 1, start: 3, end: 5.5, text: "Goodbye." },
                        ],
                        words: [
                            { word: "Hello", start: 0, end: 0.6 },
                            { word: "world.", start: 0.6, end: 2.5 },
                        ],
                    }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile, responseFormat: "verbose_json" },
                secret,
            );

            expect(await response.json()).toMatchObject({
                segments: [
                    { id: 0, start: 0, end: 2.5, text: "Hello world." },
                    { id: 1, start: 3, end: 5.5, text: "Goodbye." },
                ],
                words: [
                    { word: "Hello", start: 0, end: 0.6 },
                    { word: "world.", start: 0.6, end: 2.5 },
                ],
            });
        });

        it("falls back to one file-spanning segment when the endpoint reports none", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({ text: "Hello world", duration: 6 }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile, responseFormat: "verbose_json" },
                secret,
            );

            expect(await response.json()).toMatchObject({
                segments: [{ id: 0, start: 0, end: 6, text: "Hello world" }],
                words: [],
            });
        });

        it("skips upstream segments that are not fully timed", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({
                        text: "Hello world",
                        duration: 6,
                        segments: [
                            { start: 0, end: 2, text: "Hello" },
                            { start: 2, text: "world" },
                            { start: 4, end: 6 },
                        ],
                    }),
                ),
            );

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile, responseFormat: "verbose_json" },
                secret,
            );

            expect(await response.json()).toMatchObject({
                segments: [{ id: 0, start: 0, end: 2, text: "Hello" }],
            });
        });

        it("rejects diarized_json rather than answering with empty segments", async () => {
            const fetchMock = vi.fn(async () =>
                Response.json({ text: "Hello", usage: { seconds: 1 } }),
            );
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                callCommunityTranscriptionEndpoint(
                    await transcriptionEndpoint(),
                    { file: audioFile, responseFormat: "diarized_json" },
                    secret,
                ),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("asks upstream for verbose_json, the shape the probe verified", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const formData = await new Request(input, init).formData();
                expect(formData.get("response_format")).toBe("verbose_json");
                return Response.json({ text: "Hello", usage: { seconds: 2 } });
            });
            vi.stubGlobal("fetch", fetchMock);

            const response = await callCommunityTranscriptionEndpoint(
                await transcriptionEndpoint(),
                { file: audioFile },
                secret,
            );
            expect(
                response.headers.get(USAGE_TYPE_HEADERS.promptAudioSeconds),
            ).toBe("2");
        });

        it("propagates upstream transcription failures", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(
                        { error: { message: "Audio file too long" } },
                        { status: 413 },
                    ),
                ),
            );

            await expect(
                callCommunityTranscriptionEndpoint(
                    await transcriptionEndpoint(),
                    transcriptionOptions,
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 413,
                message: expect.stringContaining("Audio file too long"),
            });
        });
    });

    describe("community speech endpoint billing", () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        const secret = "test-secret";
        const TEST_MP3_BYTES = [73, 68, 51, 3, 4, 16, 0, 0, 0, 0];

        async function speechEndpoint(): Promise<CommunityEndpointRuntime> {
            return {
                type: "proxy",
                id: "community-speech-endpoint-id",
                api: null,
                ownerUserId: "owner-id",
                modelId: "voodoohop/kokoro",
                name: "kokoro",
                title: "Kokoro",
                description: null,
                modality: "speech",
                imagePricing: "request",
                inputModalities: ["text"],
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "kokoro-1",
                visibility: "public",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    secret,
                ),
                ...communityEndpointPrices({ completionAudioPrice: 0.00002 }),
            };
        }

        it("forwards the OpenAI speech fields and bills the input characters", async () => {
            const fetchMock = vi.fn(async (input, init) => {
                const request = new Request(input, init);
                expect(request.url).toBe(
                    "https://api.example.com/v1/audio/speech",
                );
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_saved_token",
                );
                await expect(request.json()).resolves.toEqual({
                    model: "kokoro-1",
                    input: "Hello world",
                    voice: "alloy",
                    response_format: "mp3",
                });
                return new Response(new Uint8Array(TEST_MP3_BYTES), {
                    headers: { "Content-Type": "audio/mpeg" },
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            const response = await callCommunitySpeechEndpoint(
                await speechEndpoint(),
                {
                    input: "Hello world",
                    voice: "alloy",
                    responseFormat: "mp3",
                },
                secret,
            );

            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("audio/mpeg");
            expect(response.headers.get(MODEL_USED_HEADER)).toBe(
                "voodoohop/kokoro",
            );
            // 11 code points in "Hello world" — the same character count
            // first-party TTS stores in completionAudioTokens.
            expect(
                Number(
                    response.headers.get(
                        USAGE_TYPE_HEADERS.completionAudioTokens,
                    ),
                ),
            ).toBe(11);
            expect(
                Array.from(new Uint8Array(await response.arrayBuffer())),
            ).toEqual(TEST_MP3_BYTES);
        });

        it("fails audio over the community response cap", async () => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(
                    new Uint8Array(MAX_COMMUNITY_MEDIA_RESPONSE_BYTES + 1),
                    { headers: { "Content-Type": "audio/mpeg" } },
                ),
            );

            await expect(
                callCommunitySpeechEndpoint(
                    await speechEndpoint(),
                    { input: "Hello", voice: "alloy", responseFormat: "mp3" },
                    secret,
                ).then((response) => response.arrayBuffer()),
            ).rejects.toThrow("Community speech response is too large");
        });

        it("uses the existing UTF-16 character count for billing", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(
                    async () =>
                        new Response(new Uint8Array(TEST_MP3_BYTES), {
                            headers: { "Content-Type": "audio/mpeg" },
                        }),
                ),
            );

            const response = await callCommunitySpeechEndpoint(
                await speechEndpoint(),
                {
                    // First-party TTS uses JavaScript string length.
                    input: `hi${String.fromCodePoint(0x1f30d)}`,
                    voice: "alloy",
                    responseFormat: "mp3",
                },
                secret,
            );
            expect(
                Number(
                    response.headers.get(
                        USAGE_TYPE_HEADERS.completionAudioTokens,
                    ),
                ),
            ).toBe(4);
        });

        it("bills UTF-8 bytes when the listing is priced per byte", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(
                    async () =>
                        new Response(new Uint8Array(TEST_MP3_BYTES), {
                            headers: { "Content-Type": "audio/mpeg" },
                        }),
                ),
            );
            const billed = async (speechPricing: "character" | "byte") => {
                const response = await callCommunitySpeechEndpoint(
                    { ...(await speechEndpoint()), speechPricing },
                    { input: "A你🙂", voice: "alloy", responseFormat: "mp3" },
                    secret,
                );
                return Number(
                    response.headers.get(
                        USAGE_TYPE_HEADERS.completionAudioTokens,
                    ),
                );
            };

            expect(await billed("byte")).toBe(8);
            expect(await billed("character")).toBe(4);
        });

        it("propagates upstream speech failures", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(
                        { error: { message: "GPU unavailable" } },
                        { status: 503 },
                    ),
                ),
            );

            await expect(
                callCommunitySpeechEndpoint(
                    await speechEndpoint(),
                    {
                        input: "Hello world",
                        voice: "alloy",
                        responseFormat: "mp3",
                    },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 503,
                message: expect.stringContaining("GPU unavailable"),
            });
        });

        it("rejects a non-audio payload", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json({ data: [{ b64_json: "aGVsbG8=" }] }),
                ),
            );

            await expect(
                callCommunitySpeechEndpoint(
                    await speechEndpoint(),
                    {
                        input: "Hello world",
                        voice: "alloy",
                        responseFormat: "mp3",
                    },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 502,
                message: expect.stringContaining("did not return binary audio"),
            });
        });

        it("maps connection failures to a provider error", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => {
                    throw new Error("connection refused");
                }),
            );

            await expect(
                callCommunitySpeechEndpoint(
                    await speechEndpoint(),
                    {
                        input: "Hello world",
                        voice: "alloy",
                        responseFormat: "mp3",
                    },
                    secret,
                ),
            ).rejects.toMatchObject({
                status: 502,
                message: expect.stringContaining(
                    "timed out or could not connect",
                ),
            });
        });
    });

    async function chatEndpoint(
        secret: string,
    ): Promise<CommunityEndpointRuntime> {
        return {
            type: "proxy",
            id: "community-endpoint-id",
            ownerUserId: "owner-id",
            modelId: "voodoohop/openai",
            name: "openai",
            title: "OpenAI",
            description: null,
            modality: "text",
            imagePricing: "request",
            inputModalities: null,
            baseUrl: "https://api.example.com/v1/chat/completions",
            api: "chat_completions",
            upstreamModel: "gpt-4.1-mini",
            visibility: "public",
            paidOnly: false,
            perUserRpm: null,
            fallbacks: [],
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                secret,
            ),
            ...communityEndpointPrices({
                promptTextPrice: 0.1,
                completionTextPrice: 0.1,
            }),
        };
    }

    it("builds direct Chat gateway context with the saved token", async () => {
        const secret = "test-secret";
        const endpoint = await chatEndpoint(secret);
        const modelDefinition = communityModelDefinition(endpoint);

        const context = await communityEndpointGatewayContext({
            endpoint,
            modelDefinition,
            requestData: {
                messages: [{ role: "user", content: "hello" }],
                max_tokens: 5,
            },
            secret,
            portkeyGatewayUrl: "https://portkey.test",
            userApiKey: "sk_user_key",
            parentRequestId: "parent-request-id",
        });

        expect(context).toMatchObject({
            max_tokens: 5,
            requestedModel: endpoint.modelId,
            portkeyGatewayUrl: "https://portkey.test",
            userApiKey: "sk_user_key",
            modelConfig: {
                provider: "openai",
                directEndpoint: endpoint.baseUrl,
                authKey: "sk_saved_token",
                model: "gpt-4.1-mini",
            },
        });
        expect(context.modelDef).toBe(modelDefinition);
        expect(context).not.toHaveProperty("messages");
    });

    it("fails a community answer read whole once it outgrows the JSON cap", async () => {
        const secret = "test-secret";
        const endpoint = await chatEndpoint(secret);
        const messages = [{ role: "user", content: "hi" }];
        const context = await communityEndpointGatewayContext({
            endpoint,
            modelDefinition: communityModelDefinition(endpoint),
            requestData: { model: endpoint.modelId, messages },
            secret,
            portkeyGatewayUrl: "https://portkey.test",
            userApiKey: "sk_user_key",
            parentRequestId: "parent-request-id",
        });
        // 3 MiB: over the cap for an answer read whole, under the stream cap.
        let sent = 0;
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    if (sent++ === 3) return controller.close();
                    controller.enqueue(new Uint8Array(1024 * 1024));
                },
                cancel,
            },
            { highWaterMark: 0 },
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));

        await expect(generateTextPortkey(messages, context)).rejects.toThrow(
            "Community endpoint response is too large",
        );
        await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
    });

    describe("endpoint agents", () => {
        const secret = "test-secret";

        function endpointAgent(
            overrides: Partial<EndpointAgentCommunityEndpointRuntime> = {},
        ): EndpointAgentCommunityEndpointRuntime {
            return {
                type: "endpoint_agent",
                id: "agent-endpoint-id",
                ownerUserId: "owner-id",
                modelId: "voodoohop/agent",
                name: "agent",
                title: "Agent",
                description: null,
                modality: "text",
                imagePricing: "request",
                inputModalities: null,
                baseUrl: "https://agent.example.com/v1/chat/completions",
                api: "chat_completions",
                upstreamModel: "agent",
                visibility: "public",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                ...communityEndpointPrices({}),
                ...overrides,
            };
        }

        async function contextFor(
            endpoint: CommunityEndpointRuntime,
            parentApiKeyId?: string,
            parentRequestId = "parent-request-id",
        ) {
            return communityEndpointGatewayContext({
                endpoint,
                modelDefinition: communityModelDefinition(endpoint),
                requestData: {
                    messages: [{ role: "user", content: "make a video" }],
                },
                secret,
                portkeyGatewayUrl: "https://portkey.test",
                userApiKey: "sk_user_key",
                parentRequestId,
                parentApiKeyId,
            });
        }

        it("authenticates as a run token, not the caller's key", async () => {
            const endpoint = endpointAgent({
                api: "responses",
                baseUrl: "https://agent.example.com/custom/responses?version=1",
            });
            const context = await contextFor(endpoint, "parent-key-id");

            const token = String(context.modelConfig?.authKey);
            expect(token).toMatch(/^ag_/);
            expect(token).not.toContain("sk_user_key");
            expect(context.modelConfig?.responsesEndpoint).toBe(
                endpoint.baseUrl,
            );

            const claims = await verifyAgentRunToken(token, secret);
            expect(claims).toMatchObject({ parentApiKeyId: "parent-key-id" });
        });

        it("passes arbitrary metadata without changing model identity or delegation", async () => {
            const endpoint = endpointAgent();
            const context = await communityEndpointGatewayContext({
                endpoint,
                modelDefinition: communityModelDefinition(endpoint),
                requestData: {
                    model: endpoint.modelId,
                    metadata: {
                        model: "test/brain",
                        custom_key: "custom value",
                    },
                    messages: [{ role: "user", content: "hello" }],
                },
                secret,
                portkeyGatewayUrl: "https://portkey.test",
                userApiKey: "sk_user_key",
                parentRequestId: "parent-request-id",
                parentApiKeyId: "parent-key-id",
            });

            expect(context.requestedModel).toBe(endpoint.modelId);
            expect(context.modelConfig?.model).toBe(endpoint.upstreamModel);
            expect(context.metadata).toEqual({
                model: "test/brain",
                custom_key: "custom value",
            });
            expect(context).not.toHaveProperty("agent_model");
            const token = String(context.modelConfig?.authKey);
            expect(token).toMatch(/^ag_/);
            expect(token).not.toContain("sk_user_key");
            expect(await verifyAgentRunToken(token, secret)).toMatchObject({
                parentApiKeyId: "parent-key-id",
                parentRequestId: "parent-request-id",
                managedAgentId: endpoint.id,
                agentModelId: endpoint.modelId,
            });
            const defaultContext = await contextFor(endpoint, "parent-key-id");
            expect(defaultContext.modelConfig?.model).toBe(
                endpoint.upstreamModel,
            );
        });

        it("carries the parent request id so a run's generations can be grouped", async () => {
            const endpoint = endpointAgent();
            const context = await contextFor(
                endpoint,
                "parent-key-id",
                "req-abc",
            );

            const claims = await verifyAgentRunToken(
                String(context.modelConfig?.authKey),
                secret,
            );
            expect(claims.parentRequestId).toBe("req-abc");

            // Fallback attempts share the parent request but still receive
            // distinct signed credentials.
            const second = await contextFor(
                endpoint,
                "parent-key-id",
                "req-abc",
            );
            const secondClaims = await verifyAgentRunToken(
                String(second.modelConfig?.authKey),
                secret,
            );
            expect(secondClaims.parentRequestId).toBe("req-abc");
            expect(String(second.modelConfig?.authKey)).not.toBe(
                String(context.modelConfig?.authKey),
            );
        });

        it("expires a run token minted inside a run when that run does", async () => {
            const endpoint = endpointAgent();
            // Time left; just past expiry, which verification still accepts
            // within its clock-skew tolerance; and a run token minted on a
            // clock running a second ahead.
            for (const secondsLeft of [
                60,
                -2,
                AGENT_RUN_TOKEN_TTL_SECONDS + 1,
            ]) {
                const parentRunExpiresAt =
                    Math.floor(Date.now() / 1000) + secondsLeft;
                const nested = await communityEndpointGatewayContext({
                    endpoint,
                    modelDefinition: communityModelDefinition(endpoint),
                    requestData: {
                        messages: [{ role: "user", content: "hi" }],
                    },
                    secret,
                    portkeyGatewayUrl: "https://portkey.test",
                    userApiKey: "sk_user_key",
                    parentRequestId: "parent-request-id",
                    parentApiKeyId: "parent-key-id",
                    parentRun: { depth: 1, expiresAt: parentRunExpiresAt },
                });
                const nestedClaims = await verifyAgentRunToken(
                    String(nested.modelConfig?.authKey),
                    secret,
                );
                expect(nestedClaims.expiresAt).toBe(parentRunExpiresAt);
            }

            const topLevelClaims = await verifyAgentRunToken(
                String(
                    (await contextFor(endpoint, "parent-key-id")).modelConfig
                        ?.authKey,
                ),
                secret,
            );
            expect(topLevelClaims.expiresAt - topLevelClaims.issuedAt).toBe(
                AGENT_RUN_TOKEN_TTL_SECONDS,
            );
        });

        it("mints each nested agent call one level deeper and refuses past the limit", async () => {
            const endpoint = endpointAgent();
            const callAgent = (parentRun?: AgentRunClaims) =>
                communityEndpointGatewayContext({
                    endpoint,
                    modelDefinition: communityModelDefinition(endpoint),
                    requestData: {
                        messages: [{ role: "user", content: "hi" }],
                    },
                    secret,
                    portkeyGatewayUrl: "https://portkey.test",
                    userApiKey: "sk_user_key",
                    parentRequestId: "parent-request-id",
                    parentApiKeyId: "parent-key-id",
                    parentRun,
                });

            // A call with a regular key starts at depth 1; each call made
            // with the previous hop's run token goes one level deeper.
            let parentRun: AgentRunClaims | undefined;
            for (let depth = 1; depth <= MAX_AGENT_RUN_DEPTH; depth++) {
                const context = await callAgent(parentRun);
                parentRun = await verifyAgentRunToken(
                    String(context.modelConfig?.authKey),
                    secret,
                );
                expect(parentRun.depth).toBe(depth);
            }
            await expect(callAgent(parentRun)).rejects.toMatchObject({
                status: 400,
                message: `Agents can call other agents at most ${MAX_AGENT_RUN_DEPTH} levels deep`,
            });
        });

        // The complement of the test above, and the reason an agent listing
        // has nowhere to store a credential: only a proxy sends one.
        it("sends a proxy listing's saved bearer, never a run token", async () => {
            const { type: _type, ...base } = endpointAgent();
            const endpoint: CommunityEndpointRuntime = {
                ...base,
                type: "proxy",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    secret,
                ),
            };
            const context = await contextFor(endpoint, "parent-key-id");
            expect(context.modelConfig?.authKey).toBe("sk_saved_token");
        });

        it("always scopes managed agents to their listing id", async () => {
            const { type: _type, ...base } = endpointAgent();
            const endpoint: CommunityEndpointRuntime = {
                ...base,
                id: "managed-agent-id",
                type: "prompt_agent",
                upstreamModel: "managed-agent-id",
            };
            const context = await contextFor(endpoint, "parent-key-id");
            const token = String(context.modelConfig?.authKey);
            const claims = await verifyAgentRunToken(token, secret);
            expect(claims).toMatchObject({
                parentApiKeyId: "parent-key-id",
                parentRequestId: "parent-request-id",
                managedAgentId: "managed-agent-id",
            });
        });

        it("refuses to delegate when there is no key to bill", async () => {
            const endpoint = endpointAgent();
            await expect(contextFor(endpoint, undefined)).rejects.toThrow(
                "no API key to bill",
            );
        });

        it("refuses to delegate from an endpoint that charges a price", async () => {
            const endpoint = endpointAgent({
                ...communityEndpointPrices({ promptTextPrice: 0.1 }),
            });
            await expect(contextFor(endpoint, "parent-key-id")).rejects.toThrow(
                "is not free",
            );
        });
    });
});

for (const protocol of ["chat_completions", "responses", "text"] as const) {
    const api = protocol === "text" ? "chat_completions" : protocol;
    fixtureTest(
        `routes ${protocol} metadata through JSON and SSE with caller-scoped delegation`,
        async ({ apiKey }) => {
            const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
            const modelName = `agent-${crypto.randomUUID().slice(0, 8)}`;
            const modelId = communityModelId(ownerGithubUsername, modelName);
            const path =
                protocol === "text"
                    ? "/text"
                    : api === "responses"
                      ? "/v1/responses"
                      : "/v1/chat/completions";
            const input =
                api === "responses"
                    ? { input: "hello" }
                    : { messages: [{ role: "user", content: "hello" }] };
            const agentUrl = `https://agent.example.com/v1/${api === "responses" ? "responses" : "chat/completions"}`;
            const ownerUserId = await createTestUser({
                githubId: nextAllowedGithubId(),
                githubUsername: ownerGithubUsername,
            });
            await insertCommunityEndpoints({
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                type: "endpoint_agent",
                visibility: "public",
                name: modelName,
                api,
                baseUrl: agentUrl,
                upstreamModel: "polli",
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            const upstreamModels: string[] = [];
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input, init) => {
                    const request = new Request(input, init);
                    if (request.url === agentUrl) {
                        const token =
                            request.headers
                                .get("authorization")
                                ?.replace(/^Bearer\s+/i, "") ?? "";
                        expect(token).toMatch(/^ag_/);
                        expect(token).not.toContain(apiKey);
                        const claims = await verifyAgentRunToken(
                            token,
                            env.BETTER_AUTH_SECRET,
                        );
                        expect(claims.parentApiKeyId).toBeTruthy();
                        expect(claims.parentRequestId).toBeTruthy();
                        const body = (await request.json()) as Record<
                            string,
                            unknown
                        >;
                        expect(body).not.toHaveProperty("agent_model");
                        expect(body.model).toBe("polli");
                        const metadata = body.metadata as
                            | Record<string, string>
                            | undefined;
                        if (metadata)
                            expect(metadata.custom_key).toBe("unchanged");
                        const innerModel =
                            metadata?.model ?? String(body.model);
                        upstreamModels.push(innerModel);
                        const usage = {
                            prompt_tokens: 2,
                            completion_tokens: 3,
                            total_tokens: 5,
                        };
                        if (api === "responses") {
                            const response = {
                                id: "resp_agent",
                                object: "response",
                                created_at: 1,
                                status: "completed",
                                model: innerModel,
                                output: [
                                    {
                                        id: "msg_agent",
                                        type: "message",
                                        role: "assistant",
                                        status: "completed",
                                        content: [
                                            {
                                                type: "output_text",
                                                text: innerModel,
                                                annotations: [],
                                            },
                                        ],
                                    },
                                ],
                                usage: {
                                    input_tokens: 2,
                                    output_tokens: 3,
                                    total_tokens: 5,
                                },
                            };
                            return body.stream
                                ? new Response(
                                      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 0, response })}\n\n`,
                                      {
                                          headers: {
                                              "Content-Type":
                                                  "text/event-stream",
                                          },
                                      },
                                  )
                                : Response.json(response);
                        }
                        if (body.stream) {
                            const chunks = [
                                {
                                    choices: [
                                        {
                                            index: 0,
                                            delta: {
                                                role: "assistant",
                                                content: innerModel,
                                            },
                                            finish_reason: null,
                                        },
                                    ],
                                },
                                {
                                    choices: [
                                        {
                                            index: 0,
                                            delta: {},
                                            finish_reason: "stop",
                                        },
                                    ],
                                },
                                { choices: [], usage },
                            ].map(
                                (chunk) =>
                                    `data: ${JSON.stringify({ id: "agent", object: "chat.completion.chunk", created: 1, model: innerModel, ...chunk })}\n\n`,
                            );
                            return new Response(
                                `${chunks.join("")}data: [DONE]\n\n`,
                                {
                                    headers: {
                                        "Content-Type": "text/event-stream",
                                    },
                                },
                            );
                        }
                        return Response.json({
                            id: "agent",
                            object: "chat.completion",
                            model: innerModel,
                            choices: [
                                {
                                    index: 0,
                                    message: {
                                        role: "assistant",
                                        content: innerModel,
                                    },
                                    finish_reason: "stop",
                                },
                            ],
                            usage,
                        });
                    }
                    if (isBillingFetch(request))
                        return Response.json({ data: [] });
                    throw new Error(`Unexpected fetch: ${request.url}`);
                }),
            );

            for (const stream of [false, true]) {
                for (const agentModel of [
                    undefined,
                    "test/brain-one",
                    "test/brain-two",
                    "test/brain-both",
                ]) {
                    const response = await fetchGen(
                        new Request(`https://gen.pollinations.ai${path}`, {
                            method: "POST",
                            headers: {
                                Authorization: `Bearer ${apiKey}`,
                                "Content-Type": "application/json",
                            },
                            body: JSON.stringify({
                                model: legacyCommunityModelId(
                                    ownerGithubUsername,
                                    modelName,
                                ),
                                ...input,
                                stream,
                                ...(agentModel
                                    ? {
                                          metadata: {
                                              model: agentModel,
                                              custom_key: "unchanged",
                                          },
                                      }
                                    : {}),
                                ...(stream && api === "chat_completions"
                                    ? {
                                          stream_options: {
                                              include_usage: true,
                                          },
                                      }
                                    : {}),
                            }),
                        }),
                    );
                    expect(response.status).toBe(200);
                    expect(response.headers.get("x-model-used")).toBe(modelId);
                    const innerModel = agentModel ?? "polli";
                    if (api === "responses") {
                        const body = await response.text();
                        expect(body).toContain(`"text":"${innerModel}"`);
                        expect(body).toContain('"input_tokens":2');
                        if (stream)
                            expect(body).toContain("event: response.completed");
                    } else if (stream) {
                        const body = await response.text();
                        expect(body).toContain(`"content":"${innerModel}"`);
                        expect(body).toContain('"finish_reason":"stop"');
                        expect(body).toContain('"choices":[]');
                        expect(body).toContain("[DONE]");
                    } else if (protocol === "text") {
                        expect(await response.text()).toBe(innerModel);
                    } else {
                        expect(await response.json()).toMatchObject({
                            choices: [{ message: { content: innerModel } }],
                        });
                    }
                }
            }
            expect(upstreamModels).toEqual([
                "polli",
                "test/brain-one",
                "test/brain-two",
                "test/brain-both",
                "polli",
                "test/brain-one",
                "test/brain-two",
                "test/brain-both",
            ]);
        },
    );
}

for (const api of ["chat_completions", "responses"] as const) {
    fixtureTest(
        `an agent run calling an agent over ${api} hands on only its remaining time`,
        async () => {
            const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
            const modelName = `agent-${crypto.randomUUID().slice(0, 8)}`;
            const route =
                api === "responses" ? "responses" : "chat/completions";
            const agentUrl = `https://agent.example.com/v1/${route}`;
            const ownerUserId = await createTestUser({
                githubId: nextAllowedGithubId(),
                githubUsername: ownerGithubUsername,
            });
            await insertCommunityEndpoints({
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                type: "endpoint_agent",
                visibility: "public",
                name: modelName,
                api,
                baseUrl: agentUrl,
                upstreamModel: "polli",
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const runToken = await signAgentRunToken({
                secret: env.BETTER_AUTH_SECRET,
                parentApiKeyId: caller.id,
                parentRequestId: crypto.randomUUID(),
                managedAgentId: "agent-listing-id",
                expiresIn: 60,
            });
            const run = await verifyAgentRunToken(
                runToken,
                env.BETTER_AUTH_SECRET,
            );

            const upstreamTokens: string[] = [];
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input, init) => {
                    const request = new Request(input, init);
                    if (request.url === agentUrl) {
                        upstreamTokens.push(
                            request.headers
                                .get("authorization")
                                ?.replace(/^Bearer\s+/i, "") ?? "",
                        );
                        return Response.json(
                            api === "responses"
                                ? {
                                      id: "resp_agent",
                                      object: "response",
                                      created_at: 1,
                                      status: "completed",
                                      model: "polli",
                                      output: [
                                          {
                                              id: "msg_agent",
                                              type: "message",
                                              role: "assistant",
                                              status: "completed",
                                              content: [
                                                  {
                                                      type: "output_text",
                                                      text: "ok",
                                                      annotations: [],
                                                  },
                                              ],
                                          },
                                      ],
                                      usage: {
                                          input_tokens: 2,
                                          output_tokens: 3,
                                          total_tokens: 5,
                                      },
                                  }
                                : {
                                      id: "agent",
                                      object: "chat.completion",
                                      model: "polli",
                                      choices: [
                                          {
                                              index: 0,
                                              message: {
                                                  role: "assistant",
                                                  content: "ok",
                                              },
                                              finish_reason: "stop",
                                          },
                                      ],
                                      usage: {
                                          prompt_tokens: 2,
                                          completion_tokens: 3,
                                          total_tokens: 5,
                                      },
                                  },
                        );
                    }
                    if (isBillingFetch(request))
                        return Response.json({ data: [] });
                    throw new Error(`Unexpected fetch: ${request.url}`);
                }),
            );

            const response = await fetchGen(
                `https://gen.pollinations.ai/v1/${route}`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${runToken}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: communityModelId(ownerGithubUsername, modelName),
                        ...(api === "responses"
                            ? { input: "hello" }
                            : {
                                  messages: [
                                      { role: "user", content: "hello" },
                                  ],
                              }),
                    }),
                },
            );
            expect(response.status, await response.text()).toBe(200);
            expect(upstreamTokens).toHaveLength(1);
            const nested = await verifyAgentRunToken(
                upstreamTokens[0],
                env.BETTER_AUTH_SECRET,
            );
            expect(nested.parentApiKeyId).toBe(caller.id);
            expect(nested.expiresAt).toBe(run.expiresAt);
        },
    );
}

fixtureTest(
    "routes Chat and adapted Responses through an exact community Chat URL with its saved token",
    async ({ paidApiKey: apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `openai-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const chatUrl =
            "https://api.example.com/custom/generate?deployment=mini";
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "OpenAI via community endpoint",
            api: "chat_completions",
            baseUrl: chatUrl,
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "Bearer sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);

            if (request.url === chatUrl) {
                expect(init?.signal).toBeInstanceOf(AbortSignal);
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_saved_token",
                );
                expect(request.headers.has("x-portkey-provider")).toBe(false);
                expect(request.redirect).toBe("manual");
                await expect(request.json()).resolves.toMatchObject({
                    model: "gpt-4.1-mini",
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                    stream: false,
                });

                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    // The upstream names itself, as a real provider does. Our
                    // id has to win over it, or a community model is recorded
                    // under whatever its owner happens to proxy.
                    model: "gpt-4.1-mini",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                });
            }

            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }

            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                }),
            }),
        );

        expect(response.status).toBe(200);
        // Billing and analytics read the header, and it names OUR model even
        // though the upstream called itself something else.
        expect(response.headers.get("x-model-used")).toBe(modelId);
        const body = await response.json();
        // The OpenAI-compatible body still echoes the upstream's own name,
        // which is what a provider's response carries. It disagrees with the
        // header on purpose today; see the follow-up issue on aligning them.
        expect(body).toMatchObject({
            model: "gpt-4.1-mini",
            choices: [{ message: { content: "ok" } }],
            usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        });

        const legacyResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: legacyCommunityModelId(
                        ownerGithubUsername,
                        modelName,
                    ),
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                }),
            }),
        );
        expect(legacyResponse.status).toBe(200);
        const legacyBody = await legacyResponse.json();
        expect(legacyBody).toMatchObject({
            model: "gpt-4.1-mini",
            choices: [{ message: { content: "ok" } }],
        });

        const overrideResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    metadata: { model: "test/brain" },
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                }),
            }),
        );
        expect(overrideResponse.status).toBe(200);
        expect(await overrideResponse.json()).toMatchObject({
            model: "gpt-4.1-mini",
        });

        const responses = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    input: "hello",
                    max_output_tokens: 5,
                }),
            }),
        );
        // The Chat-registered endpoint answers Responses through Chat.
        expect(responses.status).toBe(200);
        expect(responses.headers.get("x-model-used")).toBe(modelId);
        expect(responses.headers.get("x-usage-prompt-text-tokens")).toBe("2");
        await expect(responses.json()).resolves.toMatchObject({
            object: "response",
            status: "completed",
            model: modelId,
            output: [
                {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "ok" }],
                },
            ],
            usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
        });
        const models = (await (
            await fetchGen("https://gen.pollinations.ai/v1/models")
        ).json()) as { data: { id: string; supported_endpoints?: string[] }[] };
        const supportedEndpoints = models.data.find(
            (model) => model.id === modelId,
        )?.supported_endpoints;
        expect(supportedEndpoints).toContain("/v1/chat/completions");
        expect(supportedEndpoints).toContain("/v1/responses");

        const upstreamCalls = fetchMock.mock.calls.filter(
            ([input, init]) => new Request(input, init).url === chatUrl,
        );
        expect(upstreamCalls).toHaveLength(4);
    },
);

fixtureTest.each([{ api: "chat_completions" }, { api: "responses" }] as const)(
    "registers a $api endpoint without SSE and serves and bills stream: false and stream: true",
    async ({ api }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `nosse-${crypto.randomUUID().slice(0, 8)}`;
        const url = `https://plain-json.example.com/v1/${api}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const caller = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 10 },
        });
        const usage =
            api === "responses"
                ? { input_tokens: 2, output_tokens: 3, total_tokens: 5 }
                : { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
        // A plain JSON server: it ignores `stream` and never sends SSE.
        const upstreamStreams: unknown[] = [];
        const events: Record<string, unknown>[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url === url) {
                    upstreamStreams.push(
                        ((await request.json()) as { stream?: unknown }).stream,
                    );
                    return Response.json(
                        api === "responses"
                            ? {
                                  id: "resp_plain",
                                  object: "response",
                                  created_at: 1,
                                  model: "plain-json",
                                  status: "completed",
                                  output: [
                                      {
                                          id: "msg_plain",
                                          type: "message",
                                          role: "assistant",
                                          status: "completed",
                                          content: [
                                              {
                                                  type: "output_text",
                                                  text: "plain answer",
                                                  annotations: [],
                                              },
                                          ],
                                      },
                                  ],
                                  usage,
                              }
                            : {
                                  id: "chatcmpl_plain",
                                  object: "chat.completion",
                                  created: 1,
                                  model: "plain-json",
                                  choices: [
                                      {
                                          index: 0,
                                          message: {
                                              role: "assistant",
                                              content: "plain answer",
                                          },
                                          finish_reason: "stop",
                                      },
                                  ],
                                  usage,
                              },
                    );
                }
                if (isBillingFetch(request)) {
                    if (new URL(request.url).pathname === "/v0/events")
                        events.push(
                            ...parseIngestedEvents(await request.text()),
                        );
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );
        const enterApi = await createEnterCommunityApi();
        const enterPost = async (path: string, body: unknown) =>
            fetchEnterApi(
                enterApi,
                new Request(
                    `http://localhost:3000/api/community-endpoints${path}`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization:
                                await sessionAuthorization(ownerUserId),
                        },
                        body: JSON.stringify(body),
                    },
                ),
            );

        // 1. The endpoint test passes and reports the missing capability.
        const probe = await enterPost("/test", {
            api,
            url,
            bearerToken: "plain-token",
            model: "plain-json",
        });
        expect(probe.status).toBe(200);
        await expect(probe.json()).resolves.toMatchObject({
            ok: true,
            streaming: false,
            usage,
        });

        // 2. Registration stores it, then the model is published.
        const registered = await enterPost("", {
            name: modelName,
            title: "Plain JSON",
            api,
            url,
            upstreamModel: "plain-json",
            bearerToken: "plain-token",
            visibility: "public",
            advertised: { streaming: false },
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
        });
        expect(registered.status).toBe(200);
        const endpoint = (await registered.json()) as {
            id: string;
            modelId: string;
            advertised: unknown;
        };
        expect(endpoint.advertised).toEqual({ streaming: false });
        await maturePendingCommunityEndpoint(endpoint.id);

        // 3. Callers can tell.
        const models = (await (
            await fetchGen("https://gen.pollinations.ai/v1/models")
        ).json()) as { data: { id: string; supports_streaming?: boolean }[] };
        expect(
            models.data.find((model) => model.id === endpoint.modelId),
        ).toMatchObject({ supports_streaming: false });

        // 4. Both request modes on the public text API.
        const route = api === "responses" ? "responses" : "chat/completions";
        const call = (stream: boolean) =>
            fetchGen(
                new Request(`https://gen.pollinations.ai/v1/${route}`, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: endpoint.modelId,
                        stream,
                        ...(api === "responses"
                            ? { input: "hello" }
                            : {
                                  messages: [
                                      { role: "user", content: "hello" },
                                  ],
                              }),
                    }),
                }),
            );
        const before = await getUserBalance(db, caller.userId);

        const json = await call(false);
        expect(json.status).toBe(200);
        expect(json.headers.get("x-model-used")).toBe(endpoint.modelId);
        expect(json.headers.get("x-usage-completion-text-tokens")).toBe("3");
        expect(await json.text()).toContain("plain answer");

        const streamed = await call(true);
        expect(streamed.status).toBe(200);
        expect(streamed.headers.get("content-type")).toContain(
            "text/event-stream",
        );
        expect(streamed.headers.get("x-model-used")).toBe(endpoint.modelId);
        const streamBody = await streamed.text();
        expect(streamBody).toContain("plain answer");
        expect(streamBody).not.toContain("usage_missing");
        if (api === "responses") {
            expect(streamBody).toContain("event: response.output_text.delta");
            expect(streamBody).toContain("event: response.completed");
        } else {
            expect(streamBody).toContain('"completion_tokens":3');
            expect(streamBody.trimEnd().endsWith("data: [DONE]")).toBe(true);
        }

        // The probe sent stream: false then true; Gen only ever sent false.
        expect(upstreamStreams).toEqual([false, true, false, false]);

        // 5. Both calls are billed from the reported usage, like any other
        // community model: 2 prompt + 3 completion tokens at 1e-5 each.
        const after = await getUserBalance(db, caller.userId);
        expect(before.packBalance - after.packBalance).toBeCloseTo(10e-5, 9);
        const billed = events.filter((event) => event.isBilledUsage === true);
        expect(billed).toHaveLength(2);
        for (const event of billed) {
            expect(event).toMatchObject({
                modelUsed: endpoint.modelId,
                tokenCountPromptText: 2,
                tokenCountCompletionText: 3,
            });
            expect(event.totalPrice).toBeCloseTo(5e-5, 9);
        }

        // Clients that stream by default over Chat Completions (Open WebUI)
        // also get a valid stream from a Responses model.
        if (api === "responses") {
            const adapted = await fetchGen(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: endpoint.modelId,
                        stream: true,
                        messages: [{ role: "user", content: "hello" }],
                    }),
                }),
            );
            expect(adapted.status).toBe(200);
            const adaptedBody = await adapted.text();
            expect(adaptedBody).toContain("plain answer");
            expect(adaptedBody).toContain('"completion_tokens":3');
            expect(adaptedBody).not.toContain("usage_missing");
            expect(upstreamStreams.at(-1)).toBe(false);
        }
        // And the other way: a streaming Responses client on a Chat model.
        if (api === "chat_completions") {
            const adapted = await fetchGen(
                new Request("https://gen.pollinations.ai/v1/responses", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: endpoint.modelId,
                        stream: true,
                        input: "hello",
                    }),
                }),
            );
            expect(adapted.status).toBe(200);
            const adaptedBody = await adapted.text();
            expect(adaptedBody).toContain("event: response.output_text.delta");
            expect(adaptedBody).toContain("event: response.completed");
            expect(adaptedBody).not.toContain("usage_missing");
            expect(upstreamStreams.at(-1)).toBe(false);
        }
    },
    20_000,
);

fixtureTest(
    "a private model is owner-only, an unlisted one is callable by ID but unlisted, and a zero-priced public model is free for funded callers, even with no key budget left",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `private-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const endpointId = `endpoint-${crypto.randomUUID()}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
            // Owner-only private models have no Pollinations charge, but every
            // request still needs a positive balance in some bucket.
            tierBalance: 1,
        });
        // A key belonging to the endpoint owner — its calls are owner calls.
        const { key: ownerApiKey } = await createTestApiKey({
            name: "owner-key",
            userId: ownerUserId,
        });
        await insertCommunityEndpoints({
            id: endpointId,
            ownerUserId,
            visibility: "private",
            name: modelName,
            description: "Private community endpoint",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "Bearer sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            // A private endpoint is free (billed to its owner); prices are 0.
            promptTextPrice: 0,
            completionTextPrice: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const tinybirdEvents: Record<string, unknown>[] = [];
        const privateModelFlags = () =>
            tinybirdEvents
                .filter((event) => event.resolvedModelRequested === modelId)
                .map((event) => event.privateModel);
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (isChatCompletionsRequest(request)) {
                return Response.json({
                    id: "chatcmpl_private",
                    object: "chat.completion",
                    model: "gpt-4.1-mini",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                });
            }
            if (isBillingFetch(request)) {
                if (new URL(request.url).pathname === "/v0/events") {
                    tinybirdEvents.push(
                        ...parseIngestedEvents(await request.text()),
                    );
                }
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const callModel = async (callerKey: string, prompt = "free public") =>
            fetchGen(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${callerKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: modelId,
                        messages: [{ role: "user", content: prompt }],
                    }),
                }),
            );
        const lookupModel = (key: string) =>
            fetchGen(
                new Request(
                    `https://gen.pollinations.ai/v1/models/${modelId}`,
                    {
                        headers: { Authorization: `Bearer ${key}` },
                    },
                ),
            );

        // A non-owner caller: the private model resolves to "invalid model",
        // indistinguishable from an unknown name so it isn't discoverable.
        expect((await callModel(apiKey, "hello")).status).toBe(400);
        expect((await lookupModel(apiKey)).status).toBe(404);

        // The owner reaches their own private model.
        const ownerResponse = await callModel(ownerApiKey, "hello");
        expect(ownerResponse.status).toBe(200);
        await expect(ownerResponse.json()).resolves.toMatchObject({
            choices: [{ message: { content: "ok" } }],
        });
        // Public health and stats pipes skip rows flagged as private.
        expect(privateModelFlags()).toEqual([true]);

        const catalogIncludesModel = async (authorization?: string) => {
            const modelsResponse = await fetchGen(
                new Request("https://gen.pollinations.ai/text/models", {
                    headers: authorization
                        ? { Authorization: `Bearer ${authorization}` }
                        : undefined,
                }),
            );
            expect(modelsResponse.status).toBe(200);
            const models = (await modelsResponse.json()) as { name: string }[];
            return models.some((model) => model.name === modelId);
        };

        // The owner's authenticated catalog includes the private model, while
        // anonymous and other authenticated callers cannot discover it.
        await expect(catalogIncludesModel(ownerApiKey)).resolves.toBe(true);
        await expect(catalogIncludesModel(apiKey)).resolves.toBe(false);
        await expect(catalogIncludesModel()).resolves.toBe(false);

        // Unlisted: any key that knows the ID may call it, look it up and be
        // scoped to it, at no charge, while only the owner's catalog lists it
        // and public stats still skip it.
        await db
            .update(communityEndpointTable)
            .set({ visibility: "unlisted" })
            .where(eq(communityEndpointTable.id, endpointId));
        await resetGenerationModelRegistryCache(env);
        await expect(catalogIncludesModel(ownerApiKey)).resolves.toBe(true);
        await expect(catalogIncludesModel(apiKey)).resolves.toBe(false);
        await expect(catalogIncludesModel()).resolves.toBe(false);
        expect((await lookupModel(apiKey)).status).toBe(200);
        const { key: scopedKey, userId: scopedId } = await createTestApiKey({
            user: { tierBalance: 1 },
            allowedModels: [modelId],
        });
        const unlistedResponse = await callModel(scopedKey, "unlisted");
        expect(unlistedResponse.status).toBe(200);
        await expect(unlistedResponse.json()).resolves.toMatchObject({
            choices: [{ message: { content: "ok" } }],
        });
        expect(privateModelFlags().at(-1)).toBe(true);
        expect(await getUserBalance(db, scopedId)).toMatchObject({
            tierBalance: 1,
        });

        // Publishing the same zero-priced endpoint makes it globally callable.
        // It is never charged, but preflight still requires a positive balance
        // in some bucket, so an empty wallet is rejected before the call.
        await db
            .update(communityEndpointTable)
            .set({ visibility: "public" })
            .where(eq(communityEndpointTable.id, endpointId));
        await resetGenerationModelRegistryCache(env);
        const { key: zeroBalanceCallerKey } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const zeroBalanceResponse = await callModel(zeroBalanceCallerKey);
        expect(zeroBalanceResponse.status).toBe(
            TEXT_BALANCE_NOTICE_ENABLED ? 200 : 402,
        );
        if (TEXT_BALANCE_NOTICE_ENABLED) {
            await expect(zeroBalanceResponse.json()).resolves.toMatchObject({
                choices: [
                    {
                        message: {
                            content: expect.stringContaining(
                                "?ref=agent_low_balance_topup",
                            ),
                        },
                    },
                ],
                usage: { total_tokens: 0 },
            });
            expect(zeroBalanceResponse.headers.get("cache-control")).toBe(
                "private, no-store",
            );
        }
        const { key: fundedCallerKey, userId: fundedId } =
            await createTestApiKey({
                user: { tierBalance: 0.001, packBalance: 0 },
            });
        const freePublicResponse = await callModel(fundedCallerKey);
        expect(freePublicResponse.status).toBe(200);
        await expect(freePublicResponse.json()).resolves.toMatchObject({
            choices: [{ message: { content: "ok" } }],
        });
        expect(privateModelFlags().at(-1)).toBe(false);
        expect(await getUserBalance(db, fundedId)).toMatchObject({
            tierBalance: 0.001,
            packBalance: 0,
        });
        // Its charge is known to be 0, so a key with no budget left may call
        // it; a new prompt keeps the text cache out of it.
        const { key: noBudgetKey } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0.001 },
            pollenBudget: 0,
        });
        const noBudgetResponse = await callModel(
            noBudgetKey,
            "free public, no key budget",
        );
        expect(noBudgetResponse.status).toBe(200);
        await expect(noBudgetResponse.json()).resolves.toMatchObject({
            choices: [{ message: { content: "ok" } }],
        });
    },
);

fixtureTest(
    "public model status and stats leave private community models out",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const privateId = communityModelId(ownerGithubUsername, "hidden");
        const publicId = communityModelId(ownerGithubUsername, "listed");
        const deletedId = communityModelId(ownerGithubUsername, "deleted");
        const endpoint = {
            ownerUserId,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        await insertCommunityEndpoints([
            {
                ...endpoint,
                id: `endpoint-${crypto.randomUUID()}`,
                name: "hidden",
                visibility: "private",
            },
            {
                ...endpoint,
                id: `endpoint-${crypto.randomUUID()}`,
                name: "listed",
                visibility: "public",
            },
        ]);
        await env.KV.delete("model-stats-v3");
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input) => {
                const { pathname } = new URL(String(input));
                if (pathname === "/v0/pipes/model_route_health.json") {
                    return Response.json({
                        data: [
                            { model: privateId, model_used: "" },
                            // A public model that fell back to a private one:
                            // an older row naming it, and the unnamed route
                            // Tinybird returns now.
                            { model: publicId, model_used: privateId },
                            { model: publicId, model_used: "private" },
                            { model: publicId, model_used: publicId },
                            { model: deletedId, model_used: "" },
                            { model: "openai", model_used: "" },
                        ],
                    });
                }
                if (pathname === "/v0/pipes/public_model_stats.json") {
                    return Response.json({
                        data: [privateId, publicId, deletedId, "openai"].map(
                            (model) => ({ model, avg_cost_usd: 0 }),
                        ),
                    });
                }
                throw new Error(`Unexpected fetch: ${pathname}`);
            }),
        );

        const status = await fetchGen(
            "https://gen.pollinations.ai/models/status",
        );
        expect(status.status).toBe(200);
        await expect(status.json()).resolves.toEqual({
            data: [
                { model: publicId, model_used: "private" },
                { model: publicId, model_used: publicId },
                { model: "openai", model_used: "" },
            ],
        });

        const stats = await fetchGen(
            "https://gen.pollinations.ai/models/stats",
        );
        expect(stats.status).toBe(200);
        await expect(stats.json()).resolves.toEqual({
            data: [
                { model: publicId, avg_cost_usd: 0 },
                { model: "openai", avg_cost_usd: 0 },
            ],
        });
    },
);

fixtureTest(
    "routes native Responses and Chat through a community model's exact Responses URL",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `responses-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const responsesUrl =
            "https://provider.example/custom/openai/v1/responses?region=eu";
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            api: "responses",
            baseUrl: responsesUrl,
            upstreamModel: "provider-model",
            bearerTokenCiphertext: await encryptSecret(
                "Bearer exact-responses-token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0,
            completionTextPrice: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const upstreamRequests: Record<string, unknown>[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url === responsesUrl) {
                    expect(init?.signal).toBeInstanceOf(AbortSignal);
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer exact-responses-token",
                    );
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    upstreamRequests.push(body);
                    return Response.json({
                        id: `resp_${upstreamRequests.length}`,
                        object: "response",
                        created_at: 1,
                        model: "provider-model",
                        status: "completed",
                        output: [
                            {
                                id: `msg_${upstreamRequests.length}`,
                                type: "message",
                                status: "completed",
                                role: "assistant",
                                content: [
                                    {
                                        type: "output_text",
                                        text: "community response",
                                        annotations: [],
                                    },
                                ],
                            },
                        ],
                        usage: {
                            input_tokens: 2,
                            output_tokens: 3,
                            total_tokens: 5,
                        },
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const native = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ model: modelId, input: "native" }),
            }),
        );
        expect(native.status).toBe(200);
        expect(native.headers.get("x-model-used")).toBe(modelId);
        await expect(native.json()).resolves.toMatchObject({
            object: "response",
            output: [{ type: "message" }],
            usage: { input_tokens: 2, output_tokens: 3 },
        });

        const chat = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    messages: [{ role: "user", content: "adapted" }],
                }),
            }),
        );
        expect(chat.status).toBe(200);
        expect(chat.headers.get("x-model-used")).toBe(modelId);
        await expect(chat.json()).resolves.toMatchObject({
            object: "chat.completion",
            choices: [
                {
                    message: {
                        role: "assistant",
                        content: "community response",
                    },
                },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 3 },
        });

        expect(upstreamRequests).toHaveLength(2);
        expect(upstreamRequests[0]).toMatchObject({
            model: "provider-model",
            input: "native",
            store: false,
        });
        expect(upstreamRequests[1]).toMatchObject({
            model: "provider-model",
            input: [
                {
                    role: "user",
                    content: [{ type: "input_text", text: "adapted" }],
                },
            ],
            store: false,
        });

        const models = (await (
            await fetchGen("https://gen.pollinations.ai/v1/models")
        ).json()) as { data: { id: string; supported_endpoints?: string[] }[] };
        expect(
            models.data.find((model) => model.id === modelId)
                ?.supported_endpoints,
        ).toContain("/v1/responses");
    },
);

fixtureTest(
    "rejects image input for text-only community models on Chat and Responses",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const listings = [
            { name: "text-only", type: "proxy" as const },
            {
                name: "vision",
                type: "proxy" as const,
                inputModalities: ["text", "image"] as ModelInputModality[],
            },
            { name: "agent", type: "endpoint_agent" as const },
        ].map((listing) => ({
            ...listing,
            modelId: communityModelId(ownerGithubUsername, listing.name),
            url: `https://${listing.name}.example.com/v1/responses`,
        }));
        const bearerTokenCiphertext = await encryptSecret(
            "Bearer image-token",
            env.BETTER_AUTH_SECRET,
        );
        await insertCommunityEndpoints(
            listings.map(({ modelId: _modelId, url, ...listing }) => ({
                ...listing,
                bearerTokenCiphertext,
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                visibility: "public",
                api: "responses",
                baseUrl: url,
                upstreamModel: "provider-model",
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            })),
        );

        const upstreamUrls: string[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (listings.some((listing) => listing.url === request.url)) {
                    upstreamUrls.push(request.url);
                    return Response.json({
                        id: "resp_image",
                        object: "response",
                        created_at: 1,
                        model: "provider-model",
                        status: "completed",
                        output: [
                            {
                                id: "msg_image",
                                type: "message",
                                status: "completed",
                                role: "assistant",
                                content: [
                                    {
                                        type: "output_text",
                                        text: "green",
                                        annotations: [],
                                    },
                                ],
                            },
                        ],
                        usage: {
                            input_tokens: 2,
                            output_tokens: 1,
                            total_tokens: 3,
                        },
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const image = `data:image/png;base64,${TEST_PNG_BASE64}`;
        const post = (path: string, body: Record<string, unknown>) =>
            fetchGen(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(body),
                }),
            );
        for (const listing of listings) {
            const responses = [
                await post("/v1/chat/completions", {
                    model: listing.modelId,
                    messages: [
                        {
                            role: "user",
                            content: [
                                { type: "text", text: "What color?" },
                                {
                                    type: "image_url",
                                    image_url: { url: image },
                                },
                            ],
                        },
                    ],
                }),
                await post("/v1/responses", {
                    model: listing.modelId,
                    input: [
                        {
                            role: "user",
                            content: [
                                { type: "input_text", text: "What color?" },
                                { type: "input_image", image_url: image },
                            ],
                        },
                    ],
                }),
            ];
            for (const response of responses) {
                const body = await response.text();
                if (listing.name === "text-only") {
                    expect(response.status, body).toBe(400);
                    expect(body).toContain(
                        "This model does not support image input",
                    );
                } else {
                    expect(response.status, body).toBe(200);
                }
            }
        }
        expect(upstreamUrls.sort()).toEqual(
            [
                listings[1].url,
                listings[1].url,
                listings[2].url,
                listings[2].url,
            ].sort(),
        );
    },
);

fixtureTest(
    "stores large inline chat media once per user and sends their URLs upstream",
    async ({ paidApiKey: apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `vision-${crypto.randomUUID().slice(0, 8)}`;
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: await createTestUser({
                githubId: nextAllowedGithubId(),
                githubUsername: ownerGithubUsername,
            }),
            visibility: "public",
            name: modelName,
            inputModalities: ["text", "image", "video"],
            baseUrl: "https://vision.example.com/v1",
            upstreamModel: "vision-upstream",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1,
            completionTextPrice: 0.1,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        type Part = {
            type: string;
            image_url?: { url: string };
            video_url?: { url: string };
            file?: { file_url?: string };
        };
        const upstreamMediaUrls: string[][] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (isChatCompletionsRequest(request)) {
                    const { messages } = (await request.json()) as {
                        messages: { content: string | Part[] }[];
                    };
                    upstreamMediaUrls.push(
                        messages.flatMap(({ content }) =>
                            typeof content === "string"
                                ? []
                                : content.flatMap(
                                      (part) =>
                                          part.image_url?.url ??
                                          part.video_url?.url ??
                                          part.file?.file_url ??
                                          [],
                                  ),
                        ),
                    );
                    return Response.json({
                        id: "chatcmpl_images",
                        object: "chat.completion",
                        model: "vision-upstream",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 1,
                            total_tokens: 3,
                        },
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const media = env.MEDIA;
        const uploads: string[] = [];
        const bindings = withInlineGenerationCoordinator({
            ...env,
            MEDIA: {
                has: (id: string) => media.has(id),
                get: (id: string) => media.get(id),
                storeInput: (...args: Parameters<typeof media.storeInput>) => {
                    uploads.push(args[0]);
                    return media.storeInput(...args);
                },
            } as unknown as typeof media,
        });
        const send = async (body: string, contentLength = body.length) => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                        "Content-Length": String(contentLength),
                    },
                    body,
                }),
                bindings,
                ctx,
            );
            const text = await response.text();
            await waitOnExecutionContext(ctx);
            return { status: response.status, text };
        };

        const first = new Uint8Array(9 * 1024 * 1024).fill(1);
        const second = new Uint8Array(9 * 1024 * 1024).fill(2);
        const image = (bytes: Uint8Array) => ({
            type: "image_url",
            image_url: {
                url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
            },
        });
        const video = {
            type: "video_url",
            video_url: { url: "data:video/mp4;base64,AQID" },
        };
        const file = {
            type: "file",
            file: { file_url: "data:application/pdf;base64,JVBERg==" },
        };
        const turn = {
            role: "user",
            content: [
                { type: "text", text: "Compare these" },
                image(first),
                image(second),
                image(first),
                video,
                file,
            ],
        };
        const model = communityModelId(ownerGithubUsername, modelName);
        // Each body is above the 32 MiB text limit; the next turn re-sends
        // the same images, as chat clients do.
        const conversations = [
            [turn],
            [
                turn,
                { role: "assistant", content: "ok" },
                { role: "user", content: "And the second one?" },
            ],
        ];
        for (const messages of conversations) {
            const body = JSON.stringify({ model, messages });
            expect(body.length).toBeGreaterThan(32 * 1024 * 1024);
            const response = await send(body);
            expect(response.status, response.text).toBe(200);
        }

        const repeated = await send(
            JSON.stringify({ model, messages: conversations[1] }),
        );
        expect(repeated.status, repeated.text).toBe(200);

        // Gen hands every inline file to Media under one id per content, and
        // Media keeps the copy it stored within the hour.
        const stored = [...new Set(uploads)];
        expect(stored).toHaveLength(4);
        const [firstUrl, secondUrl, videoUrl, fileUrl] = stored.map(
            (id) => `https://media.pollinations.ai/${id}`,
        );
        expect(upstreamMediaUrls).toEqual([
            [firstUrl, secondUrl, firstUrl, videoUrl, fileUrl],
            [firstUrl, secondUrl, firstUrl, videoUrl, fileUrl],
        ]);
        const firstFile = await media.get(stored[0]);
        expect(firstFile?.headers.get("content-type")).toBe("image/png");
        const storedBytes = Buffer.from(
            await (firstFile as Response).arrayBuffer(),
        );
        expect(storedBytes.equals(first)).toBe(true);
        for (const [index, contentType] of [
            "video/mp4",
            "application/pdf",
        ].entries()) {
            const response = await media.get(stored[index + 2]);
            expect(response?.headers.get("content-type")).toBe(contentType);
            await response?.arrayBuffer();
        }

        const oversized = await send("{}", 100 * 1024 * 1024 + 1);
        expect(oversized.status).toBe(413);
        expect(oversized.text).toContain(
            "Request body exceeds the 100 MiB limit",
        );
    },
);

fixtureTest.each(
    ["responses", "chat/completions"].flatMap((route) =>
        [false, true].flatMap((stream) =>
            ["valid", "missing", "malformed"].map((usageKind) => ({
                route,
                stream,
                usageKind,
            })),
        ),
    ),
)(
    "accounts for community $route stream=$stream with $usageKind usage",
    async ({ route, stream, usageKind }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const name = `metered-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, name);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const url = "https://metered.example/custom/responses?region=eu";
        await insertCommunityEndpoints({
            id: crypto.randomUUID(),
            ownerUserId,
            name,
            visibility: "public",
            api: "responses",
            baseUrl: url,
            upstreamModel: "metered-upstream",
            bearerTokenCiphertext: await encryptSecret(
                "metered-token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 1e-6,
            promptCachedPrice: 0.2e-6,
            promptCacheWritePrice: 1.25e-6,
            completionTextPrice: 2e-6,
            completionReasoningPrice: 2e-6,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const caller = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 10 },
        });
        const before = await getUserBalance(db, caller.userId);
        const events: Record<string, unknown>[] = [];
        let upstreamCalls = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url === url) {
                    upstreamCalls++;
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer metered-token",
                    );
                    expect(request.headers.has("x-portkey-provider")).toBe(
                        false,
                    );
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    expect(body).toMatchObject({
                        model: "metered-upstream",
                        store: false,
                        stream,
                    });
                    const usage = {
                        input_tokens: 10,
                        output_tokens: 5,
                        total_tokens: 15,
                        input_tokens_details: {
                            cached_tokens: 4,
                            cache_write_tokens:
                                usageKind === "malformed" ? "2" : 2,
                        },
                        output_tokens_details: { reasoning_tokens: 3 },
                    };
                    const result = {
                        id: "resp_metered",
                        object: "response",
                        created_at: 1,
                        model: "metered-upstream",
                        status: "completed",
                        output: [
                            {
                                id: "msg_metered",
                                type: "message",
                                role: "assistant",
                                status: "completed",
                                content: [
                                    {
                                        type: "output_text",
                                        text: "paid answer",
                                        annotations: [],
                                    },
                                ],
                            },
                        ],
                        ...(usageKind === "missing" ? {} : { usage }),
                    };
                    return stream
                        ? new Response(
                              'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_metered","content_index":0,"delta":"paid answer","sequence_number":1}\n\n' +
                                  `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: result, sequence_number: 2 })}\n\n`,
                              {
                                  headers: {
                                      "Content-Type": "text/event-stream",
                                  },
                              },
                          )
                        : Response.json(result);
                }
                if (isBillingFetch(request)) {
                    if (new URL(request.url).pathname === "/v0/events")
                        events.push(
                            ...parseIngestedEvents(await request.text()),
                        );
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );
        const response = await fetchGen(
            new Request(`https://gen.pollinations.ai/v1/${route}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    stream,
                    ...(route === "responses"
                        ? { input: "metered request" }
                        : {
                              messages: [
                                  { role: "user", content: "metered request" },
                              ],
                          }),
                }),
            }),
        );
        const body = await response.text();
        expect(upstreamCalls).toBe(1);
        const after = await getUserBalance(db, caller.userId);
        const billed = events.filter((event) => event.isBilledUsage === true);
        if (usageKind === "valid") {
            expect(response.status).toBe(200);
            expect(body).toContain("paid answer");
            // Input: 4 fresh + 4 cached + 2 writes. Output: 2 text + 3 reasoning.
            const expectedPrice = 17.3e-6;
            expect(before.packBalance - after.packBalance).toBeCloseTo(
                expectedPrice,
                9,
            );
            expect(billed).toHaveLength(1);
            expect(billed[0]).toMatchObject({
                modelUsed: modelId,
                tokenCountPromptText: 4,
                tokenCountPromptCached: 4,
                tokenCountPromptCacheWrite: 2,
                tokenCountCompletionText: 2,
                tokenCountCompletionReasoning: 3,
            });
            expect(billed[0].totalPrice).toBeCloseTo(expectedPrice, 9);
        } else {
            expect(response.status).toBe(stream ? 200 : 502);
            expect(body).toContain("usage");
            expect(body).toContain("error");
            expect(body).not.toContain("[DONE]");
            expect(after.packBalance).toBe(before.packBalance);
            expect(billed).toHaveLength(0);
        }
    },
);

fixtureTest.each([
    ...[false, true].map((stream) => ({
        route: "chat/completions",
        stream,
        outcome: "limited",
        visibility: "public" as const,
    })),
    // An unlisted agent bills its non-owner caller exactly like a public one.
    {
        route: "responses",
        stream: false,
        outcome: "valid",
        visibility: "unlisted" as const,
    },
    ...["responses", "chat/completions"].flatMap((route) =>
        [false, true].flatMap((stream) =>
            ["valid", "missing", "malformed", "failed"].map((outcome) => ({
                route,
                stream,
                outcome,
                visibility: "public" as const,
            })),
        ),
    ),
])(
    "handles tool calls and billing on $visibility managed $route stream=$stream with a $outcome model response",
    async ({ route, stream, outcome, visibility }) => {
        const ownerGithubUsername = `agent-owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `managed-${crypto.randomUUID().slice(0, 8)}`;
        const agentId = crypto.randomUUID();
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: agentId,
            ownerUserId,
            type: "prompt_agent",
            visibility,
            name: modelName,
            baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
            upstreamModel: agentId,
            agentConfig: {
                systemPrompt: "Search once, then reply tersely.",
                baseModel: "openai-fast",
                mcpServers: ["exa"],
            },
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        await resetGenerationModelRegistryCache(env);

        const caller = await createTestApiKey({
            name: "managed-responses-mcp-billing",
            user: { tierBalance: 0, packBalance: 100 },
        });
        const balanceBefore = await getUserBalance(db, caller.userId);
        if (outcome === "limited") {
            for (let i = 0; i < UNPAID_REQUESTS_AT_ONCE; i++) {
                expect(
                    await reserveWalletHold(db, {
                        id: crypto.randomUUID(),
                        userId: caller.userId,
                        bucket: "pack",
                        amount: 0.01,
                    }),
                ).toBe(true);
            }
        }
        const expectedInnerPrice = calculateUsageBilling({
            model: "openai/gpt-5-nano",
            usage: { promptTextTokens: 10, completionTextTokens: 5 },
            servedBy: getRegistryModelDefinition("openai/gpt-5-nano"),
        }).price.totalPrice;
        const expectedMcpPrice = 0.007;
        const tinybirdEvents: Record<string, unknown>[] = [];
        const testClientIp = "203.0.113.42";
        const runtimeClientIps: string[] = [];
        let runtimeToken = "";
        let modelCalls = 0;
        let mcpCalls = 0;

        // The shared Exa fixture supplies paid tools/call receipts. Give its
        // handshake the tool schema needed by the real managed-agent loop.
        const mcpBinding = {
            async fetch(request: Request): Promise<Response> {
                if (request.method === "GET")
                    return new Response(null, { status: 405 });
                if (request.method === "DELETE")
                    return new Response(null, { status: 200 });
                const rpc = (await request.clone().json()) as {
                    id?: number;
                    method: string;
                };
                if (rpc.method === "initialize")
                    return Response.json({
                        jsonrpc: "2.0",
                        id: rpc.id,
                        result: {
                            protocolVersion: "2025-06-18",
                            capabilities: { tools: {} },
                            serverInfo: { name: "exa", version: "1.0.0" },
                        },
                    });
                if (rpc.method === "notifications/initialized")
                    return new Response(null, { status: 202 });
                if (rpc.method === "tools/list")
                    return Response.json({
                        jsonrpc: "2.0",
                        id: rpc.id,
                        result: {
                            tools: [
                                {
                                    name: "web_search_exa",
                                    inputSchema: {
                                        type: "object",
                                        properties: {
                                            query: { type: "string" },
                                        },
                                        required: ["query"],
                                    },
                                },
                            ],
                        },
                    });
                expect(rpc.method).toBe("tools/call");
                mcpCalls++;
                return env.EXA_MCP.fetch(request);
            },
        } as unknown as typeof env.EXA_MCP;
        const dispatch = async (request: Request): Promise<Response> => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                request,
                withInlineGenerationCoordinator({
                    ...env,
                    EXA_MCP: mcpBinding,
                }),
                ctx,
            );
            const body = response.body ? await response.arrayBuffer() : null;
            await waitOnExecutionContext(ctx);
            return new Response(body, response);
        };
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (isBillingFetch(request)) {
                    if (new URL(request.url).pathname === "/v0/events") {
                        tinybirdEvents.push(
                            ...parseIngestedEvents(await request.text()),
                        );
                    }
                    return Response.json({ data: [] });
                }
                if (
                    new URL(request.url).origin ===
                    "https://gen.pollinations.ai"
                ) {
                    runtimeClientIps.push(
                        request.headers.get("x-real-ip") ?? "",
                    );
                    runtimeToken =
                        request.headers
                            .get("authorization")
                            ?.replace(/^Bearer\s+/i, "") ?? "";
                    return dispatch(request);
                }
                if (isChatCompletionsRequest(request)) {
                    modelCalls++;
                    const upstream = (await request.json()) as {
                        messages: { role: string; content: string }[];
                        reasoning_effort?: string;
                    };
                    expect(upstream.reasoning_effort).toBe("low");
                    if (modelCalls >= 2) {
                        expect(
                            upstream.messages.some(
                                (message) =>
                                    message.role === "tool" &&
                                    message.content.includes("exa proxied"),
                            ),
                        ).toBe(outcome !== "failed");
                    }
                    const message =
                        modelCalls === 1
                            ? {
                                  role: "assistant",
                                  content: "checking ",
                                  tool_calls: [
                                      {
                                          id: "managed-search",
                                          type: "function",
                                          function: {
                                              name: "mcp__exa__web_search_exa",
                                              arguments: '{"query":"hello"}',
                                          },
                                      },
                                  ],
                              }
                            : { role: "assistant", content: "managed answer" };
                    const finishReason =
                        outcome === "failed"
                            ? "error"
                            : modelCalls === 1
                              ? "tool_calls"
                              : "stop";
                    const usage =
                        modelCalls >= 2 && outcome === "missing"
                            ? undefined
                            : {
                                  prompt_tokens: 10,
                                  completion_tokens: 5,
                                  total_tokens: 15,
                                  ...(modelCalls >= 2 && outcome === "malformed"
                                      ? {
                                            prompt_tokens_details: {
                                                cache_write_tokens: -1,
                                            },
                                        }
                                      : {}),
                              };
                    if (!stream)
                        return Response.json({
                            id: `chatcmpl-managed-${modelCalls}`,
                            object: "chat.completion",
                            created: 1,
                            model: "openai-fast",
                            choices: [
                                {
                                    index: 0,
                                    message,
                                    finish_reason: finishReason,
                                },
                            ],
                            ...(usage ? { usage } : {}),
                        });
                    return new Response(
                        `${[
                            {
                                id: `chatcmpl-managed-${modelCalls}`,
                                object: "chat.completion.chunk",
                                created: 1,
                                model: "openai-fast",
                                choices: [
                                    {
                                        index: 0,
                                        delta: {
                                            ...message,
                                            ...(message.tool_calls
                                                ? {
                                                      tool_calls:
                                                          message.tool_calls.map(
                                                              (
                                                                  call,
                                                                  index,
                                                              ) => ({
                                                                  ...call,
                                                                  index,
                                                              }),
                                                          ),
                                                  }
                                                : {}),
                                        },
                                        finish_reason: null,
                                    },
                                ],
                            },
                            {
                                model: "openai-fast",
                                choices: [
                                    {
                                        index: 0,
                                        delta: {},
                                        finish_reason: finishReason,
                                    },
                                ],
                                ...(usage ? { usage } : {}),
                            },
                        ]
                            .map(
                                (event) => `data: ${JSON.stringify(event)}\n\n`,
                            )
                            .join("")}data: [DONE]\n\n`,
                        {
                            headers: { "Content-Type": "text/event-stream" },
                        },
                    );
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await dispatch(
            new Request(`https://gen.pollinations.ai/v1/${route}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                    "cf-connecting-ip": testClientIp,
                },
                body: JSON.stringify({
                    model: modelId,
                    stream,
                    ...(route === "responses"
                        ? { input: "hello", reasoning: { effort: "low" } }
                        : {
                              messages: [{ role: "user", content: "hello" }],
                              reasoning_effort: "low",
                          }),
                }),
            }),
        );
        const body = await response.text();
        if (outcome === "limited") {
            expect(response.status, body).toBe(429);
            expect(response.headers.get("retry-after")).toBe("2");
            expect(modelCalls).toBe(0);
            expect(await getUserBalance(db, caller.userId)).toEqual(
                balanceBefore,
            );
            expect(
                tinybirdEvents.filter((event) => event.responseStatus),
            ).toMatchObject([
                { responseStatus: 429, isBilledUsage: false },
                {
                    responseStatus: 429,
                    upstreamStatus: 429,
                    isBilledUsage: false,
                },
            ]);
            return;
        }
        if (outcome === "failed") {
            expect(response.status, body).toBe(stream ? 200 : 502);
            expect(body).toContain(
                stream
                    ? "Agent model failed to complete the response"
                    : "Chat Completions provider failed to complete the response",
            );
            if (stream && route === "responses") {
                expect(body).toContain('"type":"response.failed"');
                expect(body).not.toContain('"type":"response.completed"');
            }
            // JSON failures can try the declared provider backup within this step.
            expect(modelCalls).toBe(stream ? 1 : 2);
            expect(mcpCalls).toBe(0);
            const balanceAfter = await getUserBalance(db, caller.userId);
            expect(balanceAfter.packBalance).toBe(balanceBefore.packBalance);
            expect(
                tinybirdEvents.filter((event) => event.isBilledUsage === true),
            ).toEqual([]);
            return;
        }

        // Invalid non-stream usage retries the declared OpenAI backup.
        expect(modelCalls).toBe(!stream && outcome !== "valid" ? 3 : 2);
        expect(mcpCalls).toBe(1);
        expect(runtimeClientIps.every((ip) => ip === testClientIp)).toBe(true);
        expect(runtimeToken).toMatch(/^ag_/);
        const runToken = await verifyAgentRunToken(
            runtimeToken,
            env.BETTER_AUTH_SECRET,
        );
        expect(runToken).toMatchObject({
            parentApiKeyId: caller.id,
            managedAgentId: agentId,
        });
        if (outcome === "valid") {
            expect(response.status, body).toBe(200);
            expect(body).toContain("managed answer");
            if (route === "responses") {
                expect(body).toContain('"type":"function_call"');
                expect(body).toContain('"type":"function_call_output"');
                expect(body).not.toContain('"type":"mcp_call"');
            } else {
                expect(body).toContain("Tool Executed");
                expect(body).not.toContain('"tool_calls":[');
            }
        } else {
            expect(response.status).toBe(stream ? 200 : 502);
            expect(body).toContain('"error"');
            expect(body).not.toContain('"type":"response.completed"');
        }

        const expectedBilledModelCalls = outcome === "valid" ? 2 : 1;
        const balanceAfter = await getUserBalance(db, caller.userId);
        expect(
            balanceBefore.packBalance - balanceAfter.packBalance,
        ).toBeCloseTo(
            expectedBilledModelCalls * expectedInnerPrice + expectedMcpPrice,
            8,
        );
        const billed = tinybirdEvents.filter(
            (event) =>
                event.isBilledUsage === true &&
                event.modelRequested !== modelId,
        );
        const modelEvents = billed.filter(
            (event) => event.modelRequested === "openai-fast",
        );
        expect(modelEvents).toHaveLength(expectedBilledModelCalls);
        for (const event of modelEvents) {
            expect(event).toMatchObject({
                tokenCountPromptText: 10,
                tokenCountCompletionText: 5,
                totalPrice: expectedInnerPrice,
            });
        }
        const mcpEvents = billed.filter(
            (event) => event.eventType === "mcp.call",
        );
        expect(mcpEvents).toHaveLength(1);
        expect(mcpEvents[0]).toMatchObject({
            requestPath: "/mcp/exa",
            modelRequested: "exa",
            totalCost: expectedMcpPrice,
            totalPrice: expectedMcpPrice,
            adjustmentCosts: { "exa.search.v1": expectedMcpPrice },
            adjustmentUnits: { "exa.search.v1": 1 },
        });
        const outerEvents = tinybirdEvents.filter(
            (event) => event.modelRequested === modelId,
        );
        expect(outerEvents).toHaveLength(1);
        expect(outerEvents[0]).toMatchObject({
            totalCost: 0,
            totalPrice: 0,
            devPrice: 0,
        });
        expect(billed).toHaveLength(expectedBilledModelCalls + 1);
        expect(new Set(billed.map((event) => event.requestId)).size).toBe(
            billed.length,
        );
        for (const event of billed) {
            expect(event.parentRequestId).toBe(outerEvents[0].requestId);
        }
        expect(runToken?.parentRequestId).toBe(outerEvents[0].requestId);
    },
);

fixtureTest(
    "falls back between community Responses endpoints with per-attempt credentials",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const primaryName = `primary-${crypto.randomUUID().slice(0, 8)}`;
        const fallbackName = `fallback-${crypto.randomUUID().slice(0, 8)}`;
        const primaryModelId = communityModelId(
            ownerGithubUsername,
            primaryName,
        );
        const fallbackModelId = communityModelId(
            ownerGithubUsername,
            fallbackName,
        );
        const primaryUrl = "https://primary.example/v1/responses";
        const fallbackUrl = "https://fallback.example/v1/responses";
        await insertCommunityEndpoints([
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                visibility: "public",
                name: fallbackName,
                api: "responses",
                baseUrl: fallbackUrl,
                upstreamModel: "fallback-upstream",
                bearerTokenCiphertext: await encryptSecret(
                    "fallback-token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                visibility: "public",
                name: primaryName,
                api: "responses",
                baseUrl: primaryUrl,
                upstreamModel: "primary-upstream",
                bearerTokenCiphertext: await encryptSecret(
                    "primary-token",
                    env.BETTER_AUTH_SECRET,
                ),
                // Existing saved fallback IDs keep working through registry aliases.
                fallbacks: [
                    legacyCommunityModelId(ownerGithubUsername, fallbackName),
                ],
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ]);

        const attempts: Array<{
            url: string;
            authorization: string | null;
            model: unknown;
        }> = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (request.url === primaryUrl || request.url === fallbackUrl) {
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    attempts.push({
                        url: request.url,
                        authorization: request.headers.get("authorization"),
                        model: body.model,
                    });
                    if (request.url === primaryUrl) {
                        return Response.json(
                            { error: { message: "temporarily unavailable" } },
                            { status: 503 },
                        );
                    }
                    return Response.json({
                        id: "resp_fallback",
                        object: "response",
                        model: "fallback-upstream",
                        status: "completed",
                        output: [
                            {
                                type: "message",
                                role: "assistant",
                                content: [
                                    {
                                        type: "output_text",
                                        text: "fallback response",
                                    },
                                ],
                            },
                        ],
                        usage: {
                            input_tokens: 2,
                            output_tokens: 3,
                            total_tokens: 5,
                        },
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: primaryModelId,
                    input: "use fallback",
                }),
            }),
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(fallbackModelId);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[1]",
        );
        expect(attempts).toEqual([
            {
                url: primaryUrl,
                authorization: "Bearer primary-token",
                model: "primary-upstream",
            },
            {
                url: fallbackUrl,
                authorization: "Bearer fallback-token",
                model: "fallback-upstream",
            },
        ]);
    },
);

fixtureTest(
    "streams chat completions through a registered community endpoint",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `stream-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "Streaming community endpoint",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);

                if (isChatCompletionsRequest(request)) {
                    await expectCommunityChatRequest(input, init, {
                        customHost: "https://api.example.com/v1",
                        bearerToken: "sk_saved_token",
                        upstreamModel: "gpt-4.1-mini",
                        body: {
                            messages: [{ role: "user", content: "hello" }],
                            max_tokens: 5,
                            stream: true,
                            stream_options: { include_usage: true },
                        },
                    });

                    return new Response(
                        [
                            'data: {"id":"upstream","object":"chat.completion.chunk","created":1,"model":"gpt-4.1-mini","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
                            "",
                            'data: {"id":"upstream","object":"chat.completion.chunk","created":1,"model":"gpt-4.1-mini","choices":[],"usage":{"prompt_tokens":999,"completion_tokens":999,"total_tokens":1998}}',
                            "",
                            "data: [DONE]",
                            "",
                        ].join("\n"),
                        {
                            headers: {
                                "Content-Type": "text/event-stream",
                            },
                        },
                    );
                }

                if (isBillingFetch(request)) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                    stream: true,
                }),
            }),
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain(
            "text/event-stream",
        );
        const body = await response.text();
        expect(body).toContain('"model":"gpt-4.1-mini"');
        expect(body).not.toContain(`"model":"${modelId}"`);
        expect(body).toContain('"prompt_tokens":999');
        expect(body).toContain('"completion_tokens":999');
    },
);

fixtureTest(
    "routes simple text requests through a registered community endpoint",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `simple-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "Simple text community endpoint",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);

                if (isChatCompletionsRequest(request)) {
                    await expectCommunityChatRequest(input, init, {
                        customHost: "https://api.example.com/v1",
                        bearerToken: "sk_saved_token",
                        upstreamModel: "gpt-4.1-mini",
                        body: {
                            messages: [{ role: "user", content: "hello" }],
                            max_tokens: 5,
                            stream: false,
                        },
                    });

                    return Response.json({
                        id: "chatcmpl_simple",
                        object: "chat.completion",
                        model: "gpt-4.1-mini",
                        choices: [
                            {
                                index: 0,
                                message: {
                                    role: "assistant",
                                    content: "simple ok",
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 3,
                            total_tokens: 5,
                        },
                    });
                }

                if (isBillingFetch(request)) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await fetchGen(
            new Request(
                `https://gen.pollinations.ai/text/hello?model=${encodeURIComponent(
                    modelId,
                )}&max_tokens=5&stream=false`,
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                    },
                },
            ),
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe(
            IMMUTABLE_CACHE_CONTROL,
        );
        expect(response.headers.get("x-cache")).toBe("MISS");
        expect(response.headers.get("x-cache-type")).toBeNull();
        expect(response.headers.get("x-cache-key")).toBeTruthy();
        await expect(response.text()).resolves.toBe("simple ok");
    },
);

fixtureTest(
    "lists registered community endpoints in public model catalogs",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `catalog-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            title: "Public community model",
            description: "Public community model",
            perUserRpm: 0.5,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.2 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const [textResponse, allResponse, openaiResponse] = await Promise.all([
            fetchGen("https://gen.pollinations.ai/text/models"),
            fetchGen("https://gen.pollinations.ai/models"),
            fetchGen("https://gen.pollinations.ai/v1/models"),
        ]);

        expect(textResponse.status).toBe(200);
        expect(allResponse.status).toBe(200);
        expect(openaiResponse.status).toBe(200);

        const textModels = (await textResponse.json()) as {
            name: string;
            aliases?: string[];
            category?: string;
            community?: boolean;
            per_user_rpm?: number | null;
            alpha?: boolean;
            description?: string;
            pricing?: Record<string, string>;
            baseUrl?: string;
            bearerTokenCiphertext?: string;
        }[];
        const allModels = (await allResponse.json()) as typeof textModels;
        const openaiModels = (await openaiResponse.json()) as {
            data: {
                id: string;
                supported_endpoints?: string[];
                per_user_rpm?: number | null;
            }[];
        };

        for (const models of [textModels, allModels]) {
            const listed = models.find((model) => model.name === modelId);
            expect(listed).toMatchObject({
                name: modelId,
                aliases: [
                    legacyCommunityModelId(ownerGithubUsername, modelName),
                ],
                category: "text",
                community: true,
                per_user_rpm: 0.5,
                alpha: true,
                title: "Public community model",
                description: "Public community model",
                pricing: {
                    currency: "pollen",
                    promptTextTokens: "0.0000001",
                    completionTextTokens: "0.0000002",
                },
            });
            expect(listed).not.toHaveProperty("baseUrl");
            expect(listed).not.toHaveProperty("bearerTokenCiphertext");
            expect(listed).not.toHaveProperty("agent");
        }

        expect(openaiModels.data).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: modelId,
                    per_user_rpm: 0.5,
                    supported_endpoints: expect.arrayContaining([
                        "/v1/chat/completions",
                    ]),
                }),
            ]),
        );
    },
);

fixtureTest(
    "orders every model catalog for practical discovery",
    async ({ restrictedApiKey }) => {
        const ownerGithubUsername = `order-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const newestDate = new Date("2100-01-02T00:00:00Z");
        const tiedDate = new Date("2100-01-01T00:00:00Z");
        for (const [name, createdAt] of [
            ["newest", newestDate],
            ["a-tie", tiedDate],
            ["b-tie", tiedDate],
        ] as const) {
            await insertCommunityEndpoints({
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                visibility: "public",
                name,
                description: `Ordering test ${name}`,
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "gpt-4.1-mini",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt,
                updatedAt: createdAt,
            });
        }

        const [allResponse, openaiResponse, textResponse, restrictedResponse] =
            await Promise.all([
                fetchGen("https://gen.pollinations.ai/models"),
                fetchGen("https://gen.pollinations.ai/v1/models"),
                fetchGen("https://gen.pollinations.ai/text/models"),
                fetchGen("https://gen.pollinations.ai/models", {
                    headers: {
                        Authorization: `Bearer ${restrictedApiKey}`,
                    },
                }),
            ]);

        expect(allResponse.status).toBe(200);
        expect(openaiResponse.status).toBe(200);
        expect(textResponse.status).toBe(200);
        expect(restrictedResponse.status).toBe(200);

        type ListedModel = {
            name: string;
            category: string;
            community?: boolean;
            alpha?: boolean;
            added_date?: number;
        };
        const allModels = (await allResponse.json()) as ListedModel[];
        const openaiModels = (await openaiResponse.json()) as {
            data: { id: string }[];
        };
        const textModels = (await textResponse.json()) as ListedModel[];
        const restrictedModels =
            (await restrictedResponse.json()) as ListedModel[];
        const officialModels = allModels.filter((model) => !model.community);
        const communityModels = allModels.filter((model) => model.community);
        const allNames = allModels.map((model) => model.name);

        expect(allNames).toEqual(openaiModels.data.map((model) => model.id));
        // Decision and safety models are tracked as text, so the text list
        // keeps them.
        expect(textModels.map((model) => model.name)).toEqual(
            allModels
                .filter((model) =>
                    ["text", "decision", "safety"].includes(model.category),
                )
                .map((model) => model.name),
        );
        expect(allNames).toEqual([
            ...officialModels.map((model) => model.name),
            ...communityModels.map((model) => model.name),
        ]);

        const categoryOrder = [
            "text",
            "decision",
            "image",
            "video",
            "3d",
            "audio",
            "realtime",
            "embedding",
            "safety",
        ];
        expect([
            ...new Set(officialModels.map((model) => model.category)),
        ]).toEqual(
            categoryOrder.filter((category) =>
                officialModels.some((model) => model.category === category),
            ),
        );

        const defaults: Record<string, string> = {
            text: DEFAULT_TEXT_MODEL,
            decision: DEFAULT_DECISION_MODEL,
            image: DEFAULT_IMAGE_MODEL,
            "3d": DEFAULT_3D_MODEL,
            audio: DEFAULT_AUDIO_MODEL,
            realtime: DEFAULT_REALTIME_MODEL,
            embedding: DEFAULT_EMBEDDING_MODEL,
            safety: "qwen/qwen3guard-gen-8b",
        };
        for (const category of categoryOrder) {
            const models = officialModels.filter(
                (model) => model.category === category,
            );
            const defaultModel = defaults[category];
            if (defaultModel !== undefined) {
                expect(models[0]?.name).toBe(defaultModel);
            }
            const remainingModels =
                defaultModel === undefined ? models : models.slice(1);
            expect(remainingModels).toEqual(
                [...remainingModels].sort(
                    (left, right) =>
                        Number(left.alpha === true) -
                            Number(right.alpha === true) ||
                        (right.added_date ?? 0) - (left.added_date ?? 0) ||
                        (left.name < right.name
                            ? -1
                            : left.name > right.name
                              ? 1
                              : 0),
                ),
            );
        }

        expect(communityModels.slice(0, 3)).toMatchObject([
            {
                name: communityModelId(ownerGithubUsername, "newest"),
                added_date: newestDate.getTime(),
            },
            {
                name: communityModelId(ownerGithubUsername, "a-tie"),
                added_date: tiedDate.getTime(),
            },
            {
                name: communityModelId(ownerGithubUsername, "b-tie"),
                added_date: tiedDate.getTime(),
            },
        ]);

        const restrictedNames = restrictedModels.map((model) => model.name);
        expect(restrictedNames).toEqual(
            allNames.filter((name) => restrictedNames.includes(name)),
        );
    },
);

fixtureTest(
    "ignores legacy hide metadata for public model catalogs",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `disabled-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "Hidden community model",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.2 / 1_000_000,
            hiddenAt: new Date(),
            hiddenReason: "repeated upstream 500s",
            hiddenBy: "monitor",
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const textResponse = await fetchGen(
            "https://gen.pollinations.ai/text/models",
        );
        const allResponse = await fetchGen(
            "https://gen.pollinations.ai/models",
        );
        const openaiResponse = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
        );

        const textModels = (await textResponse.json()) as { name: string }[];
        const allModels = (await allResponse.json()) as typeof textModels;
        const openaiModels = (await openaiResponse.json()) as {
            data: { id: string }[];
        };

        for (const models of [textModels, allModels]) {
            expect(
                models.find((model) => model.name === modelId),
            ).toBeDefined();
        }
        expect(
            openaiModels.data.find((model) => model.id === modelId),
        ).toBeDefined();
    },
);

fixtureTest(
    "filters model catalogs by source with legacy community aliases",
    async () => {
        const suffix = crypto.randomUUID().slice(0, 8);
        const textOwner = `filter-text-${suffix}`;
        const imageOwner = `filter-img-${suffix}`;
        const videoOwner = `filter-vid-${suffix}`;
        const textName = `qp-text-${suffix}`;
        const imageName = `qp-img-${suffix}`;
        const videoName = `qp-vid-${suffix}`;
        const textModelId = communityModelId(textOwner, textName);
        const imageModelId = communityModelId(imageOwner, imageName);
        const videoModelId = communityModelId(videoOwner, videoName);

        const textUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: textOwner,
        });
        const imageUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: imageOwner,
        });
        const videoUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: videoOwner,
        });

        await insertCommunityEndpoints([
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId: textUserId,
                visibility: "public",
                name: textName,
                description: "Community text filter test model",
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "gpt-4.1-mini",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId: imageUserId,
                visibility: "public",
                name: imageName,
                description: "Community image filter test model",
                modality: "image",
                baseUrl: "https://img.example.com/v1",
                upstreamModel: "flux-1",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionImagePrice: 0.01,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId: videoUserId,
                visibility: "public",
                name: videoName,
                description: "Community video filter test model",
                modality: "video",
                inputModalities: ["text", "image", "audio", "video"],
                baseUrl: "https://vid.example.com/v1",
                upstreamModel: "wan-1",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionVideoPrice: 0.01,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ]);

        type ListedModel = { name: string; community?: boolean };

        const [
            allDefault,
            allExclude,
            allOnly,
            textExclude,
            textOnly,
            openaiExclude,
            openaiOnly,
            imageExclude,
            imageOnly,
            allExcludeNumeric,
            allOnlyNumeric,
        ] = await Promise.all([
            SELF.fetch("https://gen.pollinations.ai/models"),
            SELF.fetch("https://gen.pollinations.ai/models?source=official"),
            SELF.fetch("https://gen.pollinations.ai/models?source=community"),
            SELF.fetch(
                "https://gen.pollinations.ai/text/models?source=official",
            ),
            SELF.fetch(
                "https://gen.pollinations.ai/text/models?source=community",
            ),
            SELF.fetch("https://gen.pollinations.ai/v1/models?source=official"),
            SELF.fetch(
                "https://gen.pollinations.ai/v1/models?source=community",
            ),
            SELF.fetch(
                "https://gen.pollinations.ai/image/models?source=official",
            ),
            SELF.fetch(
                "https://gen.pollinations.ai/image/models?source=community",
            ),
            SELF.fetch("https://gen.pollinations.ai/models?community=0"),
            SELF.fetch("https://gen.pollinations.ai/models?community=1"),
        ]);

        for (const r of [
            allDefault,
            allExclude,
            allOnly,
            textExclude,
            textOnly,
            openaiExclude,
            openaiOnly,
            imageExclude,
            imageOnly,
            allExcludeNumeric,
            allOnlyNumeric,
        ]) {
            expect(r.status).toBe(200);
        }

        const defaultModels = (await allDefault.json()) as ListedModel[];
        const excludeModels = (await allExclude.json()) as ListedModel[];
        const onlyModels = (await allOnly.json()) as ListedModel[];
        const textExcludeModels = (await textExclude.json()) as ListedModel[];
        const textOnlyModels = (await textOnly.json()) as ListedModel[];
        const openaiExcludeData = (await openaiExclude.json()) as {
            data: { id: string; community: boolean }[];
        };
        const openaiOnlyData = (await openaiOnly.json()) as {
            data: { id: string; community: boolean }[];
        };
        const imageExcludeModels = (await imageExclude.json()) as ListedModel[];
        const imageOnlyModels = (await imageOnly.json()) as ListedModel[];
        const excludeNumeric =
            (await allExcludeNumeric.json()) as ListedModel[];
        const onlyNumeric = (await allOnlyNumeric.json()) as ListedModel[];

        expect(defaultModels.some((m) => m.community)).toBe(true);
        expect(defaultModels.some((m) => !m.community)).toBe(true);

        expect(excludeModels.every((m) => !m.community)).toBe(true);
        expect(
            excludeModels.find((m) => m.name === textModelId),
        ).toBeUndefined();

        expect(onlyModels.every((m) => m.community === true)).toBe(true);
        expect(onlyModels.find((m) => m.name === textModelId)).toBeDefined();

        expect(textExcludeModels.every((m) => !m.community)).toBe(true);
        expect(textOnlyModels.every((m) => m.community === true)).toBe(true);

        expect(
            openaiExcludeData.data.find((m) => m.id === textModelId),
        ).toBeUndefined();
        expect(openaiExcludeData.data.every((m) => m.community === false)).toBe(
            true,
        );
        expect(
            openaiOnlyData.data.find((m) => m.id === textModelId),
        ).toBeDefined();
        expect(openaiOnlyData.data.every((m) => m.community === true)).toBe(
            true,
        );

        expect(imageExcludeModels.every((m) => !m.community)).toBe(true);
        expect(
            imageExcludeModels.find((m) => m.name === imageModelId),
        ).toBeUndefined();

        expect(imageOnlyModels.every((m) => m.community === true)).toBe(true);
        expect(
            imageOnlyModels.find((m) => m.name === imageModelId),
        ).toBeDefined();

        expect(excludeNumeric.map((m) => m.name)).toEqual(
            excludeModels.map((m) => m.name),
        );
        expect(onlyNumeric.map((m) => m.name)).toEqual(
            onlyModels.map((m) => m.name),
        );

        const [categoryVideo, categoryRichVideo] = await Promise.all([
            SELF.fetch("https://gen.pollinations.ai/v1/models?category=video"),
            SELF.fetch("https://gen.pollinations.ai/models?category=video"),
        ]);
        for (const r of [categoryVideo, categoryRichVideo]) {
            expect(r.status).toBe(200);
        }

        type OpenAIModel = { id: string; category: string };
        const categoryVideoData = (await categoryVideo.json()) as {
            data: OpenAIModel[];
        };
        expect(
            categoryVideoData.data.every((m) => m.category === "video"),
        ).toBe(true);
        expect(
            categoryVideoData.data.find((m) => m.id === videoModelId),
        ).toBeDefined();
        expect(
            categoryVideoData.data.find((m) => m.id === textModelId),
        ).toBeUndefined();

        type RichModel = { name: string; category?: string };
        const categoryRichModels =
            (await categoryRichVideo.json()) as RichModel[];
        expect(categoryRichModels.every((m) => m.category === "video")).toBe(
            true,
        );
        expect(
            categoryRichModels.find((m) => m.name === videoModelId),
        ).toBeDefined();
        expect(
            categoryRichModels.find((m) => m.name === textModelId),
        ).toBeUndefined();

        // `type` is an alias for `category`, not a silently ignored parameter.
        const typeRichModels = (await (
            await SELF.fetch("https://gen.pollinations.ai/models?type=video")
        ).json()) as RichModel[];
        expect(typeRichModels.map((m) => m.name)).toEqual(
            categoryRichModels.map((m) => m.name),
        );

        const invalidResponses = await Promise.all([
            SELF.fetch("https://gen.pollinations.ai/models?community=tru"),
            SELF.fetch("https://gen.pollinations.ai/models?community=yes"),
            SELF.fetch("https://gen.pollinations.ai/v1/models?community=2"),
            SELF.fetch(
                "https://gen.pollinations.ai/image/models?community=nope",
            ),
            SELF.fetch("https://gen.pollinations.ai/v1/models?category=bad"),
            SELF.fetch("https://gen.pollinations.ai/models?category=bad"),
            SELF.fetch("https://gen.pollinations.ai/models?type=bad"),
        ]);
        for (const r of invalidResponses) {
            expect(r.status).toBe(400);
        }
    },
);

fixtureTest(
    "searches and narrows model catalogs with query, capabilities, agent and limit",
    async () => {
        const suffix = crypto.randomUUID().slice(0, 8);
        const owner = `search-${suffix}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: owner,
        });
        const { key: ownerKey } = await createTestApiKey({
            userId: ownerUserId,
        });
        const agentPayload = JSON.stringify({
            prompt: "Test",
            baseModel: DEFAULT_TEXT_MODEL,
            mcpServers: [],
        });
        const [proxyName, agentName, privateAgentName] = [
            "proxy",
            "agent",
            "hidden",
        ].map((kind) => `qs-${kind}-${suffix}`);
        await insertCommunityEndpoints([
            {
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId,
                visibility: "public",
                name: proxyName,
                description: `Narwhal ${suffix} proxy`,
                baseUrl: "https://api.example.com/v1",
                upstreamModel: "gpt-4.1-mini",
                bearerTokenCiphertext: await encryptSecret(
                    "sk_saved_token",
                    env.BETTER_AUTH_SECRET,
                ),
                promptTextPrice: 0,
                completionTextPrice: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            ...[
                [agentName, "public"],
                [privateAgentName, "private"],
            ].map(([name, visibility]) => {
                const id = `endpoint-${crypto.randomUUID()}`;
                return {
                    id,
                    ownerUserId,
                    visibility: visibility as "public" | "private",
                    name,
                    description: `Narwhal ${suffix} agent`,
                    type: "prompt_agent" as const,
                    baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
                    upstreamModel: id,
                    payload: agentPayload,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                };
            }),
        ]);
        const [proxyId, agentId, privateAgentId] = [
            proxyName,
            agentName,
            privateAgentName,
        ].map((name) => communityModelId(owner, name));

        const names = async (path: string, key?: string) => {
            const response = await SELF.fetch(
                `https://gen.pollinations.ai${path}`,
                key ? { headers: { Authorization: `Bearer ${key}` } } : {},
            );
            expect(response.status, path).toBe(200);
            return ((await response.json()) as { name: string }[])
                .map((model) => model.name)
                .sort();
        };

        // query: case-insensitive, every word must match, hidden stays hidden.
        const both = [proxyId, agentId].sort();
        expect(await names(`/models?query=${suffix}`)).toEqual(both);
        expect(await names(`/models?query=NARWHAL+${suffix}`)).toEqual(both);
        expect(await names(`/models?query=narwhal+nomatch-${suffix}`)).toEqual(
            [],
        );

        // agent: only agents, or everything but agents.
        expect(await names(`/models?query=${suffix}&agent=true`)).toEqual([
            agentId,
        ]);
        expect(await names(`/models?query=${suffix}&agent=0`)).toEqual([
            proxyId,
        ]);

        // capabilities: a model needs all of them.
        expect(
            await names(
                `/models?query=${suffix}&capabilities=reasoning,tool_calling`,
            ),
        ).toEqual([agentId]);
        expect(
            await names(
                `/models?query=${suffix}&capabilities=reasoning,web_search`,
            ),
        ).toEqual([]);

        // limit: keeps catalog order and runs after every other filter.
        const catalog = (await (
            await SELF.fetch("https://gen.pollinations.ai/models")
        ).json()) as { name: string }[];
        const limited = (await (
            await SELF.fetch("https://gen.pollinations.ai/models?limit=3")
        ).json()) as { name: string }[];
        expect(limited.map((model) => model.name)).toEqual(
            catalog.slice(0, 3).map((model) => model.name),
        );
        expect(
            await names(`/text/models?query=${suffix}&limit=1`),
        ).toHaveLength(1);

        // The owner's private agent is listed for the owner only, and a
        // limit does not cut it before visibility has been applied.
        expect(
            await names(`/models?query=${suffix}&agent=true`, ownerKey),
        ).toEqual([agentId, privateAgentId].sort());
        expect(
            await names(`/models?query=${suffix}&agent=true&limit=2`, ownerKey),
        ).toEqual([agentId, privateAgentId].sort());
        expect(await names(`/models?query=${suffix}&agent=true`)).not.toContain(
            privateAgentId,
        );

        // Every list route validates the same parameters.
        for (const path of ["/models", "/text/models", "/v1/models"]) {
            for (const bad of [
                "limit=0",
                "limit=501",
                "limit=abc",
                "agent=maybe",
                "capabilities=bogus",
            ]) {
                const response = await SELF.fetch(
                    `https://gen.pollinations.ai${path}?${bad}`,
                );
                expect(response.status, `${path}?${bad}`).toBe(400);
            }
        }
    },
);

fixtureTest(
    "routes canonical and aliased calls despite legacy hide metadata",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `disabled-call-${crypto.randomUUID().slice(0, 8)}`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const legacyModelId = legacyCommunityModelId(
            ownerGithubUsername,
            modelName,
        );
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "Hidden community model",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.2 / 1_000_000,
            hiddenAt: new Date(),
            hiddenReason: "repeated upstream 500s",
            hiddenBy: "monitor",
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const { key: apiKey } = await createTestApiKey({
            allowedModels: [modelId],
            user: { packBalance: 100 },
        });

        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);

            if (isChatCompletionsRequest(request)) {
                return Response.json({
                    id: "chatcmpl_hidden",
                    object: "chat.completion",
                    model: "gpt-4.1-mini",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 1,
                        total_tokens: 3,
                    },
                });
            }

            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }

            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        for (const requestedModel of [modelId, legacyModelId]) {
            const response = await fetchGen(
                "https://gen.pollinations.ai/v1/chat/completions",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: requestedModel,
                        messages: [{ role: "user", content: "hello" }],
                        stream: false,
                    }),
                },
            );

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toMatchObject({
                choices: [{ message: { content: "ok" } }],
            });
        }

        const upstreamCalls = fetchMock.mock.calls.filter(([input, init]) =>
            isChatCompletionsRequest(new Request(input, init)),
        );
        expect(upstreamCalls).toHaveLength(2);
    },
);

fixtureTest(
    "lets a non-allowlisted user probe an upstream and register a private model but blocks publishing",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `denied-${crypto.randomUUID().slice(0, 8)}`;
        const privateModelName = `${modelName}-private`;
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: COMMUNITY_ENDPOINT_DENIED_TEST_GITHUB_ID,
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        // The probes are open to every account, so they reach the upstream
        // instead of being refused: stub it and assert on what comes back.
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);
                if (request.url === "https://api.example.com/v1/models") {
                    return Response.json({
                        data: [{ id: "gpt-4.1-mini" }, { id: "gpt-4o" }],
                    });
                }
                if (
                    request.url ===
                    "https://api.example.com/v1/chat/completions"
                ) {
                    const body = (await request.json()) as { stream: boolean };
                    if (body.stream) {
                        return new Response(
                            'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\ndata: [DONE]\n\n',
                            {
                                headers: {
                                    "Content-Type": "text/event-stream",
                                },
                            },
                        );
                    }
                    return Response.json({
                        id: "chatcmpl_probe",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "OK" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 3,
                            completion_tokens: 1,
                            total_tokens: 4,
                        },
                    });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );
        for (const probe of [
            {
                path: "models",
                body: {
                    baseUrl: "https://api.example.com/v1",
                    bearerToken: "sk_saved_token",
                },
            },
            {
                path: "test",
                body: {
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    bearerToken: "sk_saved_token",
                    model: "gpt-4.1-mini",
                },
            },
        ]) {
            const probeResponse = await fetchEnterApi(
                enterApi,
                new Request(
                    `http://localhost:3000/api/community-endpoints/${probe.path}`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization:
                                await sessionAuthorization(ownerUserId),
                        },
                        body: JSON.stringify(probe.body),
                    },
                ),
            );
            expect(probeResponse.status).toBe(200);
            const probeBody = (await probeResponse.json()) as {
                data?: string[];
                ok?: boolean;
            };
            if (probe.path === "models") {
                expect(probeBody.data).toEqual(["gpt-4.1-mini", "gpt-4o"]);
            } else {
                expect(probeBody.ok).toBe(true);
            }
        }
        vi.unstubAllGlobals();

        const directPublishResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    name: `${modelName}-direct-public`,
                    title: "Denied Public Endpoint",
                    description: "Denied public community endpoint",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-4.1-mini",
                    bearerToken: "sk_saved_token",
                    visibility: "public",
                    promptTextPrice: 0.00001,
                    completionTextPrice: 0.00001,
                }),
            }),
        );
        expect(directPublishResponse.status).toBe(403);

        // Creation is open to everyone: a non-allowlisted user can register a
        // private model for their own use.
        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    name: privateModelName,
                    title: "Private Endpoint",
                    description: "Private community endpoint",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-4.1-mini",
                    bearerToken: "sk_saved_token",
                }),
            }),
        );
        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            visibility: string;
            promptTextPrice: number;
            completionTextPrice: number;
        };
        expect(registered).toMatchObject({
            visibility: "private",
            promptTextPrice: 0,
            completionTextPrice: 0,
        });

        // Unlisted needs no publisher access. Its saved prices are kept for
        // publishing, but its calls cost $0.
        const unlisted = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/community-endpoints/${registered.id}/update`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: await sessionAuthorization(ownerUserId),
                    },
                    body: JSON.stringify({
                        visibility: "unlisted",
                        promptTextPrice: 0.00001,
                    }),
                },
            ),
        );
        expect(await unlisted.json()).toMatchObject({
            visibility: "unlisted",
            pending: null,
            promptTextPrice: 0.00001,
        });
        expect(
            (await loadedCommunityModels()).find(
                (entry) => entry.communityEndpoint.id === registered.id,
            )?.communityEndpoint,
        ).toMatchObject({ visibility: "unlisted", promptTextPrice: 0 });

        // Publishing is a separate, allowlist-gated action.
        const publishResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/community-endpoints/${registered.id}/update`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: await sessionAuthorization(ownerUserId),
                    },
                    body: JSON.stringify({
                        visibility: "public",
                        promptTextPrice: 0.00001,
                        completionTextPrice: 0.00001,
                    }),
                },
            ),
        );
        expect(publishResponse.status).toBe(403);

        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            description: "Denied community model",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);

            if (isChatCompletionsRequest(request)) {
                await expectCommunityChatRequest(input, init, {
                    customHost: "https://api.example.com/v1",
                    bearerToken: "sk_saved_token",
                    upstreamModel: "gpt-4.1-mini",
                    body: {
                        messages: [{ role: "user", content: "hello" }],
                    },
                });

                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "gpt-4.1-mini",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                });
            }

            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }

            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const modelsResponse = await fetchGen(
            "https://gen.pollinations.ai/text/models",
        );
        expect(modelsResponse.status).toBe(200);
        const models = (await modelsResponse.json()) as { name: string }[];
        expect(models.some((model) => model.name === modelId)).toBe(true);

        const generationResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelId,
                    messages: [{ role: "user", content: "hello" }],
                }),
            }),
        );
        expect(generationResponse.status).toBe(200);
        await expect(generationResponse.json()).resolves.toMatchObject({
            model: "gpt-4.1-mini",
            choices: [
                {
                    message: { content: "ok" },
                },
            ],
        });
    },
);

fixtureTest(
    "registers a Pollinations-compatible endpoint through Enter API and uses it through gen",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `pollinations-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);

            if (isChatCompletionsRequest(request)) {
                const body = (await request.clone().json()) as {
                    messages: { content: string }[];
                    stream: boolean;
                };
                if (body.messages[0].content === "Reply with OK.") {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer sk_pollinations_upstream",
                    );
                    await expect(request.json()).resolves.toMatchObject({
                        model: "openai",
                        messages: [{ role: "user", content: "Reply with OK." }],
                        stream: body.stream,
                    });
                    if (body.stream) {
                        return new Response(
                            'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n',
                            {
                                headers: {
                                    "Content-Type": "text/event-stream",
                                },
                            },
                        );
                    }
                    return Response.json({
                        id: "chatcmpl_pollinations_upstream_test",
                        object: "chat.completion",
                        model: "openai",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "OK" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 3,
                            total_tokens: 5,
                        },
                    });
                }

                await expectCommunityChatRequest(input, init, {
                    customHost: "https://gen.pollinations.ai/v1",
                    bearerToken: "sk_pollinations_upstream",
                    upstreamModel: "openai",
                    body: {
                        messages: [{ role: "user", content: "hello" }],
                        max_tokens: 5,
                        stream: false,
                    },
                });

                return Response.json({
                    id: "chatcmpl_pollinations_upstream",
                    object: "chat.completion",
                    model: "openai",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                });
            }

            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }

            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    name: modelName,
                    title: "Pollinations Upstream",
                    description: "Pollinations upstream through community API",
                    api: "chat_completions",
                    url: "https://gen.pollinations.ai/v1/chat/completions",
                    upstreamModel: "openai",
                    bearerToken: "Bearer sk_pollinations_upstream",
                    visibility: "public",
                    promptTextPrice: 0.00001,
                    completionTextPrice: 0.00001,
                }),
            }),
        );

        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            modelId: string;
            api: "chat_completions";
            url: string;
            upstreamModel: string;
            visibility: string;
            promptTextPrice: number;
            completionTextPrice: number;
        };
        expect(registered).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, modelName),
            api: "chat_completions",
            url: "https://gen.pollinations.ai/v1/chat/completions",
            upstreamModel: "openai",
            visibility: "private",
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00001,
            pending: {
                visibility: "public",
                promptTextPrice: 0.00001,
                completionTextPrice: 0.00001,
            },
        });
        await maturePendingCommunityEndpoint(registered.id);

        const testResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    api: registered.api,
                    url: registered.url,
                    bearerToken: "Bearer sk_pollinations_upstream",
                    model: registered.upstreamModel,
                }),
            }),
        );
        expect(testResponse.status).toBe(200);
        await expect(testResponse.json()).resolves.toMatchObject({
            message: "JSON and streaming requests returned valid token usage",
            billableUsage: {
                promptTextTokens: 2,
                completionTextTokens: 3,
            },
        });

        const throttledTestResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    api: registered.api,
                    url: registered.url,
                    bearerToken: "Bearer sk_pollinations_upstream",
                    model: registered.upstreamModel,
                }),
            }),
        );
        expect(throttledTestResponse.status).toBe(429);
        expect(throttledTestResponse.headers.get("Retry-After")).toBe("30");
        await expect(throttledTestResponse.json()).resolves.toMatchObject({
            error: "rate_limited",
        });

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: registered.modelId,
                    messages: [{ role: "user", content: "hello" }],
                    max_tokens: 5,
                }),
            }),
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            model: "openai",
            choices: [{ message: { content: "ok" } }],
        });
        expect(
            fetchMock.mock.calls.filter(([input, init]) =>
                isChatCompletionsRequest(new Request(input, init)),
            ),
        ).toHaveLength(3);
    },
);

fixtureTest(
    "registers an OpenAI-compatible image endpoint and exposes it through image APIs",
    async ({ apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `image-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);

            if (
                request.url === TEST_INPUT_IMAGE_URL ||
                request.url.startsWith("data:image/png;base64,")
            ) {
                return new Response(new Uint8Array(TEST_PNG_BYTES), {
                    headers: { "Content-Type": "image/png" },
                });
            }

            // An uploaded edit image is read back from media.
            if (request.url.startsWith("https://media.pollinations.ai/")) {
                return (
                    (await env.MEDIA.get(
                        new URL(request.url).pathname.slice(1),
                    )) ?? new Response(null, { status: 404 })
                );
            }

            if (request.url === TEST_COMMUNITY_IMAGE_URL) {
                expect(request.headers.get("authorization")).toBeNull();
                expect(request.redirect).toBe("manual");
                return new Response(new Uint8Array(TEST_PNG_BYTES), {
                    headers: { "Content-Type": "image/png" },
                });
            }

            if (isCommunityImageGenerationsRequest(request)) {
                expect(new URL(request.url).search).toBe("?version=1");
                const body = (await request.clone().json()) as Record<
                    string,
                    unknown
                >;
                await expectCommunityImageGenerationsRequest(input, init, {
                    bearerToken: "sk_image_upstream",
                    body: { model: "gpt-image-1", n: 1 },
                });

                if (
                    body.prompt ===
                    "A simple green sprout icon on a white background."
                ) {
                    expect(body).toMatchObject({
                        size: "1024x1024",
                        quality: "medium",
                    });
                } else if (body.prompt === "green sprout") {
                    expect(body).toMatchObject({
                        size: "512x768",
                        quality: "medium",
                        background: "transparent",
                        output_format: "png",
                    });
                } else if (body.prompt === "blue flower") {
                    expect(body).toMatchObject({
                        size: "1024x1024",
                        quality: "high",
                    });
                } else if (body.prompt !== "invalid media") {
                    throw new Error(
                        `Unexpected image prompt: ${String(body.prompt)}`,
                    );
                }

                return Response.json({
                    created: 1,
                    data: [
                        body.prompt === "invalid media"
                            ? { b64_json: TEST_INVALID_IMAGE_BASE64 }
                            : { url: TEST_COMMUNITY_IMAGE_URL },
                    ],
                });
            }

            if (isCommunityImageEditsRequest(request)) {
                expect(new URL(request.url).search).toBe("?version=1");
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_image_upstream",
                );
                expect(request.headers.get("content-type")).toContain(
                    "multipart/form-data",
                );
                const formData = await request.formData();
                expect(formData.get("model")).toBe("gpt-image-1");
                expect(formData.get("n")).toBeNull();
                expect(formData.get("image")).toBeInstanceOf(File);

                const prompt = formData.get("prompt");
                if (prompt === "make it blue") {
                    expect(formData.get("size")).toBe("512x512");
                    expect(formData.get("quality")).toBe("high");
                } else if (prompt === "turn it red") {
                    expect(formData.get("size")).toBe("384x640");
                    expect(formData.get("quality")).toBe("medium");
                } else if (prompt === "Add a small blue dot to the image.") {
                    expect(formData.get("size")).toBe("1024x1024");
                    expect(formData.get("quality")).toBe("medium");
                } else {
                    throw new Error(
                        `Unexpected edit prompt: ${String(prompt)}`,
                    );
                }

                return Response.json({
                    created: 1,
                    data: [{ b64_json: TEST_PNG_BASE64 }],
                });
            }

            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }

            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const registrationPayload = {
            name: modelName,
            title: "Community Image Endpoint",
            description: "OpenAI-compatible image endpoint",
            modality: "image",
            inputModalities: ["text", "image"],
            visibility: "public",
            baseUrl: "https://api.example.com/v1/images/generations?version=1",
            upstreamModel: "gpt-image-1",
            bearerToken: "Bearer sk_image_upstream",
            promptTextPrice: 0.000002,
            completionImagePrice: 0.03,
        };
        const unsupportedInputResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    ...registrationPayload,
                    name: `${modelName}-invalid`,
                    inputModalities: ["text", "audio"],
                }),
            }),
        );
        expect(unsupportedInputResponse.status).toBe(400);

        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify(registrationPayload),
            }),
        );

        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            modelId: string;
            modality: string;
            inputModalities: string[];
            baseUrl: string;
            upstreamModel: string;
            promptTextPrice: number;
            completionImagePrice: number;
        };
        expect(registered).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, modelName),
            modality: "image",
            inputModalities: ["text", "image"],
            baseUrl: "https://api.example.com/v1/images/generations?version=1",
            upstreamModel: "gpt-image-1",
            promptTextPrice: 0,
            completionImagePrice: 0.03,
            pending: {
                visibility: "public",
                promptTextPrice: 0,
                completionImagePrice: 0.03,
            },
        });
        await maturePendingCommunityEndpoint(registered.id);

        const testResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    baseUrl: registered.baseUrl,
                    bearerToken: "Bearer sk_image_upstream",
                    model: registered.upstreamModel,
                    modality: "image",
                }),
            }),
        );
        expect(testResponse.status).toBe(200);
        await expect(testResponse.json()).resolves.toMatchObject({
            message:
                "Generation and editing endpoints responded with image data",
            usage: { images: 1 },
            billableUsage: { completionImageTokens: 1 },
            inputModalities: ["text", "image"],
        });

        const simpleImageResponse = await fetchGen(
            new Request(
                `https://gen.pollinations.ai/image/green%20sprout?model=${encodeURIComponent(
                    registered.modelId,
                )}&width=512&height=768&transparent=true`,
                {
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                    },
                },
            ),
        );
        expect(simpleImageResponse.status).toBe(200);
        expect(simpleImageResponse.headers.get("content-type")).toBe(
            "image/png",
        );
        expect(simpleImageResponse.headers.get("x-model-used")).toBe(
            registered.modelId,
        );
        expect(
            simpleImageResponse.headers.get("x-usage-prompt-text-tokens"),
        ).toBeNull();
        expect(
            simpleImageResponse.headers.get("x-usage-completion-image-tokens"),
        ).toBe("1");
        expect(
            Array.from(new Uint8Array(await simpleImageResponse.arrayBuffer())),
        ).toEqual(TEST_PNG_BYTES);

        const openaiImageResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: registered.modelId,
                    prompt: "blue flower",
                    size: "1024x1024",
                    quality: "hd",
                    response_format: "b64_json",
                }),
            }),
        );
        expect(openaiImageResponse.status).toBe(200);
        await expect(openaiImageResponse.json()).resolves.toMatchObject({
            data: [{ b64_json: TEST_PNG_BASE64 }],
            usage: {
                input_tokens: 0,
                output_tokens: 1,
                total_tokens: 1,
                input_tokens_details: {
                    text_tokens: 0,
                    image_tokens: 0,
                },
            },
        });

        const editFormData = new FormData();
        editFormData.append("model", registered.modelId);
        editFormData.append("prompt", "make it blue");
        editFormData.append("size", "512x512");
        editFormData.append("quality", "hd");
        editFormData.append(
            "image",
            new Blob([new Uint8Array(TEST_PNG_BYTES)], { type: "image/png" }),
            "source.png",
        );
        const openaiEditResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/edits", {
                method: "POST",
                headers: { Authorization: `Bearer ${apiKey}` },
                body: editFormData,
            }),
        );
        expect(openaiEditResponse.status).toBe(200);
        await expect(openaiEditResponse.json()).resolves.toMatchObject({
            data: [{ b64_json: TEST_PNG_BASE64 }],
            usage: {
                input_tokens: 0,
                output_tokens: 1,
                total_tokens: 1,
            },
        });

        // Changing the response format does not create another edit, even
        // for multipart requests without an explicit seed. Uploaded files
        // belong to an account, so a multipart edit needs one.
        editFormData.set("response_format", "url");
        const cachedEditResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/edits", {
                method: "POST",
                headers: { Authorization: `Bearer ${apiKey}` },
                body: editFormData,
            }),
        );
        expect(cachedEditResponse.status).toBe(200);
        expect(cachedEditResponse.headers.get("x-cache")).toBe("HIT");
        const cachedEdit = await cachedEditResponse.json<{
            data: Array<{ url: string }>;
            usage: { total_tokens: number };
        }>();
        expect(cachedEdit.usage.total_tokens).toBe(1);
        expect(cachedEdit.data[0].url).toMatch(
            /^https:\/\/media\.pollinations\.ai\/[a-f0-9]{64}$/,
        );
        const storedEdit = await env.MEDIA.get(
            new URL(cachedEdit.data[0].url).pathname.slice(1),
        );
        if (!storedEdit) throw new Error("Edited image was not stored");
        expect(
            Array.from(new Uint8Array(await storedEdit.arrayBuffer())),
        ).toEqual(TEST_PNG_BYTES);

        const simpleEditResponse = await fetchGen(
            new Request(
                `https://gen.pollinations.ai/image/turn%20it%20red?model=${encodeURIComponent(
                    registered.modelId,
                )}&image=${encodeURIComponent(TEST_INPUT_IMAGE_URL)}&width=384&height=640`,
                { headers: { Authorization: `Bearer ${apiKey}` } },
            ),
        );
        expect(simpleEditResponse.status).toBe(200);
        expect(simpleEditResponse.headers.get("content-type")).toBe(
            "image/png",
        );
        expect(
            simpleEditResponse.headers.get("x-usage-completion-image-tokens"),
        ).toBe("1");
        expect(
            Array.from(new Uint8Array(await simpleEditResponse.arrayBuffer())),
        ).toEqual(TEST_PNG_BYTES);

        const urlImageResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: registered.modelId,
                    prompt: "blue flower",
                    quality: "hd",
                    response_format: "url",
                }),
            }),
        );
        expect(urlImageResponse.status).toBe(200);
        // The earlier b64_json request has the same prompt, model, size and
        // quality; response_format is not part of the media identity.
        expect(urlImageResponse.headers.get("x-cache")).toBe("HIT");
        await expect(urlImageResponse.json()).resolves.toMatchObject({
            data: [
                {
                    url: expect.stringMatching(
                        /^https:\/\/media\.pollinations\.ai\/[a-f0-9]{64}$/,
                    ),
                    media_type: "image/png",
                },
            ],
        });

        const invalidMediaResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: registered.modelId,
                    prompt: "invalid media",
                }),
            }),
        );
        expect(invalidMediaResponse.status).toBe(502);

        const imageModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/image/models",
        );
        const textModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/text/models",
        );
        const allModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/models",
        );
        const openaiModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
        );

        expect(imageModelsResponse.status).toBe(200);
        expect(textModelsResponse.status).toBe(200);
        expect(allModelsResponse.status).toBe(200);
        expect(openaiModelsResponse.status).toBe(200);

        const imageModels = (await imageModelsResponse.json()) as {
            name: string;
            category?: string;
            community?: boolean;
            input_modalities?: string[];
            flat_rate?: boolean;
            pricing?: Record<string, string>;
        }[];
        const textModels = (await textModelsResponse.json()) as {
            name: string;
        }[];
        const allModels =
            (await allModelsResponse.json()) as typeof imageModels;
        const openaiModels = (await openaiModelsResponse.json()) as {
            data: {
                id: string;
                input_modalities?: string[];
                supported_endpoints?: string[];
            }[];
        };

        const listedImage = imageModels.find(
            (model) => model.name === registered.modelId,
        );
        expect(listedImage).toMatchObject({
            name: registered.modelId,
            category: "image",
            community: true,
            input_modalities: ["text", "image"],
            flat_rate: true,
            pricing: {
                currency: "pollen",
                completionImageTokens: "0.03",
            },
        });
        expect(
            textModels.find((model) => model.name === registered.modelId),
        ).toBeUndefined();
        expect(
            allModels.filter((model) => model.name === registered.modelId),
        ).toHaveLength(1);

        const openaiModel = openaiModels.data.find(
            (model) => model.id === registered.modelId,
        );
        expect(openaiModel?.input_modalities).toEqual(["text", "image"]);
        expect(openaiModel?.supported_endpoints).toEqual(
            expect.arrayContaining([
                "/v1/images/generations",
                "/v1/images/edits",
                "/image/{prompt}",
            ]),
        );
        expect(
            fetchMock.mock.calls.filter(([input, init]) =>
                isCommunityImageGenerationsRequest(new Request(input, init)),
            ),
        ).toHaveLength(4);
        expect(
            fetchMock.mock.calls.filter(([input, init]) =>
                isCommunityImageEditsRequest(new Request(input, init)),
            ),
        ).toHaveLength(3);
        expect(
            fetchMock.mock.calls.filter(
                ([input, init]) =>
                    new Request(input, init).url === TEST_COMMUNITY_IMAGE_URL,
            ),
        ).toHaveLength(3);

        const maximumImagePriceResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/community-endpoints/${registered.id}/update`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: await sessionAuthorization(ownerUserId),
                    },
                    body: JSON.stringify({
                        completionImagePrice: MAX_COMMUNITY_PRICE_PER_IMAGE,
                    }),
                },
            ),
        );
        expect(maximumImagePriceResponse.status).toBe(200);

        const excessiveImagePriceResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/community-endpoints/${registered.id}/update`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: await sessionAuthorization(ownerUserId),
                    },
                    body: JSON.stringify({
                        completionImagePrice:
                            MAX_COMMUNITY_PRICE_PER_IMAGE + 0.01,
                    }),
                },
            ),
        );
        expect(excessiveImagePriceResponse.status).toBe(400);
    },
);

fixtureTest.each(["image", "speech"] as const)(
    "settles one publisher scan through the %s generation route",
    async (modality) => {
        const owner = `scan-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({ githubUsername: owner });
        const model = communityModelId(owner, modality);
        await insertCommunityEndpoints({
            id: crypto.randomUUID(),
            ownerUserId,
            name: modality,
            modality,
            visibility: "public",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "provider-model",
            requiredSafetyFeatures: ["privacy"],
            bearerTokenCiphertext: await encryptSecret(
                "test-upstream",
                env.BETTER_AUTH_SECRET,
            ),
            ...(modality === "image"
                ? { completionImagePrice: 0.01 }
                : { completionAudioPrice: 0.00002 }),
        });
        await resetGenerationModelRegistryCache(env);
        const caller = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 1 },
        });
        const events: Record<string, unknown>[] = [];
        let scans = 0;
        let generations = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                const url = new URL(req.url);
                if (
                    url.hostname === "bedrock-runtime.us-east-1.amazonaws.com"
                ) {
                    scans++;
                    return Response.json({
                        action: "NONE",
                        usage: { sensitiveInformationPolicyUnits: 1 },
                    });
                }
                if (url.hostname === "api.example.com") {
                    generations++;
                    return modality === "image"
                        ? Response.json({
                              data: [{ b64_json: TEST_PNG_BASE64 }],
                          })
                        : new Response(
                              new Uint8Array([
                                  73, 68, 51, 3, 4, 16, 0, 0, 0, 0,
                              ]),
                              { headers: { "content-type": "audio/mpeg" } },
                          );
                }
                if (isBillingFetch(req)) {
                    if (url.pathname === "/v0/events")
                        events.push(...parseIngestedEvents(await req.text()));
                    return Response.json({ data: [] });
                }
                throw new Error(
                    `Unexpected outbound request: ${url.host}${url.pathname}`,
                );
            },
        );
        const bindings = withInlineGenerationCoordinator({
            ...env,
            AWS_BEDROCK_REGION: "us-east-1",
            AWS_BEDROCK_ACCESS_KEY_ID: "test-access",
            AWS_BEDROCK_SECRET_ACCESS_KEY: "test-secret",
            BEDROCK_SENSITIVE_GUARDRAIL_ID: "test-sensitive",
            BEDROCK_SENSITIVE_GUARDRAIL_VERSION: "1",
        });
        const ctx = createExecutionContext();
        const text = `garden ${crypto.randomUUID()}`;
        const path =
            modality === "image"
                ? "/v1/images/generations"
                : "/v1/audio/speech";
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${caller.key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(
                    modality === "image"
                        ? { model, prompt: text }
                        : { model, input: text, voice: "alloy" },
                ),
            }),
            bindings,
            ctx,
        );
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(200);
        expect(generations).toBe(1);
        // The image executor replays the prompt admission checked.
        expect(scans).toBe(1);
        const receipts = events.filter(
            (event) => event.eventType === "safety.scan",
        );
        expect(receipts).toMatchObject([
            { userId: caller.userId, totalPrice: 0.0001 },
        ]);
        const generation = events.filter(
            (event) =>
                event.resolvedModelRequested === model && event.isBilledUsage,
        );
        expect(generation).toHaveLength(1);
        expect(Number(generation[0].totalPrice)).toBeGreaterThan(0);
        const balance = await getUserBalance(db, caller.userId);
        expect(1 - balance.packBalance).toBeCloseTo(
            Number(generation[0].totalPrice) + 0.0001,
            8,
        );
    },
);

fixtureTest.each(["video", "image", "v1/images/generations"])(
    "registers and bills provider-default video duration through /%s",
    async (route) => {
        const ownerGithubUsername = `video-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `clip-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const authorization = await sessionAuthorization(ownerUserId);
        const enterApi = await createEnterCommunityApi();
        const videoEndpointUrl =
            "https://api.example.com/generate-video?version=1";
        let markGenerationStarted!: () => void;
        const generationStarted = new Promise<void>((resolve) => {
            markGenerationStarted = resolve;
        });
        let releaseGeneration!: () => void;
        const generationReleased = new Promise<void>((resolve) => {
            releaseGeneration = resolve;
        });
        let generationCalls = 0;
        const ingestedEvents: Record<string, unknown>[] = [];
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (request.url === videoEndpointUrl) {
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_video_upstream",
                );
                const body = (await request.json()) as {
                    prompt: string;
                    duration?: number;
                    reference_images?: string[];
                };
                if (body.prompt === "missing usage") {
                    return Response.json({
                        data: [{ b64_json: TEST_MP4_BASE64 }],
                    });
                }
                const isProbe =
                    body.prompt ===
                    "A green sprout gently moving in the breeze.";
                if (!isProbe) {
                    generationCalls += 1;
                    markGenerationStarted();
                    await generationReleased;
                }
                expect(body).toEqual(
                    isProbe
                        ? { prompt: body.prompt, duration: 5 }
                        : body.prompt === "media video prompt"
                          ? { prompt: body.prompt }
                          : {
                                prompt: "green sprout",
                                ...(route !== "v1/images/generations"
                                    ? {
                                          reference_images: [
                                              "https://media.example.com/style.jpg",
                                          ],
                                      }
                                    : {}),
                            },
                );
                return Response.json({
                    data: [{ b64_json: TEST_MP4_BASE64 }],
                    usage: { duration: 4.5 },
                });
            }
            if (isBillingFetch(request)) {
                if (new URL(request.url).pathname === "/v0/events") {
                    ingestedEvents.push(
                        ...parseIngestedEvents(await request.text()),
                    );
                }
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const probeResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    baseUrl: videoEndpointUrl,
                    bearerToken: "sk_video_upstream",
                    modality: "video",
                }),
            }),
        );
        expect(probeResponse.status).toBe(200);
        await expect(probeResponse.json()).resolves.toMatchObject({
            message: "Endpoint responded with playable video",
            usage: { duration: 4.5 },
            billableUsage: { completionVideoSeconds: 4.5 },
        });

        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    name: modelName,
                    title: "Community Video",
                    description: "Synchronous community video endpoint",
                    modality: "video",
                    visibility: "public",
                    baseUrl: videoEndpointUrl,
                    bearerToken: "sk_video_upstream",
                    completionVideoPrice: 0.08,
                }),
            }),
        );
        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            modelId: string;
            modality: string;
            completionVideoPrice: number;
        };
        expect(registered).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, modelName),
            modality: "video",
            completionVideoPrice: 0.08,
        });
        await maturePendingCommunityEndpoint(registered.id);

        const caller = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 100 },
        });
        const balanceBefore = await getUserBalance(db, caller.userId);
        const coordinatedEnv = withInlineGenerationCoordinator(env);
        const isPost = route === "v1/images/generations";
        const generationRequest = () =>
            isPost
                ? new Request(`https://gen.pollinations.ai/${route}`, {
                      method: "POST",
                      headers: {
                          Authorization: `Bearer ${caller.key}`,
                          "Content-Type": "application/json",
                      },
                      body: JSON.stringify({
                          model: registered.modelId,
                          prompt: "green sprout",
                          seed: 42,
                          response_format: "b64_json",
                      }),
                  })
                : new Request(
                      // 16x9 is an aspect ratio for video, not an image size.
                      `https://gen.pollinations.ai/${route}/green%20sprout?model=${encodeURIComponent(registered.modelId)}&width=16&height=9&reference_images=${encodeURIComponent("https://media.example.com/style.jpg")}`,
                      { headers: { Authorization: `Bearer ${caller.key}` } },
                  );
        const disconnectedContext = createExecutionContext();
        const abort = new AbortController();
        const disconnected = Promise.resolve(
            worker.fetch(
                new Request(generationRequest(), { signal: abort.signal }),
                coordinatedEnv,
                disconnectedContext,
            ),
        ).catch(() => null);
        await Promise.race([
            generationStarted,
            disconnected.then((response) => {
                throw new Error(
                    `Generation returned before reaching the provider: ${response?.status}`,
                );
            }),
        ]);
        abort.abort();

        const rejoinedContext = createExecutionContext();
        const rejoined = worker.fetch(
            generationRequest(),
            coordinatedEnv,
            rejoinedContext,
        );
        releaseGeneration();
        const generationResponse = await rejoined;
        expect(generationResponse.status).toBe(200);
        expect(generationResponse.headers.get("x-cache")).toBe("HIT");
        expect(generationResponse.headers.get("content-type")).toBe(
            isPost ? "application/json" : "video/mp4",
        );
        expect(
            generationResponse.headers.get(
                USAGE_TYPE_HEADERS.completionVideoSeconds,
            ),
        ).toBe("4.5");
        if (isPost) {
            await expect(generationResponse.json()).resolves.toMatchObject({
                data: [{ b64_json: TEST_MP4_BASE64 }],
            });
        } else {
            expect(
                Array.from(
                    new Uint8Array(await generationResponse.arrayBuffer()),
                ),
            ).toEqual(TEST_MP4_BYTES);
        }
        const disconnectedResponse = await disconnected;
        if (disconnectedResponse) {
            await disconnectedResponse.arrayBuffer();
        }
        await Promise.all([
            waitOnExecutionContext(disconnectedContext),
            waitOnExecutionContext(rejoinedContext),
        ]);

        const cachedContext = createExecutionContext();
        const cachedResponse = await worker.fetch(
            generationRequest(),
            coordinatedEnv,
            cachedContext,
        );
        expect(cachedResponse.status).toBe(200);
        expect(cachedResponse.headers.get("x-cache")).toBe("HIT");
        if (isPost) {
            await expect(cachedResponse.json()).resolves.toMatchObject({
                data: [{ b64_json: TEST_MP4_BASE64 }],
            });
        } else {
            expect(
                Array.from(new Uint8Array(await cachedResponse.arrayBuffer())),
            ).toEqual(TEST_MP4_BYTES);
        }
        await waitOnExecutionContext(cachedContext);

        expect(generationCalls).toBe(1);
        const balanceAfter = await getUserBalance(db, caller.userId);
        expect(
            balanceBefore.packBalance - balanceAfter.packBalance,
        ).toBeCloseTo(0.36, 10);
        await vi.waitFor(() =>
            expect(
                ingestedEvents.filter(
                    (event) =>
                        event.modelUsed === registered.modelId &&
                        event.isBilledUsage === true,
                ),
            ).toHaveLength(1),
        );

        const failedContext = createExecutionContext();
        const failedResponse = await worker.fetch(
            new Request(
                `https://gen.pollinations.ai/video/missing%20usage?model=${encodeURIComponent(registered.modelId)}`,
                {
                    headers: { Authorization: `Bearer ${caller.key}` },
                },
            ),
            coordinatedEnv,
            failedContext,
        );
        expect(failedResponse.status).toBe(502);
        expect(await failedResponse.text()).toContain("usage.duration");
        await waitOnExecutionContext(failedContext);
        expect(await getUserBalance(db, caller.userId)).toEqual(balanceAfter);
        expect(
            ingestedEvents.filter(
                (event) =>
                    event.modelUsed === registered.modelId &&
                    event.isBilledUsage === true,
            ),
        ).toHaveLength(1);

        const invalidDurationResponse = await fetchGen(
            new Request(
                `https://gen.pollinations.ai/video/green%20sprout?model=${encodeURIComponent(registered.modelId)}&duration=0`,
                { headers: { Authorization: `Bearer ${caller.key}` } },
            ),
        );
        expect(invalidDurationResponse.status).toBe(400);

        const catalogResponse = await fetchGen(
            "https://gen.pollinations.ai/video/models",
        );
        expect(catalogResponse.status).toBe(200);
        const catalog = (await catalogResponse.json()) as {
            name: string;
            category: string;
            output_modalities?: string[];
            pricing: Record<string, string>;
        }[];
        expect(
            catalog.find((model) => model.name === registered.modelId),
        ).toMatchObject({
            category: "video",
            output_modalities: ["video"],
            pricing: {
                currency: "pollen",
                completionVideoSeconds: "0.08",
            },
        });

        const openaiCatalogResponse = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
        );
        expect(openaiCatalogResponse.status).toBe(200);
        const openaiCatalog = (await openaiCatalogResponse.json()) as {
            data: { id: string; supported_endpoints?: string[] }[];
        };
        expect(
            openaiCatalog.data.find((model) => model.id === registered.modelId)
                ?.supported_endpoints,
        ).toEqual([
            ...communityEndpointSupportedEndpoints("video", ["text"]),
            "/v1/responses",
            "/v1/chat/completions",
        ]);

        // Text protocols leave duration to the provider and only wrap its URL.
        let mediaLink: string | null = null;
        for (const protocol of ["responses", "chat/completions"]) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai/v1/${protocol}`, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: registered.modelId,
                        ...(protocol === "responses"
                            ? { input: "media video prompt" }
                            : {
                                  messages: [
                                      {
                                          role: "user",
                                          content: "media video prompt",
                                      },
                                  ],
                                  stream: true,
                              }),
                    }),
                }),
                coordinatedEnv,
                ctx,
            );
            expect(response.status, await response.clone().text()).toBe(200);
            expect(await response.text()).toContain("[Video](https://media.");
            if (mediaLink) expect(response.headers.get("Link")).toBe(mediaLink);
            mediaLink = response.headers.get("Link");
            await waitOnExecutionContext(ctx);
        }
        expect(generationCalls).toBe(2);
        expect(
            balanceAfter.packBalance -
                (await getUserBalance(db, caller.userId)).packBalance,
        ).toBeCloseTo(0.36, 10);
        expect(
            ingestedEvents.filter(
                (event) =>
                    event.modelUsed === registered.modelId &&
                    event.isBilledUsage === true,
            ),
        ).toHaveLength(2);

        const excessivePriceResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/community-endpoints/${registered.id}/update`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authorization,
                    },
                    body: JSON.stringify({
                        completionVideoPrice:
                            MAX_COMMUNITY_PRICE_PER_VIDEO_SECOND + 0.01,
                    }),
                },
            ),
        );
        expect(excessivePriceResponse.status).toBe(400);
    },
);

fixtureTest(
    "registers an OpenAI-compatible transcription endpoint and bills it through transcription APIs",
    async ({ paidApiKey: apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `stt-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        const transcriptionUrl =
            "https://api.example.com/v1/audio/transcriptions";
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (request.url === transcriptionUrl) {
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_transcription_upstream",
                );
                const formData = await request.formData();
                expect(formData.get("model")).toBe("whisper-1");
                expect(formData.get("file")).toBeInstanceOf(File);
                return Response.json({
                    text: "ok",
                    usage: { duration: 0.5 },
                });
            }
            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const registrationPayload = {
            name: modelName,
            title: "Community Transcription Endpoint",
            description: "OpenAI-compatible speech-to-text endpoint",
            modality: "transcription",
            inputModalities: ["audio"],
            visibility: "public",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "whisper-1",
            bearerToken: "Bearer sk_transcription_upstream",
            promptAudioPrice: 0.0000445,
        };
        const unsupportedInputResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    ...registrationPayload,
                    name: `${modelName}-invalid`,
                    inputModalities: ["text"],
                }),
            }),
        );
        expect(unsupportedInputResponse.status).toBe(400);

        // Omitting inputModalities must follow the modality, not fall back to
        // text — a text default would make transcription endpoints impossible
        // to register without naming "audio" explicitly.
        const defaultedInputResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    ...registrationPayload,
                    name: `${modelName}-defaulted`,
                    inputModalities: undefined,
                }),
            }),
        );
        expect(defaultedInputResponse.status).toBe(200);
        expect(await defaultedInputResponse.json()).toMatchObject({
            modality: "transcription",
            inputModalities: ["audio"],
        });

        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify(registrationPayload),
            }),
        );
        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            modelId: string;
            modality: string;
            inputModalities: string[];
            baseUrl: string;
            upstreamModel: string;
            promptAudioPrice: number;
        };
        expect(registered).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, modelName),
            modality: "transcription",
            inputModalities: ["audio"],
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "whisper-1",
            promptAudioPrice: 0.0000445,
            pending: {
                visibility: "public",
                promptAudioPrice: 0.0000445,
            },
        });
        await maturePendingCommunityEndpoint(registered.id);

        const testResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    baseUrl: registered.baseUrl,
                    bearerToken: "Bearer sk_transcription_upstream",
                    model: registered.upstreamModel,
                    modality: "transcription",
                }),
            }),
        );
        expect(testResponse.status).toBe(200);
        await expect(testResponse.json()).resolves.toMatchObject({
            message: "Endpoint responded with transcription text",
            usage: { duration: 0.5 },
            billableUsage: { promptAudioSeconds: 0.5 },
        });

        const transcriptionFormData = new FormData();
        transcriptionFormData.append("model", registered.modelId);
        transcriptionFormData.append("response_format", "json");
        transcriptionFormData.append(
            "file",
            new Blob([pcmToWav(new Uint8Array(32_000), 16_000)], {
                type: "audio/wav",
            }),
            "sample.wav",
        );
        const transcriptionResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/audio/transcriptions", {
                method: "POST",
                headers: { Authorization: `Bearer ${apiKey}` },
                body: transcriptionFormData,
            }),
        );
        expect(transcriptionResponse.status).toBe(200);
        await expect(transcriptionResponse.json()).resolves.toMatchObject({
            text: "ok",
        });
        expect(transcriptionResponse.headers.get("x-model-used")).toBe(
            registered.modelId,
        );
        expect(
            transcriptionResponse.headers.get("x-usage-prompt-audio-seconds"),
        ).toBe("0.5");

        const openaiModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
        );
        expect(openaiModelsResponse.status).toBe(200);
        const openaiModels = (await openaiModelsResponse.json()) as {
            data: {
                id: string;
                input_modalities?: string[];
                supported_endpoints?: string[];
            }[];
        };
        const listedModel = openaiModels.data.find(
            (model) => model.id === registered.modelId,
        );
        expect(listedModel?.input_modalities).toEqual(["audio"]);
        expect(listedModel?.supported_endpoints).toEqual(
            expect.arrayContaining(["/v1/audio/transcriptions"]),
        );

        const audioModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/audio/models",
        );
        expect(audioModelsResponse.status).toBe(200);
        const audioModels = (await audioModelsResponse.json()) as {
            name: string;
            category?: string;
            community?: boolean;
            input_modalities?: string[];
            supported_endpoints?: string[];
            pricing?: Record<string, string>;
        }[];
        const listedAudioModel = audioModels.find(
            (model) => model.name === registered.modelId,
        );
        expect(listedAudioModel).toMatchObject({
            name: registered.modelId,
            category: "audio",
            community: true,
            input_modalities: ["audio"],
            pricing: { promptAudioSeconds: "0.0000445" },
        });
        expect(listedAudioModel?.supported_endpoints).toEqual(
            expect.arrayContaining(["/v1/audio/transcriptions"]),
        );
        expect(
            fetchMock.mock.calls.filter(
                ([input]) => new Request(input).url === transcriptionUrl,
            ),
        ).toHaveLength(2);
    },
);

fixtureTest(
    "registers an OpenAI-compatible embedding endpoint and bills it through embeddings APIs",
    async ({ paidApiKey: apiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `embed-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        const embeddingUrl = "https://api.example.com/v1/embeddings";
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (request.url === embeddingUrl) {
                expect(request.headers.get("authorization")).toBe(
                    "Bearer sk_embedding_upstream",
                );
                return Response.json({
                    object: "list",
                    data: [
                        {
                            object: "embedding",
                            index: 0,
                            embedding: Array.from({ length: 4 }, () =>
                                Math.random(),
                            ),
                        },
                    ],
                    model: "text-embedding-3-small",
                    usage: { prompt_tokens: 12, total_tokens: 12 },
                });
            }
            if (isBillingFetch(request)) {
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const registrationPayload = {
            name: modelName,
            title: "Community Embedding Endpoint",
            description: "OpenAI-compatible embedding endpoint",
            modality: "embedding",
            inputModalities: ["text"],
            visibility: "public",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "text-embedding-3-small",
            bearerToken: "Bearer sk_embedding_upstream",
            promptTextPrice: 0.00001,
        };
        const registerResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify(registrationPayload),
            }),
        );
        expect(registerResponse.status).toBe(200);
        const registered = (await registerResponse.json()) as {
            id: string;
            modelId: string;
            modality: string;
            inputModalities: string[];
            baseUrl: string;
            upstreamModel: string;
            promptTextPrice: number;
        };
        expect(registered).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, modelName),
            modality: "embedding",
            inputModalities: ["text"],
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "text-embedding-3-small",
            visibility: "private",
            pending: {
                visibility: "public",
            },
        });
        await maturePendingCommunityEndpoint(registered.id);

        const testResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    baseUrl: registered.baseUrl,
                    bearerToken: "Bearer sk_embedding_upstream",
                    model: registered.upstreamModel,
                    modality: "embedding",
                }),
            }),
        );
        expect(testResponse.status).toBe(200);
        await expect(testResponse.json()).resolves.toMatchObject({
            message: "Endpoint responded with embedding data",
            usage: { prompt_tokens: 12 },
            billableUsage: { promptTextTokens: 12 },
        });

        const embeddingsResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/embeddings", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model: registered.modelId,
                    input: "A simple green sprout.",
                }),
            }),
        );
        const embeddingsBody = await embeddingsResponse.json();
        expect(embeddingsResponse.status).toBe(200);
        expect(embeddingsBody).toMatchObject({
            data: expect.arrayContaining([
                expect.objectContaining({
                    embedding: expect.arrayContaining([expect.any(Number)]),
                }),
            ]),
            model: registered.modelId,
        });
        expect(embeddingsResponse.headers.get("x-model-used")).toBe(
            registered.modelId,
        );
        expect(
            embeddingsResponse.headers.get("x-usage-prompt-text-tokens"),
        ).toBe("12");

        const openaiModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
        );
        expect(openaiModelsResponse.status).toBe(200);
        const openaiModels = (await openaiModelsResponse.json()) as {
            data: {
                id: string;
                input_modalities?: string[];
                supported_endpoints?: string[];
            }[];
        };
        const listedModel = openaiModels.data.find(
            (model) => model.id === registered.modelId,
        );
        expect(listedModel?.input_modalities).toEqual(["text"]);
        expect(listedModel?.supported_endpoints).toEqual(
            expect.arrayContaining(["/v1/embeddings"]),
        );

        const embeddingModelsResponse = await fetchGen(
            "https://gen.pollinations.ai/embeddings/models",
        );
        expect(embeddingModelsResponse.status).toBe(200);
        const embeddingModels =
            (await embeddingModelsResponse.json()) as Array<{
                name: string;
            }>;
        const listedEmbeddingModel = embeddingModels.find(
            (model) => model.name === registered.modelId,
        );
        expect(listedEmbeddingModel).toMatchObject({
            name: registered.modelId,
            category: "embedding",
            community: true,
            pricing: { promptTextTokens: "0.00001" },
        });
        expect(
            fetchMock.mock.calls.filter(
                ([input]) => new Request(input).url === embeddingUrl,
            ),
        ).toHaveLength(2);
    },
);

fixtureTest(
    "manages my-models through account API with a key that has account keys permission",
    async () => {
        const ownerGithubUsername = `pk-${crypto.randomUUID().slice(0, 8)}`;
        const { key, userId } = await createTestApiKey({
            accountPermissions: ["keys"],
            user: {
                githubId: nextAllowedGithubId(),
                githubUsername: ownerGithubUsername,
            },
        });
        const denied = await createTestApiKey({
            user: {
                githubId: nextAllowedGithubId(),
                githubUsername: `denied-${crypto.randomUUID().slice(0, 8)}`,
            },
        });
        const enterApi = await createEnterFrontendApi();

        const legacyResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                headers: {
                    Authorization: `Bearer ${key}`,
                },
            }),
        );
        expect(legacyResponse.status).toBe(404);

        const deniedResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                headers: {
                    Authorization: `Bearer ${denied.key}`,
                },
            }),
        );
        expect(deniedResponse.status).toBe(403);

        const listResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                headers: {
                    Authorization: `Bearer ${key}`,
                },
            }),
        );
        expect(listResponse.status).toBe(200);
        await expect(listResponse.json()).resolves.toEqual({
            data: [],
            provider: { name: null, url: null, iconUrl: null },
        });

        const incompleteProviderResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ name: "Example AI", url: "" }),
                },
            ),
        );
        expect(incompleteProviderResponse.status).toBe(400);

        const insecureProviderResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: "Example AI",
                        url: "http://example.com",
                    }),
                },
            ),
        );
        expect(insecureProviderResponse.status).toBe(400);

        const invalidIconResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: "Example AI",
                        url: "https://example.com",
                        iconUrl: "https://tracker.test/icon.svg",
                    }),
                },
            ),
        );
        expect(invalidIconResponse.status).toBe(400);

        const providerResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: "Example AI",
                        url: "https://example.com",
                    }),
                },
            ),
        );
        expect(providerResponse.status).toBe(200);
        await expect(providerResponse.json()).resolves.toEqual({
            name: "Example AI",
            url: "https://example.com/",
            iconUrl: null,
        });

        const iconProviderResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: "Example AI",
                        url: "https://example.com",
                        iconUrl:
                            "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
                    }),
                },
            ),
        );
        expect(iconProviderResponse.status).toBe(200);
        await expect(iconProviderResponse.json()).resolves.toEqual({
            name: "Example AI",
            url: "https://example.com/",
            iconUrl:
                "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
        });

        const createResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    name: "my-test-model",
                    title: "My Test Model",
                    description: "Account API model",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-4.1-mini",
                    bearerToken: "sk_saved_token",
                    perUserRpm: 0.5,
                }),
            }),
        );
        expect(createResponse.status).toBe(200);
        const created = (await createResponse.json()) as Record<
            string,
            unknown
        >;
        expect(created).toMatchObject({
            modelId: communityModelId(ownerGithubUsername, "my-test-model"),
            name: "my-test-model",
            api: "chat_completions",
            url: "https://api.example.com/v1/chat/completions",
            upstreamModel: "gpt-4.1-mini",
            visibility: "private",
            paidOnly: false,
            perUserRpm: 0.5,
            promptTextPrice: 0,
            completionTextPrice: 0,
        });
        expect(created).not.toHaveProperty("bearerToken");
        expect(created).not.toHaveProperty("bearerTokenCiphertext");
        expect(typeof created.id).toBe("string");
        const createdId = created.id as string;
        const secondCreateResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    name: "my-second-model",
                    title: "My Second Model",
                    description: "Account API model",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-4.1-mini",
                    bearerToken: "sk_saved_token",
                    visibility: "public",
                }),
            }),
        );
        expect(secondCreateResponse.status).toBe(200);
        const secondCreated = (await secondCreateResponse.json()) as Record<
            string,
            unknown
        >;
        expect(typeof secondCreated.id).toBe("string");
        const updateResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        title: "Updated Model Title",
                        description: "Updated description",
                        visibility: "public",
                        paidOnly: true,
                        promptTextPrice: 0.00001,
                        completionTextPrice: 0.00002,
                    }),
                },
            ),
        );
        expect(updateResponse.status).toBe(200);
        await expect(updateResponse.json()).resolves.toMatchObject({
            title: "Updated Model Title",
            description: "Updated description",
            visibility: "private",
            paidOnly: false,
            promptTextPrice: 0,
            completionTextPrice: 0,
            pending: {
                visibility: "public",
                paidOnly: true,
                promptTextPrice: 0.00001,
                completionTextPrice: 0.00002,
            },
        });
        const elapsedDelayAt = new Date(
            Date.now() - COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1,
        );
        await db
            .update(communityEndpointTable)
            .set({
                pendingAt: elapsedDelayAt,
            })
            .where(eq(communityEndpointTable.id, createdId));

        const hiddenUpdateResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ hidden: true }),
                },
            ),
        );
        expect(hiddenUpdateResponse.status).toBe(400);
        await maturePendingCommunityEndpoint(secondCreated.id as string);

        // Minimum-price policy is independent of visibility: any non-negative
        // owner price is accepted by this API.
        const tinyPriceResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        promptTextPrice: 1e-12,
                    }),
                },
            ),
        );
        expect(tinyPriceResponse.status).toBe(200);
        await expect(tinyPriceResponse.json()).resolves.toMatchObject({
            promptTextPrice: 0.00001,
            pending: { promptTextPrice: 1e-12 },
        });

        const negativePriceResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        promptTextPrice: -1e-12,
                    }),
                },
            ),
        );
        expect(negativePriceResponse.status).toBe(400);

        // Partial updates persist the full effective visibility + price set,
        // so a price-only patch keeps the other stored prices intact.
        const priceOnlyResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        promptTextPrice: 0.00003,
                    }),
                },
            ),
        );
        expect(priceOnlyResponse.status).toBe(200);
        await expect(priceOnlyResponse.json()).resolves.toMatchObject({
            visibility: "public",
            paidOnly: true,
            promptTextPrice: 0.00001,
            completionTextPrice: 0.00002,
            pending: {
                promptTextPrice: 0.00003,
                completionTextPrice: 0.00002,
            },
        });
        const pendingRegistryEntry = (await loadedCommunityModels()).find(
            (entry) =>
                entry.id ===
                communityModelId(ownerGithubUsername, "my-test-model"),
        );
        expect(pendingRegistryEntry?.info.pending_change).toMatchObject({
            paid_only: true,
            pricing: {
                currency: "pollen",
                promptTextTokens: "0.00003",
                completionTextTokens: "0.00002",
            },
        });
        expect(pendingRegistryEntry?.info.pending_change?.effective_at).toEqual(
            expect.any(String),
        );

        // Going private keeps the queued settings for later republication.
        // Private calls are free but still try their (free) fallbacks.
        const privatizeResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        visibility: "private",
                        fallbacks: [secondCreated.modelId],
                    }),
                },
            ),
        );
        expect(privatizeResponse.status).toBe(200);
        await expect(privatizeResponse.json()).resolves.toMatchObject({
            visibility: "private",
            paidOnly: true,
            promptTextPrice: 0.00003,
            completionTextPrice: 0.00002,
            fallbacks: [secondCreated.modelId],
        });
        await resetGenerationModelRegistryCache(env);
        const privateEntry = (await loadedCommunityModels()).find(
            (entry) => entry.id === created.modelId,
        );
        expect(privateEntry?.communityEndpoint).toMatchObject({
            visibility: "private",
            paidOnly: false,
            fallbacks: [secondCreated.modelId],
            promptTextPrice: 0,
            completionTextPrice: 0,
        });

        // Republishing retains the configured price and paid-only choice,
        // but becomes visible after the notice period rather than immediately.
        const republishResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        visibility: "public",
                    }),
                },
            ),
        );
        expect(republishResponse.status).toBe(200);
        await expect(republishResponse.json()).resolves.toMatchObject({
            visibility: "private",
            paidOnly: true,
            promptTextPrice: 0.00003,
            completionTextPrice: 0.00002,
            pending: { visibility: "public" },
        });

        await db
            .update(communityEndpointTable)
            .set({
                visibility: "public",
                pendingVisibility: null,
                pendingAt: null,
            })
            .where(eq(communityEndpointTable.id, createdId));
        await db
            .update(communityEndpointTable)
            .set({ visibility: "public" })
            .where(eq(communityEndpointTable.id, secondCreated.id as string));

        const removedIconProxy = await fetchGen(
            `https://gen.pollinations.ai/api/community-icons/${userId}.svg`,
        );
        expect(removedIconProxy.status).toBe(404);

        const secondListResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                headers: {
                    Authorization: `Bearer ${key}`,
                },
            }),
        );
        expect(secondListResponse.status).toBe(200);
        const secondList = (await secondListResponse.json()) as {
            data: Record<string, unknown>[];
            provider: {
                name: string | null;
                url: string | null;
                iconUrl: string | null;
            };
        };
        expect(secondList.data).toHaveLength(2);
        expect(secondList.provider).toEqual({
            name: "Example AI",
            url: "https://example.com/",
            iconUrl:
                "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
        });
        expect(
            secondList.data.find(
                (model) => model.title === "Updated Model Title",
            ),
        ).toMatchObject({
            title: "Updated Model Title",
            perUserRpm: 0.5,
        });
        expect(secondList.data[0]).not.toHaveProperty("bearerToken");
        expect(secondList.data[0]).not.toHaveProperty("bearerTokenCiphertext");

        await db
            .update(userTable)
            .set({ communityProviderIconUrl: "https://tracker.test/icon.svg" })
            .where(eq(userTable.id, userId));
        const unsafeStoredIconResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/account/my-models", {
                headers: { Authorization: `Bearer ${key}` },
            }),
        );
        expect(unsafeStoredIconResponse.status).toBe(200);
        await expect(unsafeStoredIconResponse.json()).resolves.toMatchObject({
            provider: { iconUrl: null },
        });
        await db
            .update(userTable)
            .set({
                communityProviderIconUrl:
                    "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
            })
            .where(eq(userTable.id, userId));

        await resetGenerationModelRegistryCache(env);

        const registryEntry = (await loadedCommunityModels()).find(
            (entry) =>
                entry.id ===
                communityModelId(ownerGithubUsername, "my-test-model"),
        );
        expect(registryEntry?.info).toMatchObject({
            publisher: "Example AI",
            brand_url: "https://example.com/",
            brand_icon_url:
                "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
        });
        expect(registryEntry?.communityEndpoint.perUserRpm).toBe(0.5);

        const registryEntries = await loadedCommunityModels();
        expect(
            registryEntries.filter((entry) =>
                [
                    communityModelId(ownerGithubUsername, "my-test-model"),
                    communityModelId(ownerGithubUsername, "my-second-model"),
                ].includes(entry.id),
            ),
        ).toHaveLength(2);
        for (const entry of registryEntries.filter((entry) =>
            [
                communityModelId(ownerGithubUsername, "my-test-model"),
                communityModelId(ownerGithubUsername, "my-second-model"),
            ].includes(entry.id),
        )) {
            expect(entry.info).toMatchObject({
                brand_icon_url:
                    "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000",
            });
        }

        const removeIconResponse = await fetchEnterApi(
            enterApi,
            new Request(
                "http://localhost:3000/api/account/my-models/provider",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: "Example AI",
                        url: "https://example.com",
                        iconUrl: null,
                    }),
                },
            ),
        );
        expect(removeIconResponse.status).toBe(200);
        await expect(removeIconResponse.json()).resolves.toEqual({
            name: "Example AI",
            url: "https://example.com/",
            iconUrl: null,
        });

        const clearLimitResponse = await fetchEnterApi(
            enterApi,
            new Request(
                `http://localhost:3000/api/account/my-models/${createdId}/update`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        perUserRpm: null,
                    }),
                },
            ),
        );
        expect(clearLimitResponse.status).toBe(200);
        await expect(clearLimitResponse.json()).resolves.toMatchObject({
            perUserRpm: null,
        });
    },
);

fixtureTest(
    "accepts free and minimum public community prices while rejecting smaller positive prices",
    async () => {
        const ownerGithubUsername = `price-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const authorization = await sessionAuthorization(ownerUserId);
        const enterApi = await createEnterCommunityApi();
        const createResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    name: "price-floor-test",
                    title: "Price Floor Test",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-4.1-mini",
                    bearerToken: "sk_saved_token",
                    visibility: "public",
                    promptTextPrice: 0,
                }),
            }),
        );
        expect(createResponse.status).toBe(200);
        const created = (await createResponse.json()) as {
            id: string;
            promptTextPrice: number;
        };
        expect(created.promptTextPrice).toBe(0);

        const updatePrice = (price: number) =>
            fetchEnterApi(
                enterApi,
                new Request(
                    `http://localhost:3000/api/community-endpoints/${created.id}/update`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization: authorization,
                        },
                        body: JSON.stringify({
                            promptTextPrice: price,
                        }),
                    },
                ),
            );

        const minimumResponse = await updatePrice(
            MIN_COMMUNITY_PRICE_PER_TOKEN,
        );
        expect(minimumResponse.status).toBe(200);
        await expect(minimumResponse.json()).resolves.toMatchObject({
            promptTextPrice: 0,
            pending: {
                promptTextPrice: MIN_COMMUNITY_PRICE_PER_TOKEN,
            },
        });

        const maximumResponse = await updatePrice(
            MAX_COMMUNITY_PRICE_PER_TOKEN,
        );
        expect(maximumResponse.status).toBe(200);
        await expect(maximumResponse.json()).resolves.toMatchObject({
            promptTextPrice: 0,
            pending: {
                promptTextPrice: MAX_COMMUNITY_PRICE_PER_TOKEN,
            },
        });

        const aboveMaximumResponse = await updatePrice(
            MAX_COMMUNITY_PRICE_PER_TOKEN * 1.01,
        );
        expect(aboveMaximumResponse.status).toBe(400);
        expect(await aboveMaximumResponse.text()).toContain(
            `$${MAX_COMMUNITY_PRICE_PER_MILLION_TOKENS} per 1M tokens`,
        );

        const belowMinimumResponse = await updatePrice(
            MIN_COMMUNITY_PRICE_PER_TOKEN / 10,
        );
        expect(belowMinimumResponse.status).toBe(400);
        expect(await belowMinimumResponse.text()).toContain(
            `${MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS} per 1M tokens`,
        );

        const negativeResponse = await updatePrice(
            -MIN_COMMUNITY_PRICE_PER_TOKEN,
        );
        expect(negativeResponse.status).toBe(400);
    },
);

fixtureTest(
    "rejects an endpoint probe when the upstream responds with a redirect",
    async () => {
        // Use an approved publisher so the request reaches the outbound probe;
        // non-allowlisted accounts are rejected before any fetch occurs.
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: `redir-${crypto.randomUUID().slice(0, 8)}`,
        });

        const enterApi = await createEnterCommunityApi();
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (
                request.url ===
                "https://redirecting.example.com/v1/chat/completions"
            ) {
                // The redirect target never went through base-URL validation,
                // so the probe must not follow it.
                expect(init?.redirect).toBe("manual");
                return new Response(null, {
                    status: 302,
                    headers: { Location: "http://127.0.0.1/admin" },
                });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const testResponse = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints/test", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    api: "chat_completions",
                    url: "https://redirecting.example.com/v1/chat/completions",
                    bearerToken: "Bearer sk_upstream",
                    model: "gpt-test",
                }),
            }),
        );

        expect(testResponse.status).toBe(400);
        expect(await testResponse.text()).toContain("redirect");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    },
);

fixtureTest("rejects unsafe community model names", async () => {
    const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({
        githubId: nextAllowedGithubId(),
        githubUsername: ownerGithubUsername,
    });

    const enterApi = await createEnterCommunityApi();
    for (const name of [
        "inferenceport.ai/gpt-oss-20b",
        "bad name",
        "bad'name",
        "$(bad)",
    ]) {
        const response = await fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    name,
                    title: "Unsafe Name",
                    description: "unsafe model name",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "gpt-oss-20b",
                    bearerToken: "sk_saved_token",
                }),
            }),
        );

        expect(response.status).toBe(400);
    }
});

fixtureTest(
    "rejects proxy registration without an endpoint or with agent-only fields",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });

        const enterApi = await createEnterCommunityApi();
        const authorization = await sessionAuthorization(ownerUserId);
        const register = (body: Record<string, unknown>) =>
            fetchEnterApi(
                enterApi,
                new Request("http://localhost:3000/api/community-endpoints", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authorization,
                    },
                    body: JSON.stringify({
                        name: `bee-${crypto.randomUUID().slice(0, 8)}`,
                        title: "Registration Test",
                        bearerToken: "sk_saved_token",
                        ...body,
                    }),
                }),
            );

        const both = await register({
            api: "chat_completions",
            url: "https://api.example.com/v1/chat/completions",
            agentId: crypto.randomUUID(),
        });
        expect(both.status).toBe(400);

        const neither = await register({});
        expect(neither.status).toBe(400);
    },
);

fixtureTest(
    "publishes endpoint-agent input and output modalities without changing its chat route",
    async () => {
        const ownerUserId = await createTestUser({
            githubUsername: `owner-${crypto.randomUUID().slice(0, 8)}`,
        });
        const modalities: ModelInputModality[] = [
            "text",
            "image",
            "audio",
            "video",
        ];
        const outputModalities: ModelOutputModality[] = [
            ...modalities,
            "3d",
            "embedding",
        ];
        const id = crypto.randomUUID();
        await insertCommunityEndpoints({
            id,
            ownerUserId,
            type: "endpoint_agent",
            name: "multimodal-agent",
            title: "Multimodal agent",
            baseUrl: "https://agent.example.com/v1/chat/completions",
            upstreamModel: "agent",
            visibility: "public",
            inputModalities: modalities,
            outputModalities,
        });
        const entry = (await loadedCommunityModels()).find(
            (entry) => entry.communityEndpoint.id === id,
        );
        expect(entry?.definition).toMatchObject({
            category: "text",
            inputModalities: modalities,
            outputModalities,
        });
        expect(entry?.communityEndpoint).toMatchObject({
            api: "chat_completions",
            baseUrl: "https://agent.example.com/v1/chat/completions",
        });
        expect(entry?.info).toMatchObject({
            agent: true,
            input_modalities: modalities,
            output_modalities: outputModalities,
        });
        for (const path of ["/models", "/v1/models"]) {
            const response = await fetchGen(
                `https://gen.pollinations.ai${path}`,
            );
            expect(response.status).toBe(200);
            type CatalogEntry = {
                name?: string;
                id?: string;
                input_modalities?: string[];
                output_modalities?: string[];
            };
            const body = await response.json<
                CatalogEntry[] | { data: CatalogEntry[] }
            >();
            const models = Array.isArray(body) ? body : body.data;
            expect(
                models.find(
                    (model: { name?: string; id?: string }) =>
                        (model.name ?? model.id) === entry?.id,
                ),
            ).toMatchObject({
                input_modalities: modalities,
                output_modalities: outputModalities,
            });
        }
    },
);

fixtureTest(
    "lists the declared capabilities of the Floret and Polli endpoint agents",
    async () => {
        const ownerUserId = await createTestUser({
            githubUsername: `owner-${crypto.randomUUID().slice(0, 8)}`,
        });
        const suffix = crypto.randomUUID().slice(0, 8);
        const agents = [
            {
                name: `floret-${suffix}`,
                capabilities: [
                    "web_search",
                    "code_execution",
                    "pollinations_models",
                ],
            },
            {
                name: `polli-${suffix}`,
                capabilities: ["tool_calling", "web_search"],
            },
            { name: `plain-${suffix}`, capabilities: undefined },
        ] satisfies {
            name: string;
            capabilities: EndpointAgentCapability[] | undefined;
        }[];
        const ids = agents.map(() => crypto.randomUUID());
        await insertCommunityEndpoints(
            agents.map(({ name, capabilities }, index) => ({
                id: ids[index],
                ownerUserId,
                type: "endpoint_agent" as const,
                name,
                title: name,
                baseUrl: `https://${name}.example.com/v1/chat/completions`,
                upstreamModel: name,
                visibility: "public" as const,
                capabilities,
            })),
        );
        const entries = await loadedCommunityModels();
        const [floret, polli, plain] = ids.map((id) =>
            entries.find((entry) => entry.communityEndpoint.id === id),
        );
        // Media made by tools is linked in the text reply, so declaring traits
        // leaves the text-in/text-out contract untouched.
        for (const entry of [floret, polli, plain]) {
            expect(entry?.info).toMatchObject({
                agent: true,
                input_modalities: ["text"],
                output_modalities: ["text"],
            });
        }
        expect(floret?.info.capabilities).toEqual([
            "web_search",
            "code_execution",
            "pollinations_models",
        ]);
        expect(floret?.definition).toMatchObject({
            search: true,
            codeExecution: true,
        });
        expect(floret?.definition.tools).toBeUndefined();
        expect(polli?.info.capabilities).toEqual([
            "tool_calling",
            "web_search",
        ]);
        expect(polli?.info.tools).toBe(true);
        expect(polli?.definition.codeExecution).toBeUndefined();
        expect(plain?.info.capabilities).toEqual([]);

        const catalog = async (query: string) => {
            const response = await fetchGen(
                `https://gen.pollinations.ai/models?query=${suffix}${query}`,
            );
            expect(response.status).toBe(200);
            return (
                await response.json<
                    { name: string; capabilities: string[] }[]
                >()
            )
                .map(({ name, capabilities }) => ({ name, capabilities }))
                .sort((a, b) => a.name.localeCompare(b.name));
        };
        const [floretId, polliId, plainId] = ids.map(
            (id) =>
                entries.find((entry) => entry.communityEndpoint.id === id)?.id,
        );
        expect(await catalog("")).toEqual(
            [
                { name: floretId, capabilities: agents[0].capabilities },
                { name: plainId, capabilities: [] },
                { name: polliId, capabilities: agents[1].capabilities },
            ].sort((a, b) => String(a.name).localeCompare(String(b.name))),
        );
        const names = async (query: string) =>
            (await catalog(query)).map(({ name }) => name);
        expect(await names("&capabilities=web_search")).toEqual(
            [floretId, polliId].sort(),
        );
        expect(await names("&capabilities=pollinations_models")).toEqual([
            floretId,
        ]);
        expect(await names("&capabilities=tool_calling")).toEqual([polliId]);
    },
);

fixtureTest(
    "accepts another owner's unlisted model as an agent's base model, but not a private one",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = `base-${crypto.randomUUID().slice(0, 8)}`;
        const endpointId = crypto.randomUUID();
        await insertCommunityEndpoints({
            id: endpointId,
            ownerUserId: await createTestUser({
                githubId: nextAllowedGithubId(),
                githubUsername: ownerGithubUsername,
            }),
            visibility: "unlisted",
            name: modelName,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "gpt-4.1-mini",
            bearerTokenCiphertext: await encryptSecret(
                "Bearer sk_saved_token",
                env.BETTER_AUTH_SECRET,
            ),
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const callerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: `agent-${crypto.randomUUID().slice(0, 8)}`,
        });
        const enterEnv = {
            ...env,
            BETTER_AUTH_URL: "https://enter.test",
            GEN_BASE_URL: "https://gen.pollinations.ai",
        };
        const enterApi = await createEnterFrontendApi();
        const authorization = await sessionAuthorization(callerUserId);
        const createAgent = async (name: string) =>
            fetchEnterApi(
                enterApi,
                new Request("https://enter.test/api/account/agents", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authorization,
                    },
                    body: JSON.stringify({
                        name,
                        title: "Agent on an unlisted model",
                        systemPrompt: "Answer briefly.",
                        baseModel: communityModelId(
                            ownerGithubUsername,
                            modelName,
                        ),
                    }),
                }),
                enterEnv,
            );
        const created = await createAgent("unlisted-base");
        expect(created.status, await created.clone().text()).toBe(200);

        await db
            .update(communityEndpointTable)
            .set({ visibility: "private" })
            .where(eq(communityEndpointTable.id, endpointId));
        expect((await createAgent("private-base")).status).toBe(400);
    },
);

fixtureTest("creates, edits, routes, and deletes managed agents", async () => {
    const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const modelName = `model-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({
        githubId: nextAllowedGithubId(),
        githubUsername: ownerGithubUsername,
    });

    const enterEnv = {
        ...env,
        BETTER_AUTH_URL: "https://enter.test",
        GEN_BASE_URL: "https://gen.pollinations.ai",
    };
    const enterApi = await createEnterFrontendApi();
    const authorization = await sessionAuthorization(ownerUserId);
    const promptAgent = {
        systemPrompt: "You are a terse SQL tutor.",
        baseModel: "openai/gpt-5-nano",
        requiredSafetyFeatures: ["sexual"],
        mcpServers: ["pollinations"],
    };
    const createAgentResponse = await fetchEnterApi(
        enterApi,
        new Request("https://enter.test/api/account/agents", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({
                ...promptAgent,
                name: modelName,
                title: "Managed SQL Tutor",
            }),
        }),
        enterEnv,
    );
    expect(createAgentResponse.status).toBe(200);
    const agent = (await createAgentResponse.json()) as {
        id: string;
        systemPrompt: string;
        baseModel: string;
        mcpServers: string[];
    };
    expect(agent).toMatchObject({
        systemPrompt: "You are a terse SQL tutor.",
        baseModel: "openai/gpt-5-nano",
        mcpServers: ["pollinations"],
    });
    expect(agent).not.toHaveProperty("apiKeyId");
    expect(agent).not.toHaveProperty("apiKeyCiphertext");
    expect(agent).not.toHaveProperty("bearerTokenCiphertext");
    expect(agent).toMatchObject({
        name: modelName,
        description: null,
        visibility: "private",
    });
    expect(agent).not.toHaveProperty("baseUrl");
    expect(agent).not.toHaveProperty("upstreamModel");
    const [storedAgent] = await db
        .select()
        .from(communityEndpointTable)
        .where(eq(communityEndpointTable.id, agent.id));
    expect(storedAgent.id).toBe(agent.id);
    expect(storedAgent.baseUrl).toBe(PROMPT_AGENT_BASE_URL_PLACEHOLDER);
    expect(storedAgent.upstreamModel).toBe(agent.id);
    expect(storedAgent.requiredSafetyFeatures).toEqual(["sexual"]);
    expect(JSON.parse(storedAgent.payload)).toEqual({
        systemPrompt: promptAgent.systemPrompt,
        baseModel: promptAgent.baseModel,
        mcpServers: promptAgent.mcpServers,
    });
    const partialUpdateResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({
                systemPrompt: "You are an editable SQL tutor.",
            }),
        }),
        enterEnv,
    );
    expect(partialUpdateResponse.status).toBe(200);
    const updateAgentResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({
                ...promptAgent,
                systemPrompt: "You are an editable SQL tutor.",
                name: modelName,
                title: "Managed SQL Tutor",
                description: "",
                visibility: "public",
            }),
        }),
        enterEnv,
    );
    expect(updateAgentResponse.status).toBe(200);
    await expect(updateAgentResponse.json()).resolves.toMatchObject({
        id: agent.id,
        systemPrompt: "You are an editable SQL tutor.",
        mcpServers: ["pollinations"],
    });
    const [agentAfterPromptUpdate] = await db
        .select()
        .from(communityEndpointTable)
        .where(eq(communityEndpointTable.id, agent.id));
    expect(agentAfterPromptUpdate.requiredSafetyFeatures).toEqual(["sexual"]);
    expect(JSON.parse(agentAfterPromptUpdate.payload)).toEqual({
        baseModel: promptAgent.baseModel,
        mcpServers: promptAgent.mcpServers,
        systemPrompt: "You are an editable SQL tutor.",
    });
    const listResponse = await fetchEnterApi(
        enterApi,
        new Request("https://enter.test/api/account/my-models", {
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(listResponse.status).toBe(200);
    const registration = (
        (await listResponse.json()) as {
            data: {
                id: string;
                modelId: string;
                type: "prompt_agent";
            }[];
        }
    ).data.find((row) => row.id === agent.id);
    expect(registration).toBeDefined();
    if (!registration) throw new Error("Agent listing was not created");
    expect(registration.id).toBe(agent.id);
    expect(registration.type).toBe("prompt_agent");
    expect(registration).not.toHaveProperty("baseUrl");
    expect(registration).not.toHaveProperty("api");
    expect(registration).not.toHaveProperty("url");
    expect(registration).not.toHaveProperty("upstreamModel");
    expect(registration).not.toHaveProperty("modality");
    const paidUpdateResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${registration.id}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    promptTextPrice: 0.00001,
                }),
            },
        ),
        enterEnv,
    );
    expect(paidUpdateResponse.status).toBe(400);
    const fallbackUpdateResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${registration.id}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    fallbacks: ["owner/backup"],
                }),
            },
        ),
        enterEnv,
    );
    expect(fallbackUpdateResponse.status).toBe(400);
    expect(await fallbackUpdateResponse.text()).toContain(
        'Unrecognized key: \\"fallbacks\\"',
    );
    const fallbackCandidatesResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${registration.id}/fallback-candidates`,
            { headers: { Authorization: authorization } },
        ),
        enterEnv,
    );
    expect(fallbackCandidatesResponse.status).toBe(200);
    await expect(fallbackCandidatesResponse.json()).resolves.toEqual({
        data: [],
    });
    const registryEntry = (await loadedCommunityModels()).find(
        (entry) => entry.id === registration.modelId,
    );
    expect(registryEntry?.communityEndpoint).toMatchObject({
        type: "prompt_agent",
        api: "responses",
        baseUrl: communityResponsesUrl(PROMPT_AGENT_BASE_URL_PLACEHOLDER),
        upstreamModel: agent.id,
    });
    // An agent listing carries no upstream credential of its own.
    expect(registryEntry?.communityEndpoint).not.toHaveProperty(
        "bearerTokenCiphertext",
    );
    if (!registryEntry) throw new Error("Agent listing was not registered");
    expect(registryEntry.agentConfig).toEqual({
        baseModel: promptAgent.baseModel,
        mcpServers: ["pollinations"],
    });
    expect(registryEntry.definition.cost).toMatchObject({
        promptTextTokens: 0,
        completionTextTokens: 0,
    });
    expect(registryEntry.definition.requiredSafetyFeatures).toEqual(["sexual"]);
    const gatewayContext = await communityEndpointGatewayContext({
        endpoint: registryEntry.communityEndpoint,
        modelDefinition: registryEntry.definition,
        requestData: { messages: [{ role: "user", content: "hello" }] },
        secret: env.BETTER_AUTH_SECRET,
        portkeyGatewayUrl: env.PORTKEY_GATEWAY_URL,
        userApiKey: "sk_user_key",
        parentRequestId: "caller-request-id",
        parentApiKeyId: "caller-api-key-id",
    });
    const runtimeToken = String(gatewayContext.modelConfig?.authKey);
    expect(runtimeToken).toMatch(/^ag_/);
    await expect(
        verifyAgentRunToken(runtimeToken, env.BETTER_AUTH_SECRET),
    ).resolves.toMatchObject({
        parentApiKeyId: "caller-api-key-id",
        parentRequestId: "caller-request-id",
        managedAgentId: agent.id,
    });
    expect(gatewayContext.modelConfig).toMatchObject({
        model: agent.id,
        responsesEndpoint: communityResponsesUrl(
            PROMPT_AGENT_BASE_URL_PLACEHOLDER,
        ),
    });

    const endpointAgentId = `endpoint-${crypto.randomUUID()}`;
    await insertCommunityEndpoints({
        id: endpointAgentId,
        ownerUserId,
        type: "endpoint_agent",
        name: `endpoint-agent-${crypto.randomUUID().slice(0, 8)}`,
        title: "Endpoint Agent",
        baseUrl: "https://agent.example.com/v1",
        upstreamModel: "endpoint-agent",
        visibility: "private",
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    const updateEndpointAgentResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${endpointAgentId}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    api: "responses",
                    url: "https://updated-agent.example.com/v1/responses",
                    upstreamModel: "updated-endpoint-agent",
                    perUserRpm: 7,
                    inputModalities: ["text", "image"],
                    outputModalities: ["text", "3d"],
                    requiredSafetyFeatures: ["violence"],
                }),
            },
        ),
        enterEnv,
    );
    expect(updateEndpointAgentResponse.status).toBe(200);
    const endpointAgentResponse = await updateEndpointAgentResponse.json();
    expect(endpointAgentResponse).toMatchObject({
        id: endpointAgentId,
        type: "endpoint_agent",
        api: "responses",
        url: "https://updated-agent.example.com/v1/responses",
        upstreamModel: "updated-endpoint-agent",
        perUserRpm: 7,
        inputModalities: ["text", "image"],
        outputModalities: ["text", "3d"],
        requiredSafetyFeatures: ["violence"],
    });
    expect(endpointAgentResponse).not.toHaveProperty("agentId");
    expect(endpointAgentResponse).not.toHaveProperty("modality");
    const invalidEndpointAgentUpdateResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${endpointAgentId}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({
                    bearerToken: "not-supported",
                }),
            },
        ),
        enterEnv,
    );
    expect(invalidEndpointAgentUpdateResponse.status).toBe(400);
    await resetGenerationModelRegistryCache(env);
    const endpointAgentRegistryEntry = (await loadedCommunityModels()).find(
        (entry) => entry.communityEndpoint.id === endpointAgentId,
    );
    expect(endpointAgentRegistryEntry?.communityEndpoint).toMatchObject({
        type: "endpoint_agent",
        api: "responses",
        baseUrl: "https://updated-agent.example.com/v1/responses",
        upstreamModel: "updated-endpoint-agent",
        perUserRpm: 7,
        requiredSafetyFeatures: ["violence"],
    });
    expect(endpointAgentRegistryEntry?.info).toMatchObject({
        input_modalities: ["text", "image"],
        output_modalities: ["text", "3d"],
    });
    expect(
        endpointAgentRegistryEntry?.definition.requiredSafetyFeatures,
    ).toEqual(["violence"]);
    expect(endpointAgentRegistryEntry?.communityEndpoint).not.toHaveProperty(
        "bearerTokenCiphertext",
    );

    const [modelsResponse, openaiModelsResponse] = await Promise.all([
        fetchGen("https://gen.pollinations.ai/models"),
        fetchGen("https://gen.pollinations.ai/v1/models"),
    ]);
    const models = (await modelsResponse.json()) as {
        name: string;
        community?: boolean;
        agent?: boolean;
        base_model?: string;
        mcp_servers?: string[];
        pricing?: Record<string, string>;
        capabilities?: string[];
        input_modalities?: string[];
        output_modalities?: string[];
        supported_endpoints?: string[];
    }[];
    const openaiModels = (await openaiModelsResponse.json()) as {
        data: {
            id: string;
            agent?: boolean;
            base_model?: string;
            mcp_servers?: string[];
            pricing?: Record<string, string>;
            capabilities?: string[];
            input_modalities?: string[];
            output_modalities?: string[];
            tools?: boolean;
            reasoning?: boolean;
            context_length?: number;
            tags?: { name: string }[];
            supported_endpoints?: string[];
        }[];
    };
    const baseModelInfo = models.find(
        (model) => model.name === promptAgent.baseModel,
    );
    const agentModelInfo = models.find(
        (model) => model.name === registration.modelId,
    );
    expect(baseModelInfo).toBeDefined();
    const agentCapabilities = [
        ...new Set([
            ...(baseModelInfo?.capabilities ?? []),
            "pollinations_models",
        ]),
    ];
    expect(agentModelInfo).toMatchObject({
        community: true,
        agent: true,
        base_model: promptAgent.baseModel,
        mcp_servers: promptAgent.mcpServers,
        pricing: baseModelInfo?.pricing,
        capabilities: agentCapabilities,
        input_modalities: baseModelInfo?.input_modalities,
        output_modalities: ["text"],
        supported_endpoints: expect.arrayContaining(["/v1/responses"]),
    });
    const openaiBaseModel = openaiModels.data.find(
        (model) => model.id === promptAgent.baseModel,
    );
    const openaiAgentModel = openaiModels.data.find(
        (model) => model.id === registration.modelId,
    );
    expect(openaiBaseModel).toBeDefined();
    expect(openaiAgentModel).toMatchObject({
        agent: true,
        tags: [{ name: "text" }, { name: "community" }, { name: "agent" }],
        base_model: promptAgent.baseModel,
        mcp_servers: promptAgent.mcpServers,
        pricing: baseModelInfo?.pricing,
        capabilities: agentCapabilities,
        input_modalities: openaiBaseModel?.input_modalities,
        output_modalities: ["text"],
        tools: openaiBaseModel?.tools,
        context_length: openaiBaseModel?.context_length,
        supported_endpoints: expect.arrayContaining(["/v1/responses"]),
    });

    const deleteRegisteredAgentResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "DELETE",
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(deleteRegisteredAgentResponse.status).toBe(200);
    await expect(
        db
            .select()
            .from(communityEndpointTable)
            .where(eq(communityEndpointTable.id, agent.id)),
    ).resolves.toEqual([]);
});

fixtureTest("creates, updates, lists, and deletes code agents", async () => {
    const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({
        githubId: COMMUNITY_ENDPOINT_DENIED_TEST_GITHUB_ID,
        githubUsername: ownerGithubUsername,
    });

    const enterApi = await createEnterFrontendApi();
    const authorization = await sessionAuthorization(ownerUserId);
    let commit = "a".repeat(40);
    let repositoryDescription: string | null = "Example code agents";
    let source = `export default async ({ request, pollinations, mcp }) => {
        const input = await request.json();
        await mcp("pollinations", "listModels", {});
        return pollinations("/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "openai-fast", input: input.input })
        });
    };`;
    const deploymentFetch = vi.fn(
        async (input: RequestInfo | URL, _init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith("/repos/example/agents")) {
                return Response.json({
                    name: "agents",
                    full_name: "example/agents",
                    description: repositoryDescription,
                    private: false,
                });
            }
            if (url.endsWith("/repos/example/agents/commits/HEAD")) {
                return Response.json({ sha: commit });
            }
            if (
                url ===
                `https://raw.githubusercontent.com/example/agents/${commit}/agent.ts`
            ) {
                return new Response(source);
            }
            return Response.json({ success: true });
        },
    );
    vi.stubGlobal("fetch", deploymentFetch);
    const enterEnv = {
        ...env,
        BETTER_AUTH_URL: "https://enter.test",
        GEN_BASE_URL: "https://gen.pollinations.ai",
        CODE_AGENT_DEPLOY_API_TOKEN: "test-deploy-token",
        CODE_AGENT_DISPATCH_NAMESPACE: "code-agents-test",
    };
    const createResponse = await fetchEnterApi(
        enterApi,
        new Request("https://enter.test/api/account/agents", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({
                type: "code_agent",
                repository: "https://github.com/example/agents.git",
                description: "",
            }),
        }),
        enterEnv,
    );
    expect(createResponse.status).toBe(200);
    const agent = (await createResponse.json()) as {
        id: string;
        type: string;
        repository: string;
        deployedCommitSha: string;
    };
    expect(agent).toMatchObject({
        type: "code_agent",
        name: "agents",
        title: "agents",
        description: "Example code agents",
        repository: "https://github.com/example/agents",
        deployedCommitSha: commit,
        visibility: "private",
    });
    expect(deploymentFetch).toHaveBeenCalledTimes(4);

    const [stored] = await db
        .select()
        .from(communityEndpointTable)
        .where(eq(communityEndpointTable.id, agent.id));
    expect(stored).toMatchObject({
        type: "code_agent",
        baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
        upstreamModel: agent.id,
    });
    expect(JSON.parse(stored.payload)).toEqual({
        repository: "https://github.com/example/agents",
        deployedCommitSha: commit,
    });

    const registryEntry = (await loadedCommunityModels()).find(
        (entry) => entry.communityEndpoint.id === agent.id,
    );
    expect(registryEntry?.communityEndpoint).toMatchObject({
        type: "code_agent",
        api: "responses",
        baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
        upstreamModel: agent.id,
    });
    expect(registryEntry?.info.agent).toBe(true);
    expect(registryEntry?.definition.brandUrl).toBe(
        "https://github.com/example/agents",
    );
    if (!registryEntry) throw new Error("Code agent was not registered");
    const gatewayContext = await communityEndpointGatewayContext({
        endpoint: registryEntry.communityEndpoint,
        modelDefinition: registryEntry.definition,
        requestData: { messages: [{ role: "user", content: "hello" }] },
        secret: env.BETTER_AUTH_SECRET,
        portkeyGatewayUrl: env.PORTKEY_GATEWAY_URL,
        userApiKey: "sk_user_key",
        parentRequestId: "caller-request-id",
        parentApiKeyId: "caller-api-key-id",
    });
    await expect(
        verifyAgentRunToken(
            String(gatewayContext.modelConfig?.authKey),
            env.BETTER_AUTH_SECRET,
        ),
    ).resolves.toMatchObject({
        parentApiKeyId: "caller-api-key-id",
        parentRequestId: "caller-request-id",
        managedAgentId: agent.id,
    });

    for (const [method, path] of [
        ["PATCH", `/api/account/agents/${agent.id}`],
        ["POST", `/api/account/my-models/${agent.id}/update`],
    ]) {
        for (const body of [
            { name: "renamed-agent" },
            { title: "Updated Code Agent" },
            { description: "Locally edited description" },
        ]) {
            const updateResponse = await fetchEnterApi(
                enterApi,
                new Request(`https://enter.test${path}`, {
                    method,
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authorization,
                    },
                    body: JSON.stringify(body),
                }),
                enterEnv,
            );
            expect(updateResponse.status).toBe(400);
        }

        for (const body of [
            { description: "" },
            { requiredSafetyFeatures: ["violence"] },
            { visibility: "private" },
        ]) {
            const updateResponse = await fetchEnterApi(
                enterApi,
                new Request(`https://enter.test${path}`, {
                    method,
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authorization,
                    },
                    body: JSON.stringify(body),
                }),
                enterEnv,
            );
            expect(updateResponse.status).toBe(200);
            await expect(updateResponse.json()).resolves.toMatchObject({
                id: agent.id,
                name: stored.name,
                title: stored.title,
                description: stored.description,
                visibility: "private",
                ...(body.requiredSafetyFeatures && {
                    requiredSafetyFeatures: body.requiredSafetyFeatures,
                }),
            });
            const [updated] = await db
                .select()
                .from(communityEndpointTable)
                .where(eq(communityEndpointTable.id, agent.id));
            expect(updated).toMatchObject({
                name: stored.name,
                title: stored.title,
                description: stored.description,
                payload: stored.payload,
                baseUrl: stored.baseUrl,
                upstreamModel: stored.upstreamModel,
                visibility: "private",
            });
        }
    }
    const hideResponse = await fetchEnterApi(
        enterApi,
        new Request(
            `https://enter.test/api/account/my-models/${agent.id}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: authorization,
                },
                body: JSON.stringify({ hidden: true, description: "" }),
            },
        ),
        enterEnv,
    );
    expect(hideResponse.status).toBe(400);
    const noOpResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: "{}",
        }),
        enterEnv,
    );
    expect(noOpResponse.status).toBe(200);
    const [afterNoOp] = await db
        .select()
        .from(communityEndpointTable)
        .where(eq(communityEndpointTable.id, agent.id));
    expect(afterNoOp).toMatchObject({
        name: stored.name,
        title: stored.title,
        description: stored.description,
        payload: stored.payload,
        requiredSafetyFeatures: ["violence"],
    });
    expect(deploymentFetch).toHaveBeenCalledTimes(4);

    const publishResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({ visibility: "public" }),
        }),
        enterEnv,
    );
    expect(publishResponse.status).toBe(403);

    commit = "b".repeat(40);
    repositoryDescription = "Updated on GitHub";
    source = "export default async () => new Response('updated');";
    // Sync refuses agents written in the last 30 seconds.
    const allowSync = () =>
        db
            .update(communityEndpointTable)
            .set({ updatedAt: new Date(Date.now() - 60_000) })
            .where(eq(communityEndpointTable.id, agent.id));
    await allowSync();
    const syncResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}/sync`, {
            method: "POST",
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(syncResponse.status, await syncResponse.clone().text()).toBe(200);
    await expect(syncResponse.json()).resolves.toEqual({
        updated: true,
        deployedCommitSha: commit,
    });
    expect(deploymentFetch).toHaveBeenCalledTimes(8);

    await allowSync();
    const unchangedSyncResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}/sync`, {
            method: "POST",
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(unchangedSyncResponse.status).toBe(200);
    await expect(unchangedSyncResponse.json()).resolves.toEqual({
        updated: true,
        deployedCommitSha: commit,
    });
    expect(deploymentFetch).toHaveBeenCalledTimes(12);
    expect(deploymentFetch.mock.calls[11][1]?.method).toBe("PUT");

    const listResponse = await fetchEnterApi(
        enterApi,
        new Request("https://enter.test/api/account/agents", {
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(listResponse.status).toBe(200);
    await expect(listResponse.json()).resolves.toMatchObject({
        data: [
            expect.objectContaining({
                id: agent.id,
                type: "code_agent",
                repository: "https://github.com/example/agents",
                deployedCommitSha: commit,
                description: "Updated on GitHub",
            }),
        ],
    });

    const deleteResponse = await fetchEnterApi(
        enterApi,
        new Request(`https://enter.test/api/account/agents/${agent.id}`, {
            method: "DELETE",
            headers: { Authorization: authorization },
        }),
        enterEnv,
    );
    expect(deleteResponse.status).toBe(200);
    expect(deploymentFetch).toHaveBeenCalledTimes(13);
    expect(deploymentFetch.mock.calls[12][1]?.method).toBe("DELETE");

    repositoryDescription = null;
    const createWithoutDescriptionResponse = await fetchEnterApi(
        enterApi,
        new Request("https://enter.test/api/account/agents", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: authorization,
            },
            body: JSON.stringify({
                type: "code_agent",
                repository: "https://github.com/example/agents",
            }),
        }),
        enterEnv,
    );
    expect(createWithoutDescriptionResponse.status).toBe(200);
    await expect(
        createWithoutDescriptionResponse.json(),
    ).resolves.toMatchObject({
        type: "code_agent",
        name: "agents",
        description: null,
        repository: "https://github.com/example/agents",
        deployedCommitSha: commit,
    });
});

fixtureTest("validates community fallback targets on write", async () => {
    const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({
        githubId: nextAllowedGithubId(),
        githubUsername: ownerGithubUsername,
    });
    const otherOwnerGithubUsername = `other-${crypto.randomUUID().slice(0, 8)}`;
    const otherOwnerUserId = await createTestUser({
        githubId: nextAllowedGithubId(),
        githubUsername: otherOwnerGithubUsername,
    });

    const bearerTokenCiphertext = await encryptSecret(
        "sk_saved_token",
        env.BETTER_AUTH_SECRET,
    );
    const targetNames = {
        cheap: `cheap-${crypto.randomUUID().slice(0, 8)}`,
        priv: `private-${crypto.randomUUID().slice(0, 8)}`,
        otherPrivate: `other-private-${crypto.randomUUID().slice(0, 8)}`,
        otherDisabled: `other-disabled-${crypto.randomUUID().slice(0, 8)}`,
        disabled: `disabled-${crypto.randomUUID().slice(0, 8)}`,
        delegating: `delegating-${crypto.randomUUID().slice(0, 8)}`,
        image: `image-${crypto.randomUUID().slice(0, 8)}`,
        pricey: `pricey-${crypto.randomUUID().slice(0, 8)}`,
    };
    for (const target of [
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: targetNames.cheap,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "cheap-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.1 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: otherOwnerUserId,
            visibility: "private",
            name: targetNames.otherPrivate,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "other-private-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0,
            completionTextPrice: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: otherOwnerUserId,
            visibility: "public",
            name: targetNames.otherDisabled,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "other-disabled-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0,
            completionTextPrice: 0,
            hiddenAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: targetNames.disabled,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "disabled-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0,
            completionTextPrice: 0,
            hiddenAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "private",
            name: targetNames.priv,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "private-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0,
            completionTextPrice: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: targetNames.delegating,
            type: "endpoint_agent",
            baseUrl: "https://agent.example.com/v1",
            upstreamModel: "delegating-upstream",
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: targetNames.image,
            modality: "image",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "image-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0,
            completionTextPrice: 0,
            completionImagePrice: 0.01,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: targetNames.pricey,
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "pricey-upstream",
            bearerTokenCiphertext,
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.5 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    ] satisfies CommunityEndpointFixture[]) {
        await insertCommunityEndpoints(target);
    }

    const enterApi = await createEnterCommunityApi();
    const primaryName = `primary-${crypto.randomUUID().slice(0, 8)}`;
    const createWithFallback = async (name: string, ...fallbacks: string[]) =>
        fetchEnterApi(
            enterApi,
            new Request("http://localhost:3000/api/community-endpoints", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    name,
                    title: "Primary",
                    api: "chat_completions",
                    url: "https://api.example.com/v1/chat/completions",
                    upstreamModel: "primary-upstream",
                    bearerToken: "sk_saved_token",
                    visibility: "public",
                    promptTextPrice: 0.2 / 1_000_000,
                    completionTextPrice: 0.2 / 1_000_000,
                    fallbacks,
                }),
            }),
        );

    const selfReference = await createWithFallback(
        primaryName,
        communityModelId(ownerGithubUsername, primaryName),
    );
    expect(selfReference.status).toBe(400);
    expect(await selfReference.text()).toContain(
        "Fallback target cannot be the model itself",
    );

    const missing = await createWithFallback(
        primaryName,
        communityModelId(ownerGithubUsername, "does-not-exist"),
    );
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("does not exist");

    const privateTarget = await createWithFallback(
        `${primaryName}-private`,
        communityModelId(ownerGithubUsername, targetNames.priv),
    );
    expect(privateTarget.status).toBe(200);
    await expect(privateTarget.json()).resolves.toMatchObject({
        fallbacks: [communityModelId(ownerGithubUsername, targetNames.priv)],
    });

    const otherPrivateTarget = await createWithFallback(
        `${primaryName}-other-private`,
        communityModelId(otherOwnerGithubUsername, targetNames.otherPrivate),
    );
    expect(otherPrivateTarget.status).toBe(400);
    expect(await otherPrivateTarget.text()).toContain("does not exist");

    const otherDisabledTarget = await createWithFallback(
        `${primaryName}-other-disabled`,
        communityModelId(otherOwnerGithubUsername, targetNames.otherDisabled),
    );
    expect(otherDisabledTarget.status).toBe(200);

    const disabledTarget = await createWithFallback(
        `${primaryName}-disabled`,
        communityModelId(ownerGithubUsername, targetNames.disabled),
    );
    expect(disabledTarget.status).toBe(200);

    const delegatingTarget = await createWithFallback(
        `${primaryName}-delegating`,
        communityModelId(ownerGithubUsername, targetNames.delegating),
    );
    expect(delegatingTarget.status).toBe(400);
    expect(await delegatingTarget.text()).toContain(
        "cannot delegate generation",
    );

    const wrongModality = await createWithFallback(
        `${primaryName}-modality`,
        communityModelId(ownerGithubUsername, targetNames.image),
    );
    expect(wrongModality.status).toBe(400);
    expect(await wrongModality.text()).toContain("is a image model, not text");

    const overPriced = await createWithFallback(
        `${primaryName}-price`,
        communityModelId(ownerGithubUsername, targetNames.pricey),
    );
    expect(overPriced.status).toBe(400);
    const overPricedMessage = await overPriced.text();
    expect(overPricedMessage).toContain("completionTextPrice");
    expect(overPricedMessage).toContain("exceeds this model's");
    // Only the offending field is named — promptTextPrice is within budget.
    expect(overPricedMessage).not.toContain("promptTextPrice");

    const cheapModelId = communityModelId(
        ownerGithubUsername,
        targetNames.cheap,
    );
    const accepted = await createWithFallback(primaryName, cheapModelId);
    expect(accepted.status).toBe(200);
    const created = (await accepted.json()) as {
        id: string;
        modelId: string;
        fallbacks: string[];
    };
    expect(created.fallbacks).toEqual([cheapModelId]);
    await maturePendingCommunityEndpoint(created.id);

    // One bad id fails the whole list, so a partial order is never stored.
    const partiallyBad = await createWithFallback(
        `${primaryName}-partial`,
        cheapModelId,
        communityModelId(ownerGithubUsername, "does-not-exist"),
    );
    expect(partiallyBad.status).toBe(400);
    expect(await partiallyBad.text()).toContain("does not exist");

    const duplicated = await createWithFallback(
        `${primaryName}-dup`,
        cheapModelId,
        cheapModelId,
    );
    expect(duplicated.status).toBe(400);
    expect(await duplicated.text()).toContain("listed more than once");

    // The dashboard's dropdown is built from this list, so anything it offers
    // must be acceptable to the update endpoint above — same rule, one function.
    const candidates = await fetchEnterApi(
        enterApi,
        new Request(
            `http://localhost:3000/api/community-endpoints/${created.id}/fallback-candidates`,
            {
                headers: {
                    Authorization: await sessionAuthorization(ownerUserId),
                },
            },
        ),
    );
    expect(candidates.status).toBe(200);
    const { data: eligible } = (await candidates.json()) as { data: string[] };
    expect(eligible).toContain(cheapModelId);
    expect(eligible).toContain(
        communityModelId(ownerGithubUsername, targetNames.priv),
    );
    expect(eligible).toContain(
        communityModelId(ownerGithubUsername, targetNames.disabled),
    );
    // Never itself, and never a target the write path would reject.
    expect(eligible).not.toContain(created.modelId);
    for (const rejected of [
        targetNames.image,
        targetNames.pricey,
        targetNames.delegating,
    ]) {
        expect(eligible).not.toContain(
            communityModelId(ownerGithubUsername, rejected),
        );
    }

    // An empty array clears the stored targets.
    const cleared = await fetchEnterApi(
        enterApi,
        new Request(
            `http://localhost:3000/api/community-endpoints/${created.id}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: await sessionAuthorization(ownerUserId),
                },
                body: JSON.stringify({
                    fallbacks: [],
                }),
            },
        ),
    );
    expect(cleared.status).toBe(200);
    await expect(cleared.json()).resolves.toMatchObject({
        fallbacks: [],
    });
});

fixtureTest(
    "links community fallback targets in the generation registry",
    async () => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const bearerTokenCiphertext = await encryptSecret(
            "sk_saved_token",
            env.BETTER_AUTH_SECRET,
        );
        const suffix = crypto.randomUUID().slice(0, 8);
        const name = (label: string) => `${label}-${suffix}`;
        const id = (label: string) =>
            communityModelId(ownerGithubUsername, name(label));
        const endpoint = (
            label: string,
            values: Partial<CommunityEndpointFixture>,
        ): CommunityEndpointFixture => ({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public" as const,
            name: name(label),
            baseUrl: "https://api.example.com/v1",
            upstreamModel: `${label}-upstream`,
            bearerTokenCiphertext,
            promptTextPrice: 0.2 / 1_000_000,
            completionTextPrice: 0.2 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...values,
        });

        // Inserted one at a time: D1 caps the bound variables per statement.
        for (const row of [
            endpoint("valid-primary", {
                fallbacks: [id("valid-target")],
            }),
            endpoint("valid-target", {
                promptTextPrice: 0.1 / 1_000_000,
                completionTextPrice: 0.1 / 1_000_000,
            }),
            endpoint("disabled-primary", {
                fallbacks: [id("disabled-target")],
            }),
            endpoint("disabled-target", {
                hiddenAt: new Date(),
                hiddenReason: "repeated upstream 500s",
            }),
            endpoint("deleted-primary", {
                fallbacks: [
                    communityModelId(ownerGithubUsername, "never-existed"),
                ],
            }),
            endpoint("repriced-primary", {
                fallbacks: [id("repriced-target")],
            }),
            // Priced above its primary since the fallback was configured.
            endpoint("repriced-target", {
                completionTextPrice: 0.5 / 1_000_000,
            }),
            endpoint("delegating-primary", {
                fallbacks: [id("delegating-target")],
            }),
            endpoint("delegating-target", {
                type: "endpoint_agent",
            }),
            endpoint("second-target", {
                promptTextPrice: 0.1 / 1_000_000,
                completionTextPrice: 0.1 / 1_000_000,
            }),
            endpoint("third-target", {
                promptTextPrice: 0.1 / 1_000_000,
                completionTextPrice: 0.1 / 1_000_000,
            }),
            endpoint("fourth-target", {
                promptTextPrice: 0.1 / 1_000_000,
                completionTextPrice: 0.1 / 1_000_000,
            }),
            endpoint("multi-primary", {
                fallbacks: [id("valid-target"), id("second-target")],
                // Its own targets declare fallbacks too; none of them may leak
                // into this model's routing.
            }),
            endpoint("greedy-primary", {
                fallbacks: [
                    id("valid-target"),
                    id("second-target"),
                    id("third-target"),
                    id("fourth-target"),
                ],
            }),
            endpoint("gappy-primary", {
                fallbacks: [
                    id("valid-target"),
                    communityModelId(ownerGithubUsername, "never-existed"),
                    id("second-target"),
                ],
            }),
            endpoint("image-primary", {
                modality: "image",
                imagePricing: "request",
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionImagePrice: 0.02,
                fallbacks: [id("image-target")],
            }),
            endpoint("image-target", {
                modality: "image",
                imagePricing: "request",
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionImagePrice: 0.01,
            }),
            endpoint("image-request-primary", {
                modality: "image",
                imagePricing: "request",
                promptTextPrice: 0,
                completionTextPrice: 0,
                // 0.02 credits per generated image.
                completionImagePrice: 0.02,
                fallbacks: [id("image-tokens-target")],
            }),
            // Switched itself to token pricing after being picked as a target:
            // the same column now means USD per token (0.00005 = the 50
            // USD/1M cap), so the raw numbers are no longer comparable and
            // a 1568-token image would bill 0.0784 against a 0.02 quote.
            endpoint("image-tokens-target", {
                modality: "image",
                imagePricing: "tokens",
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionImagePrice: 0.00005,
            }),
        ]) {
            await insertCommunityEndpoints(row);
        }

        await resetGenerationModelRegistryCache(env);
        const registry = await getGenerationModelRegistry(env);

        const fallbackIds = (model: string) =>
            registry.resolve(model)?.fallbackEntries?.map((e) => e.id);

        expect(fallbackIds(id("valid-primary"))).toEqual([id("valid-target")]);
        expect(fallbackIds(id("disabled-primary"))).toEqual([
            id("disabled-target"),
        ]);
        expect(fallbackIds(id("deleted-primary"))).toBeUndefined();
        expect(fallbackIds(id("repriced-primary"))).toBeUndefined();
        expect(fallbackIds(id("delegating-primary"))).toBeUndefined();

        // Same image pricing mode on both sides: the price columns mean the
        // same thing, so the link stands.
        expect(fallbackIds(id("image-primary"))).toEqual([id("image-target")]);
        // Different modes: comparing per-image against per-token prices is
        // meaningless, so the link is dropped rather than billed across units.
        expect(fallbackIds(id("image-request-primary"))).toBeUndefined();
        // The declared list is kept in order, and only what this owner
        // declared: a target's own list is never appended.
        expect(fallbackIds(id("multi-primary"))).toEqual([
            id("valid-target"),
            id("second-target"),
        ]);
        // Over the cap: the extras are dropped rather than the request
        // spending an unbounded number of upstream timeouts.
        expect(fallbackIds(id("greedy-primary"))).toEqual([
            id("valid-target"),
            id("second-target"),
            id("third-target"),
        ]);
        // A dead id in the middle is skipped, keeping the survivors' order.
        expect(fallbackIds(id("gappy-primary"))).toEqual([
            id("valid-target"),
            id("second-target"),
        ]);
    },
);

fixtureTest(
    "uses the served model's transform for a registry fallback",
    async ({ paidApiKey }) => {
        const suffix = crypto.randomUUID().slice(0, 8);
        const ownerGithubUsername = `transform-owner-${suffix}`;
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        const fallbackModelId = communityModelId(
            ownerGithubUsername,
            `plain-${suffix}`,
        );

        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: `plain-${suffix}`,
            baseUrl: "https://plain.example.com/v1",
            upstreamModel: "plain-upstream",
            bearerTokenCiphertext: await encryptSecret(
                "sk_plain_token",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.1 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const source = getRegistryModelDefinition("qwen/qwen3-coder-next");
        const previousFallbacks = source.fallbacks;
        try {
            source.fallbacks = [fallbackModelId];
            await resetGenerationModelRegistryCache(env);

            const messageRoles: string[][] = [];
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input, init) => {
                    const request = new Request(input, init);
                    if (isChatCompletionsRequest(request)) {
                        const body = (await request.json()) as {
                            messages: { role: string }[];
                        };
                        messageRoles.push(
                            body.messages.map((message) => message.role),
                        );
                        if (
                            request.url !==
                            "https://plain.example.com/v1/chat/completions"
                        ) {
                            return Response.json(
                                { error: { message: "rate limited" } },
                                { status: 429 },
                            );
                        }
                        return Response.json({
                            id: "chatcmpl_fallback_transform",
                            object: "chat.completion",
                            choices: [
                                {
                                    index: 0,
                                    message: {
                                        role: "assistant",
                                        content: "ok",
                                    },
                                    finish_reason: "stop",
                                },
                            ],
                            usage: {
                                prompt_tokens: 1,
                                completion_tokens: 1,
                                total_tokens: 2,
                            },
                        });
                    }
                    if (isBillingFetch(request)) {
                        return Response.json({ data: [] });
                    }
                    throw new Error(`Unexpected fetch: ${request.url}`);
                }),
            );

            const response = await fetchGen(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${paidApiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "qwen3-coder-next",
                        messages: [{ role: "user", content: "hello" }],
                    }),
                }),
            );

            expect(response.status).toBe(200);
            expect(response.headers.get("x-model-used")).toBe(fallbackModelId);
            expect(messageRoles).toEqual([["system", "user"], ["user"]]);
        } finally {
            source.fallbacks = previousFallbacks;
            await resetGenerationModelRegistryCache(env);
        }
    },
);

it("skips a publisher's fallback unless the key may use that model", async () => {
    const { primaryModelId, fallbackModelId } =
        await createCommunityFallbackPair({
            prefix: "permissions",
        });
    const resolve = (allowed: string[]) =>
        resolveModelDefinition(
            primaryModelId,
            "generate.text",
            env,
            undefined,
            undefined,
            (entry) => allowed.includes(entry.id),
        );
    expect((await resolve([primaryModelId])).fallbackEntries).toBeUndefined();
    const both = await resolve([primaryModelId, fallbackModelId]);
    expect(both.fallbackEntries?.map(({ id }) => id)).toEqual([
        fallbackModelId,
    ]);
    // The target belongs to another publisher. Unlisting it removes it from
    // that publisher's fallbacks, although callers may still name it.
    const target = both.fallbackEntries?.[0].communityEndpoint;
    if (!target) throw new Error("Missing fallback");
    await db
        .update(communityEndpointTable)
        .set({ visibility: "unlisted" })
        .where(eq(communityEndpointTable.id, target.id));
    await resetGenerationModelRegistryCache(env);
    expect(
        (await resolve([primaryModelId, fallbackModelId])).fallbackEntries,
    ).toBeUndefined();
});

fixtureTest(
    "serves a failed community model from its fallback and bills the fallback",
    async ({ apiKey }) => {
        const {
            primaryModelId,
            fallbackModelId,
            primaryHost,
            fallbackHost,
            primaryUpstreamModel,
            fallbackUpstreamModel,
            primaryToken,
            fallbackToken,
        } = await createCommunityFallbackPair({
            prefix: "text-success",
            fallbackPerUserRpm: 1,
        });

        // Read inside the mock: request bodies cannot cross isolates.
        const gatewayCalls: {
            url: string;
            bearerToken: string | null;
            upstreamModel: string;
        }[] = [];
        const ingestedEvents: Record<string, unknown>[] = [];
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (isChatCompletionsRequest(request)) {
                const body = (await request.json()) as { model: string };
                gatewayCalls.push({
                    url: request.url,
                    bearerToken: request.headers.get("authorization"),
                    upstreamModel: body.model,
                });
                // The primary is rate limited — the failure the fallback exists
                // for.
                if (request.url === communityChatCompletionsUrl(primaryHost)) {
                    return Response.json(
                        { error: { message: "rate limited" } },
                        { status: 429 },
                    );
                }
                return Response.json({
                    id: "chatcmpl_fallback",
                    object: "chat.completion",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                });
            }
            if (isBillingFetch(request)) {
                if (new URL(request.url).pathname === "/v0/events") {
                    ingestedEvents.push(
                        ...parseIngestedEvents(await request.text()),
                    );
                }
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const request = (content: string) =>
            fetchGen(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: primaryModelId,
                        messages: [{ role: "user", content }],
                    }),
                }),
            );

        const response = await request("hello-first");

        expect(response.status).toBe(200);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[1]",
        );
        // The served model, not the requested one, is reported as used.
        expect(response.headers.get("x-model-used")).toBe(fallbackModelId);

        // Each endpoint is called once, in the order the owner declared, and
        // each attempt carries only its own endpoint's credential.
        expect(gatewayCalls).toEqual([
            {
                url: communityChatCompletionsUrl(primaryHost),
                bearerToken: `Bearer ${primaryToken}`,
                upstreamModel: primaryUpstreamModel,
            },
            {
                url: communityChatCompletionsUrl(fallbackHost),
                bearerToken: `Bearer ${fallbackToken}`,
                upstreamModel: fallbackUpstreamModel,
            },
        ]);

        // Two rows for the one request: the primary's failure, unbilled, and the
        // model that served. Without the first, a model rescued on every request
        // reads as healthy. The 429 is recorded as the 502 the caller would have
        // seen, so it counts as a server error rather than the caller's fault.
        await vi.waitFor(() => expect(ingestedEvents).toHaveLength(2));
        expect(
            ingestedEvents.map((event) => [
                event.modelUsed,
                event.responseStatus,
                event.isBilledUsage,
            ]),
        ).toContainEqual([primaryModelId, 502, false]);
        expect(
            ingestedEvents.map((event) => [
                event.modelUsed,
                event.responseStatus,
                event.isBilledUsage,
            ]),
        ).toContainEqual([fallbackModelId, 200, true]);
        // Both rows belong to the same request, so the pair can be joined.
        expect(
            new Set(ingestedEvents.map((event) => event.requestId)).size,
        ).toBe(1);

        const limitedResponse = await request("hello-second");
        expect(limitedResponse.status).toBe(429);
        expect(limitedResponse.headers.get("Retry-After")).toBeTruthy();
        await expect(limitedResponse.json()).resolves.toMatchObject({
            error: { code: "community_model_rate_limit" },
        });
        // The primary was attempted again, but its limited fallback was not.
        expect(gatewayCalls).toHaveLength(3);
        expect(gatewayCalls[2]?.url).toBe(
            communityChatCompletionsUrl(primaryHost),
        );
    },
);

fixtureTest(
    "a public model rescued by its owner's private fallback keeps the rescue in public stats, unnamed",
    async ({ apiKey }) => {
        const { primaryModelId, fallbackModelId, primaryHost } =
            await createCommunityFallbackPair({
                prefix: "private-rescue",
                privateFallback: true,
            });
        const ingestedEvents: Record<string, unknown>[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (isChatCompletionsRequest(request)) {
                    if (
                        request.url === communityChatCompletionsUrl(primaryHost)
                    ) {
                        return Response.json(
                            { error: { message: "rate limited" } },
                            { status: 429 },
                        );
                    }
                    return Response.json({
                        id: "chatcmpl_private_fallback",
                        object: "chat.completion",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 3,
                            total_tokens: 5,
                        },
                    });
                }
                if (isBillingFetch(request)) {
                    if (new URL(request.url).pathname === "/v0/events") {
                        ingestedEvents.push(
                            ...parseIngestedEvents(await request.text()),
                        );
                    }
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: primaryModelId,
                    messages: [{ role: "user", content: "hello" }],
                }),
            }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(fallbackModelId);

        // Neither row is dropped from the public model's totals; only the
        // private route is marked, so public pipes count it without its name.
        await vi.waitFor(() => expect(ingestedEvents).toHaveLength(2));
        expect(
            ingestedEvents.map((event) => [
                event.modelUsed,
                event.privateModel,
                event.privateRoute,
            ]),
        ).toEqual(
            expect.arrayContaining([
                [primaryModelId, false, false],
                [fallbackModelId, false, true],
            ]),
        );
    },
);

fixtureTest(
    "names the model that failed last when every candidate fails",
    async ({ apiKey }) => {
        const { primaryModelId, fallbackModelId } =
            await createCommunityFallbackPair({
                prefix: "text-all-fail",
            });

        const ingestedEvents: Record<string, unknown>[] = [];
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (isChatCompletionsRequest(request)) {
                // Nothing rescues this request: every endpoint is rate limited.
                return Response.json(
                    { error: { message: "rate limited" } },
                    { status: 429 },
                );
            }
            if (isBillingFetch(request)) {
                if (new URL(request.url).pathname === "/v0/events") {
                    ingestedEvents.push(
                        ...parseIngestedEvents(await request.text()),
                    );
                }
                return Response.json({ data: [] });
            }
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const response = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: primaryModelId,
                    messages: [{ role: "user", content: "hello" }],
                }),
            }),
        );

        expect(response.status).toBe(502);

        // Two upstream calls, two rows, and each names the model it reached.
        // The row that records how the request ended must name the fallback:
        // naming the primary would count it twice and leave a permanently
        // broken fallback invisible in every per-model view.
        // A 5xx also emits an unrelated server-error event to Tinybird, so
        // narrow to the generation rows.
        const generationRows = () =>
            ingestedEvents.filter((event) => "requestId" in event);
        await vi.waitFor(() => expect(generationRows()).toHaveLength(2));
        expect(
            generationRows().map((event) => [
                event.modelUsed,
                event.isFinal,
                event.isBilledUsage,
            ]),
        ).toEqual(
            expect.arrayContaining([
                [primaryModelId, false, false],
                [fallbackModelId, true, false],
            ]),
        );
        // Both rows belong to the same request, so the pair can be joined.
        expect(
            new Set(generationRows().map((event) => event.requestId)).size,
        ).toBe(1);
    },
);

fixtureTest(
    "retries a failed community image endpoint against its fallback",
    async ({ apiKey }) => {
        const {
            primaryModelId,
            fallbackModelId,
            primaryHostname,
            fallbackHostname,
        } = await createCommunityFallbackPair({
            prefix: "image-retry",
            modality: "image",
            primaryName: "primary-image",
            fallbackName: "cheap-image",
        });

        const upstreamHosts: string[] = [];
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (isCommunityImageGenerationsRequest(request)) {
                const host = new URL(request.url).host;
                upstreamHosts.push(host);
                if (host === primaryHostname) {
                    return Response.json(
                        { error: "upstream timed out" },
                        {
                            status: 524,
                        },
                    );
                }
                return Response.json({
                    created: 1,
                    data: [{ b64_json: TEST_PNG_BASE64 }],
                });
            }
            if (isBillingFetch(request)) return Response.json({ data: [] });
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const url = `https://gen.pollinations.ai/image/green%20sprout?model=${encodeURIComponent(primaryModelId)}`;
        const response = await fetchGen(url, {
            headers: { Authorization: `Bearer ${apiKey}` },
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(upstreamHosts).toEqual([primaryHostname, fallbackHostname]);
        expect(response.headers.get("x-model-used")).toBe(fallbackModelId);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[1]",
        );
        expect(
            Array.from(new Uint8Array(await response.arrayBuffer())),
        ).toEqual(TEST_PNG_BYTES);

        // The unfiltered chain remains shared, even for a keyless media URL.
        const other = await createTestApiKey({ user: { packBalance: 1 } });
        for (const headers of [
            undefined,
            { Authorization: `Bearer ${other.key}` },
        ]) {
            const cached = await fetchGen(url, { headers });
            expect(cached.status).toBe(200);
            expect(cached.headers.get("x-cache")).toBe("HIT");
        }
        expect(upstreamHosts).toEqual([primaryHostname, fallbackHostname]);

        // A primary-only key can neither replay the cached fallback nor call it.
        const restricted = await createTestApiKey({
            allowedModels: [primaryModelId],
            user: { packBalance: 1 },
        });
        const failed = await fetchGen(url, {
            headers: { Authorization: `Bearer ${restricted.key}` },
        });
        expect(failed.status).toBe(502);
        expect(upstreamHosts).toEqual([
            primaryHostname,
            fallbackHostname,
            primaryHostname,
        ]);
    },
);

fixtureTest(
    "never sends a transparent request to an opaque public fallback",
    async ({ apiKey }) => {
        const owner = `transparent-${crypto.randomUUID().slice(0, 8)}`;
        const model = communityModelId(owner, "cutout");
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId: await createTestUser({
                githubId: nextAllowedGithubId(),
                githubUsername: owner,
            }),
            visibility: "public" as const,
            name: "cutout",
            modality: "image",
            baseUrl: `https://${owner}.example.com/v1`,
            upstreamModel: "cutout",
            bearerTokenCiphertext: await encryptSecret(
                "sk_image_upstream",
                env.BETTER_AUTH_SECRET,
            ),
            completionImagePrice: 1,
            fallbacks: ["flux"],
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const { fallbackEntries } = await resolveModelDefinition(
            model,
            "generate.image",
            env,
        );
        expect(fallbackEntries).toHaveLength(1);

        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) =>
                isBillingFetch(new Request(input, init))
                    ? Response.json({ data: [] })
                    : Response.json({ error: "down" }, { status: 503 }),
            ),
        );
        const response = await fetchGen(
            `https://gen.pollinations.ai/image/cutout?model=${encodeURIComponent(model)}&transparent=true`,
            { headers: { Authorization: `Bearer ${apiKey}` } },
        );
        // Only the publisher's own failure answers; Flux was never tried.
        const error = await response.text();
        expect(error).toContain("Community image endpoint responded 503");
        expect(error).not.toContain("flux");
    },
);

fixtureTest(
    "tries every declared image fallback and bills the model that served",
    async ({ apiKey }) => {
        const suffix = crypto.randomUUID().slice(0, 8);
        const owners = ["one", "two", "three"].map(
            (label) => `chain-${label}-${suffix}`,
        );
        const userIds: string[] = [];
        for (const owner of owners) {
            userIds.push(
                await createTestUser({
                    githubId: nextAllowedGithubId(),
                    githubUsername: owner,
                }),
            );
        }
        const bearerTokenCiphertext = await encryptSecret(
            "sk_image_upstream",
            env.BETTER_AUTH_SECRET,
        );
        // Descending prices, as the same-or-lower rule requires of every target.
        const prices = [0.03, 0.02, 0.01];
        const modelIds = owners.map((owner, index) =>
            communityModelId(owner, `chain-image-${index}`),
        );

        for (const [index, owner] of owners.entries()) {
            await insertCommunityEndpoints({
                id: `endpoint-${crypto.randomUUID()}`,
                ownerUserId: userIds[index],
                visibility: "public" as const,
                name: `chain-image-${index}`,
                modality: "image",
                baseUrl: `https://${owner}.example.com/v1`,
                upstreamModel: `${owner}-upstream`,
                bearerTokenCiphertext,
                promptTextPrice: 0,
                completionTextPrice: 0,
                completionImagePrice: prices[index],
                // The primary declares BOTH fallbacks itself; neither target
                // declares anything, so nothing but this list is followed.
                ...(index === 0
                    ? { fallbacks: [modelIds[1], modelIds[2]] }
                    : {}),
                createdAt: new Date(),
                updatedAt: new Date(),
            });
        }

        const upstreamHosts: string[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input, init) => {
                const request = new Request(input, init);
                if (isCommunityImageGenerationsRequest(request)) {
                    const host = new URL(request.url).host;
                    upstreamHosts.push(host);
                    // Only the last link works, so a 200 proves both hops ran.
                    if (host !== `${owners[2]}.example.com`) {
                        return Response.json(
                            { error: "upstream down" },
                            { status: 500 },
                        );
                    }
                    return Response.json({
                        created: 1,
                        data: [{ b64_json: TEST_PNG_BASE64 }],
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );

        const response = await fetchGen(
            new Request(
                `https://gen.pollinations.ai/image/green%20sprout?model=${encodeURIComponent(modelIds[0])}`,
                { headers: { Authorization: `Bearer ${apiKey}` } },
            ),
        );

        expect(response.status).toBe(200);
        // In declared order, each endpoint contacted exactly once — no model
        // is ever retried against itself.
        expect(upstreamHosts).toEqual(
            owners.map((owner) => `${owner}.example.com`),
        );
        expect(response.headers.get("x-model-used")).toBe(modelIds[2]);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[2]",
        );
        expect(
            Array.from(new Uint8Array(await response.arrayBuffer())),
        ).toEqual(TEST_PNG_BYTES);

        // The OpenAI-compatible route replaces the generated response with
        // JSON, so it has to carry the fallback marker across itself —
        // otherwise tracking reads the rescue as a plain first-try success.
        const openaiResponse = await fetchGen(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: modelIds[0],
                    prompt: "green sprout",
                }),
            }),
        );

        expect(openaiResponse.status).toBe(200);
        expect(openaiResponse.headers.get("x-model-used")).toBe(modelIds[2]);
        expect(openaiResponse.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[2]",
        );
    },
);

fixtureTest(
    "does not replay image caller errors or moderation refusals on the fallback",
    async ({ apiKey }) => {
        const { primaryModelId, primaryHostname } =
            await createCommunityFallbackPair({
                prefix: "image-strict",
                modality: "image",
                primaryName: "strict-image",
                fallbackName: "loose-image",
            });
        let upstreamHosts: string[] = [];
        let primaryFailure = {
            status: 400,
            body: { error: { message: "size must be at most 1536x1536" } },
        };
        const fetchMock = vi.fn(async (input, init) => {
            const request = new Request(input, init);
            if (isCommunityImageGenerationsRequest(request)) {
                const host = new URL(request.url).host;
                upstreamHosts.push(host);
                if (host === primaryHostname) {
                    return Response.json(primaryFailure.body, {
                        status: primaryFailure.status,
                    });
                }
                return Response.json({
                    created: 1,
                    data: [{ b64_json: TEST_PNG_BASE64 }],
                });
            }
            if (isBillingFetch(request)) return Response.json({ data: [] });
            throw new Error(`Unexpected fetch: ${request.url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const generate = async () => {
            const response = await fetchGen(
                new Request(
                    `https://gen.pollinations.ai/image/green%20sprout?model=${encodeURIComponent(primaryModelId)}`,
                    { headers: { Authorization: `Bearer ${apiKey}` } },
                ),
            );
            // Drain before asserting: an unread body keeps the isolate alive.
            await response.arrayBuffer();
            return response;
        };

        // A caller error cannot succeed on a replay: the fallback is never
        // called and the primary's own 400 reaches the client.
        const callerError = await generate();
        expect(callerError.status).toBe(400);
        expect(upstreamHosts).toEqual([primaryHostname]);

        // A moderation refusal must not be routed around, whatever status the
        // provider wrapped it in — it stays a 422 content-policy rejection.
        upstreamHosts = [];
        primaryFailure = {
            status: 500,
            body: {
                error: { message: "Prompt flagged by our content filter" },
            },
        };
        const moderationRefusal = await generate();
        expect(moderationRefusal.status).toBe(422);
        expect(upstreamHosts).toEqual([primaryHostname]);
    },
);

fixtureTest(
    "catalog filters support OpenAI and AI SDK discovery and generation",
    async ({ paidApiKey }) => {
        const ownerGithubUsername = `owner-${crypto.randomUUID().slice(0, 8)}`;
        const modelName = "catalog-client";
        const modelId = communityModelId(ownerGithubUsername, modelName);
        const ownerUserId = await createTestUser({
            githubId: nextAllowedGithubId(),
            githubUsername: ownerGithubUsername,
        });
        await insertCommunityEndpoints({
            id: `endpoint-${crypto.randomUUID()}`,
            ownerUserId,
            visibility: "public",
            name: modelName,
            title: "Catalog client test",
            description: "Catalog client test",
            baseUrl: "https://api.example.com/v1",
            upstreamModel: "test-model",
            bearerTokenCiphertext: await encryptSecret(
                "sk_test_upstream",
                env.BETTER_AUTH_SECRET,
            ),
            promptTextPrice: 0.1 / 1_000_000,
            completionTextPrice: 0.2 / 1_000_000,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        let generationCalls = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);
                if (
                    request.url ===
                    "https://api.example.com/v1/chat/completions"
                ) {
                    generationCalls++;
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer sk_test_upstream",
                    );
                    return Response.json({
                        id: `chatcmpl-${generationCalls}`,
                        object: "chat.completion",
                        created: Math.floor(Date.now() / 1000),
                        model: "test-model",
                        choices: [
                            {
                                index: 0,
                                message: {
                                    role: "assistant",
                                    content: "catalog client ok",
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 3,
                            completion_tokens: 3,
                            total_tokens: 6,
                        },
                    });
                }
                if (isBillingFetch(request)) return Response.json({ data: [] });
                throw new Error(`Unexpected fetch: ${request.url}`);
            }),
        );
        const headers = { "Pollinations-Model-Source": "community" };
        const openai = new OpenAI({
            apiKey: paidApiKey,
            baseURL: "https://gen.pollinations.ai/v1",
            defaultHeaders: headers,
            fetch: fetchGen,
            maxRetries: 0,
        });
        const listed = await openai.models.list();
        expect(listed.data.map((model) => model.id)).toEqual([modelId]);
        expect(
            (
                await openai.chat.completions.create({
                    model: modelId,
                    messages: [{ role: "user", content: "OpenAI client" }],
                })
            ).choices[0].message.content,
        ).toBe("catalog client ok");

        // AI SDK providers generate; the application's discovery request uses the
        // same base URL and headers before handing the selected ID to the provider.
        const discovery = await fetchGen(
            "https://gen.pollinations.ai/v1/models",
            { headers: { ...headers, Authorization: `Bearer ${paidApiKey}` } },
        );
        const catalog = (await discovery.json()) as { data: { id: string }[] };
        expect(catalog.data.map((model) => model.id)).toEqual([modelId]);
        const provider = createOpenAICompatible({
            name: "pollinations",
            baseURL: "https://gen.pollinations.ai/v1",
            apiKey: paidApiKey,
            headers,
            fetch: fetchGen,
        });
        expect(
            (
                await generateText({
                    model: provider.chatModel(catalog.data[0].id),
                    prompt: "AI SDK client",
                    maxRetries: 0,
                })
            ).text,
        ).toBe("catalog client ok");
        expect(generationCalls).toBe(2);

        // A persistent discovery header cannot prohibit generation of a known ID.
        const officialClient = new OpenAI({
            apiKey: paidApiKey,
            baseURL: "https://gen.pollinations.ai/v1",
            defaultHeaders: { "Pollinations-Model-Source": "official" },
            fetch: fetchGen,
            maxRetries: 0,
        });
        expect(
            (await officialClient.models.list()).data.some(
                (model) => model.id === modelId,
            ),
        ).toBe(false);
        expect(
            (
                await officialClient.chat.completions.create({
                    model: modelId,
                    messages: [
                        {
                            role: "user",
                            content: "Known model outside discovery",
                        },
                    ],
                })
            ).choices[0].message.content,
        ).toBe("catalog client ok");
    },
);
