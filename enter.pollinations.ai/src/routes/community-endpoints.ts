import { requireAccountPermission } from "@shared/auth/account-permissions.ts";
import { validateCommunityEndpointUrl } from "@shared/community-endpoint-urls.ts";
import {
    applyPendingProxyPricing,
    type CommunityEndpointVisibility,
    communityModelId,
    type EndpointAgentListingPayload,
    effectiveCommunityEndpointVisibility,
    isCommunityEndpointOwnerAllowed,
    legacyCommunityModelId,
    normalizeCommunityEndpointBearerToken,
    normalizeCommunityProviderUrl,
    type ProxyListingPayload,
    parseListingPayload,
    pendingCommunityEndpointChangeIsReady,
    resolveEffectiveProxyListing,
    staticFallbackRejection,
} from "@shared/community-endpoints.ts";
import { isCommunityProviderIconUrl } from "@shared/community-provider-icon.ts";
import * as schema from "@shared/db/better-auth.ts";
import { getErrorCodesForStatus } from "@shared/error.ts";
import { validator } from "@shared/middleware/validator.ts";
import {
    getModels,
    getRegistryModelDefinition,
    resolveModelName,
} from "@shared/registry/registry.ts";
import { decryptSecret, encryptSecret } from "@shared/secret-encryption.ts";
import { and, count, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import type { Env } from "../env.ts";
import type { AuthEnv } from "../middleware/auth.ts";
import {
    claimActionCooldown,
    limitAccountAction,
} from "../services/action-cooldown.ts";
import { deleteCodeAgent } from "../services/code-agent.ts";
import {
    type CommunityEndpointTestResult,
    listCommunityEndpointModels,
    testCommunityEmbeddingEndpoint,
    testCommunityEndpoint,
    testCommunityImageEndpoint,
    testCommunitySpeechEndpoint,
    testCommunityTranscriptionEndpoint,
    testCommunityVideoEndpoint,
} from "../services/community-endpoint-openai.ts";
import { noSuccessSince } from "../services/community-model-health.ts";
import {
    fetchTinybirdRows,
    requireTinybirdReadToken,
} from "../services/tinybird.ts";
import {
    chosenVisibility,
    requireNoSharedAgentOnModel,
    requireValidBaseModel,
} from "./community-endpoints/base-model.ts";
import {
    type FallbackPrimary,
    fallbackTargetRejection,
    resolveFallbacks,
} from "./community-endpoints/fallbacks.ts";
import { toCommunityEndpointResponse } from "./community-endpoints/presenter.ts";
import {
    changesProxyPayload,
    deriveCreateProxyPolicy,
    deriveUpdatedProxyPolicy,
    hasProxyPricingInput,
    proxyPricingChanged,
    withoutProxyPricingChanges,
} from "./community-endpoints/proxy-policy.ts";
import {
    assertValidUpdate,
    CommunityEndpointDeleteResponseSchema,
    CommunityEndpointHealthResponseSchema,
    CommunityEndpointListResponseSchema,
    CommunityEndpointModelsResponseSchema,
    CommunityEndpointResponseSchema,
    CommunityEndpointTestResponseSchema,
    CommunityProviderProfileInputSchema,
    CommunityProviderProfileResponseSchema,
    CreateEndpointAgentSchema,
    CreateEndpointSchema,
    EndpointAgentResponseSchema,
    FallbackCandidatesResponseSchema,
    ModelListSchema,
    type TestEndpointInput,
    TestEndpointSchema,
    UpdateEndpointSchema,
} from "./community-endpoints/schemas.ts";

const ENDPOINT_PROBE_THROTTLE_SECONDS = 30;
type Db = ReturnType<typeof drizzle<typeof schema>>;
function validateInputEndpointUrl(value: string): string {
    try {
        return validateCommunityEndpointUrl(value);
    } catch (error) {
        throw new HTTPException(400, {
            message:
                error instanceof Error ? error.message : "Invalid endpoint URL",
        });
    }
}

function normalizeInputBearerToken(value: string): string {
    try {
        return normalizeCommunityEndpointBearerToken(value);
    } catch (error) {
        throw new HTTPException(400, {
            message:
                error instanceof Error
                    ? error.message
                    : "Invalid API bearer token",
        });
    }
}

function normalizeInputProviderUrl(value: string): string {
    try {
        return normalizeCommunityProviderUrl(value);
    } catch (error) {
        throw new HTTPException(400, {
            message:
                error instanceof Error ? error.message : "Invalid provider URL",
        });
    }
}

// Anyone may register private or unlisted endpoints and probe their own
// upstream. Going public requires an allowlisted account.
async function requireCommunityEndpointPublishAccess(
    db: Db,
    userId: string,
): Promise<void> {
    const user = await db.query.user.findFirst({
        columns: { githubId: true },
        where: eq(schema.user.id, userId),
    });

    if (!isCommunityEndpointOwnerAllowed(user)) {
        throw new HTTPException(403, {
            message:
                "Only public models need publisher approval. Unlisted models work without it: anyone who knows the ID can call them.",
        });
    }
}

async function requireOwnerGithubUsername(
    db: Db,
    userId: string,
): Promise<string> {
    const owner = await db.query.user.findFirst({
        columns: { githubUsername: true },
        where: eq(schema.user.id, userId),
    });
    if (owner?.githubUsername) return owner.githubUsername;
    throw new HTTPException(400, {
        message:
            "Connect GitHub on your account page to register community models.",
    });
}

async function requireOwnedEndpoint(db: Db, id: string, ownerUserId: string) {
    const row = await db.query.communityEndpoint.findFirst({
        where: and(
            eq(schema.communityEndpoint.id, id),
            eq(schema.communityEndpoint.ownerUserId, ownerUserId),
        ),
    });
    if (!row) {
        throw new HTTPException(404, {
            message: "Community endpoint not found",
        });
    }
    return row;
}

async function ensureModelNameAvailable(
    db: Db,
    ownerUserId: string,
    ownerGithubUsername: string,
    name: string,
    currentId?: string,
): Promise<void> {
    const bundledModelExists = [
        communityModelId(ownerGithubUsername, name),
        legacyCommunityModelId(ownerGithubUsername, name),
    ].some((modelId) => {
        try {
            resolveModelName(modelId);
            return true;
        } catch {
            // Both the canonical ID and its generation alias must be available.
            return false;
        }
    });
    if (bundledModelExists) {
        throw new HTTPException(400, {
            message:
                "Community model ID conflicts with a bundled model or alias",
        });
    }
    const existing = await db.query.communityEndpoint.findFirst({
        columns: { id: true },
        where: and(
            eq(schema.communityEndpoint.ownerUserId, ownerUserId),
            eq(schema.communityEndpoint.name, name),
        ),
    });
    if (!existing || existing.id === currentId) return;
    // 409 with the existing id, so a client can update it instead.
    throw new HTTPException(409, {
        message: `Community model name is already registered (id: ${existing.id})`,
    });
}

// Gen loads every community model and agent into one cached catalog, so each
// account's share of it must stay bounded.
const MAX_MODELS_PER_ACCOUNT = 100;

export async function ensureModelLimit(
    db: Db,
    ownerUserId: string,
): Promise<void> {
    const [{ owned }] = await db
        .select({ owned: count() })
        .from(schema.communityEndpoint)
        .where(eq(schema.communityEndpoint.ownerUserId, ownerUserId));
    if (owned >= MAX_MODELS_PER_ACCOUNT) throw modelLimitError();
}

function modelLimitError() {
    return new HTTPException(400, {
        message: `An account can register at most ${MAX_MODELS_PER_ACCOUNT} community models and agents. Delete one to add another.`,
    });
}

export async function insertCommunityModel(
    db: Db,
    listing: typeof schema.communityEndpoint.$inferInsert,
) {
    const [row] = await db
        .insert(schema.communityEndpoint)
        .values(listing)
        .returning();
    if (!row) throw modelLimitError();
    return row;
}

function throwEndpointTestError(error: unknown): never {
    throw new HTTPException(400, {
        message:
            error instanceof Error ? error.message : "Endpoint test failed",
    });
}

async function runEndpointTest(input: TestEndpointInput) {
    try {
        const endpointInput = {
            ...input,
            baseUrl: validateInputEndpointUrl(
                input.modality === "text" ? input.url : input.baseUrl,
            ),
        };
        let result: CommunityEndpointTestResult;
        if (input.modality === "text") {
            result = await testCommunityEndpoint({
                api: input.api,
                url: endpointInput.baseUrl,
                bearerToken: input.bearerToken,
                model: input.model,
            });
        } else if (input.modality === "video") {
            result = await testCommunityVideoEndpoint(endpointInput);
        } else {
            if (!input.model) {
                throw new HTTPException(400, {
                    message: "model is required unless modality is video",
                });
            }
            const modelInput = { ...endpointInput, model: input.model };
            result =
                input.modality === "image"
                    ? await testCommunityImageEndpoint(modelInput)
                    : input.modality === "transcription"
                      ? await testCommunityTranscriptionEndpoint(modelInput)
                      : input.modality === "speech"
                        ? await testCommunitySpeechEndpoint(modelInput)
                        : await testCommunityEmbeddingEndpoint(modelInput);
        }
        return {
            ok: true,
            message:
                input.modality === "image"
                    ? result.inputModalities?.includes("image")
                        ? "Generation and editing endpoints responded with image data"
                        : `Generation endpoint responded; editing test failed: ${result.imageEditError}`
                    : input.modality === "video"
                      ? "Endpoint responded with playable video"
                      : input.modality === "transcription"
                        ? "Endpoint responded with transcription text"
                        : input.modality === "speech"
                          ? "Endpoint responded with audio data"
                          : input.modality === "embedding"
                            ? "Endpoint responded with embedding data"
                            : result.streaming === false
                              ? "JSON request returned valid token usage. The endpoint does not stream, so stream: true calls will get the whole answer as one event stream"
                              : "JSON and streaming requests returned valid token usage",
            ...result,
        };
    } catch (error) {
        throwEndpointTestError(error);
    }
}

type HealthRow = {
    day: string;
    status: number;
    code: string;
    host: string;
    failure_group: number;
    succeeded: number;
    failed: number;
    counted: number;
    from_pollinations: number;
    from_owner: number;
    last_at: string;
    message: string;
};

type RunRow = {
    run_id: string;
    started_at: string;
    status: number;
    duration_ms: number;
    key_name: string;
    cost: number;
    model_calls: number;
    tool_calls: number;
    failed_calls: number;
    error: string;
};

// Tinybird returns DateTime as "YYYY-MM-DD hh:mm:ss" in UTC.
const tinybirdTimeToIso = (value: string) =>
    new Date(`${value.replace(" ", "T")}Z`).toISOString();

// Refused (4xx) calls that were a caller's final answer, most common first.
// The owner is a third party to the caller, so only the status, Gen's own
// error code (anything else becomes OTHER), the count and the latest time
// leave Enter; hosts and messages carry the caller's data.
function summarizeRefusals(rows: HealthRow[]) {
    const groups = new Map<
        string,
        { status: number; code: string; refused: number; lastAt: string }
    >();
    for (const row of rows) {
        if (row.status >= 500 || !row.counted) continue;
        const code = getErrorCodesForStatus(row.status).includes(row.code)
            ? row.code
            : "OTHER";
        const key = `${row.status} ${code}`;
        const lastAt = tinybirdTimeToIso(row.last_at);
        const seen = groups.get(key);
        groups.set(key, {
            status: row.status,
            code,
            refused: (seen?.refused ?? 0) + row.counted,
            lastAt: seen && seen.lastAt > lastAt ? seen.lastAt : lastAt,
        });
    }
    return [...groups.values()]
        .sort((a, b) => b.refused - a.refused)
        .slice(0, 5);
}

type EndpointProbeKind = "models" | "test";

// Publishing is allowlist-gated. Pricing is independent: public endpoints may
// be free or owner-priced.
async function enforcePublishingAccess(
    db: Db,
    userId: string,
    visibility: CommunityEndpointVisibility,
): Promise<void> {
    if (visibility !== "public") return;
    await requireCommunityEndpointPublishAccess(db, userId);
}

async function enforceEndpointProbeThrottle<E extends Env>(
    c: Context<E>,
    userId: string,
    kind: EndpointProbeKind,
): Promise<Response | undefined> {
    if (
        !(await claimActionCooldown(
            c,
            userId,
            `community-${kind}`,
            ENDPOINT_PROBE_THROTTLE_SECONDS,
        ))
    ) {
        return c.json(
            {
                error: "rate_limited",
                message:
                    "Community endpoint probes are limited to once every 30 seconds.",
            },
            429,
            { "Retry-After": String(ENDPOINT_PROBE_THROTTLE_SECONDS) },
        );
    }
    return undefined;
}

export const communityEndpointsRoutes = new Hono<Env & AuthEnv>()
    .get(
        "/",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "List My Models",
            description:
                "List private, unlisted, and public community models owned by the authenticated account. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Registered community models",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointListResponseSchema,
                            ),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            const rows = await db
                .select()
                .from(schema.communityEndpoint)
                .where(eq(schema.communityEndpoint.ownerUserId, user.id))
                .orderBy(desc(schema.communityEndpoint.createdAt));
            // Registering needs GitHub, so users without it have no rows.
            const ownerGithubUsername = rows.length
                ? await requireOwnerGithubUsername(db, user.id)
                : "";
            const owner = await db.query.user.findFirst({
                columns: {
                    id: true,
                    communityProviderName: true,
                    communityProviderUrl: true,
                    communityProviderIconUrl: true,
                },
                where: eq(schema.user.id, user.id),
            });
            return c.json(
                CommunityEndpointListResponseSchema.parse({
                    data: rows.map((endpoint) =>
                        toCommunityEndpointResponse(
                            endpoint,
                            ownerGithubUsername,
                        ),
                    ),
                    provider: {
                        name: owner?.communityProviderName ?? null,
                        url: owner?.communityProviderUrl ?? null,
                        iconUrl: isCommunityProviderIconUrl(
                            owner?.communityProviderIconUrl,
                        )
                            ? owner.communityProviderIconUrl
                            : null,
                    },
                }),
            );
        },
    )
    .post(
        "/provider",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Update Community Provider Profile",
            description:
                "Set the public provider name, HTTPS service link, and optional media.pollinations.ai icon URL shared by all community models owned by the authenticated account. Publishing approval and `account:keys` are required.",
            responses: {
                200: {
                    description: "Updated community provider profile",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityProviderProfileResponseSchema,
                            ),
                        },
                    },
                },
                400: { description: "Invalid provider profile" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        validator("json", CommunityProviderProfileInputSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            await requireCommunityEndpointPublishAccess(db, user.id);

            const name = input.name.trim();
            const url = input.url.trim();
            if (Boolean(name) !== Boolean(url)) {
                throw new HTTPException(400, {
                    message: "Provider name and URL must be set together",
                });
            }

            const [profile] = await db
                .update(schema.user)
                .set({
                    communityProviderName: name || null,
                    communityProviderUrl: url
                        ? normalizeInputProviderUrl(url)
                        : null,
                    ...(input.iconUrl === undefined
                        ? {}
                        : {
                              communityProviderIconUrl: input.iconUrl,
                          }),
                    updatedAt: new Date(),
                })
                .where(eq(schema.user.id, user.id))
                .returning({
                    name: schema.user.communityProviderName,
                    url: schema.user.communityProviderUrl,
                    iconUrl: schema.user.communityProviderIconUrl,
                });
            return c.json(
                CommunityProviderProfileResponseSchema.parse({
                    name: profile.name,
                    url: profile.url,
                    iconUrl: isCommunityProviderIconUrl(profile.iconUrl)
                        ? profile.iconUrl
                        : null,
                }),
            );
        },
    )
    .get(
        "/:id/fallback-candidates",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "List Fallback Candidates",
            description:
                "Models this model may declare as fallbacks: community models that are public or owned by you, and Pollinations models, with the same modality and priced at or below it on every price field. Computed with the same rule the update endpoint validates against, so every id listed here is accepted. Eligibility is re-checked when a request is routed, so a target repriced above this model afterwards stops serving without changing the stored list.",
            responses: {
                200: {
                    description: "Eligible fallback model ids",
                    content: {
                        "application/json": {
                            schema: resolver(FallbackCandidatesResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Model not found" },
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            // Each call reads every community listing.
            await limitAccountAction(
                c,
                "community-fallback-candidates",
                user.id,
            );
            const ownerGithubUsername = await requireOwnerGithubUsername(
                db,
                user.id,
            );
            const endpoint = await db.query.communityEndpoint.findFirst({
                where: and(
                    eq(schema.communityEndpoint.id, c.req.param("id")),
                    eq(schema.communityEndpoint.ownerUserId, user.id),
                ),
            });
            if (!endpoint) {
                throw new HTTPException(404, { message: "Model not found" });
            }
            if (endpoint.type !== "proxy") return c.json({ data: [] });
            const currentPayload = parseListingPayload(
                "proxy",
                endpoint.payload,
            );
            if (!currentPayload) {
                throw new Error(`Invalid proxy payload for ${endpoint.id}`);
            }
            const endpointPayload = resolveEffectiveProxyListing({
                visibility: endpoint.visibility,
                payload: currentPayload,
                pendingVisibility: endpoint.pendingVisibility,
                pendingPayload: parseListingPayload(
                    "proxy",
                    endpoint.pendingPayload,
                ),
                pendingAt: endpoint.pendingAt,
            }).payload;
            const primary: FallbackPrimary = {
                modelId: communityModelId(ownerGithubUsername, endpoint.name),
                ownerUserId: user.id,
                modality: endpointPayload.modality,
                imagePricing: endpointPayload.imagePricing,
                paidOnly: endpointPayload.paidOnly,
                prices: endpointPayload.prices,
                inputModalities: endpointPayload.inputModalities,
            };
            const candidates = await db
                .select({
                    endpoint: schema.communityEndpoint,
                    ownerGithubUsername: schema.user.githubUsername,
                })
                .from(schema.communityEndpoint)
                .innerJoin(
                    schema.user,
                    eq(schema.communityEndpoint.ownerUserId, schema.user.id),
                );
            const data = [
                ...candidates.flatMap(
                    ({ endpoint: row, ownerGithubUsername: owner }) => {
                        if (!owner) return [];
                        const modelId = communityModelId(owner, row.name);
                        return fallbackTargetRejection(primary, modelId, row)
                            ? []
                            : [modelId];
                    },
                ),
                ...getModels().filter(
                    (modelId) =>
                        !staticFallbackRejection(
                            primary,
                            getRegistryModelDefinition(modelId),
                        ),
                ),
            ].sort();
            return c.json({ data });
        },
    )
    .post(
        "/endpoint-agents",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "Create Endpoint Agent",
            description:
                "Register an agent running on an external OpenAI-compatible endpoint. Pollinations sends a short-lived agent run token instead of a stored bearer credential. Private is the default; public agents require an allowlisted account and become public after 3 hours. API keys require `account:keys`.",
            responses: {
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
                200: {
                    description: "Created endpoint agent",
                    content: {
                        "application/json": {
                            schema: resolver(EndpointAgentResponseSchema),
                        },
                    },
                },
                400: { description: "Invalid endpoint agent configuration" },
                409: { description: "Model name already registered" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        validator("json", CreateEndpointAgentSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-create", user.id);
            const ownerGithubUsername = await requireOwnerGithubUsername(
                db,
                user.id,
            );
            await ensureModelNameAvailable(
                db,
                user.id,
                ownerGithubUsername,
                input.name,
            );
            await enforcePublishingAccess(db, user.id, input.visibility);
            const queuesPublication = input.visibility === "public";
            const payload: EndpointAgentListingPayload = {
                perUserRpm: input.perUserRpm,
                api: input.api,
                inputModalities: input.inputModalities,
                outputModalities: input.outputModalities,
                capabilities: input.capabilities,
            };
            const row = await insertCommunityModel(db, {
                id: crypto.randomUUID(),
                ownerUserId: user.id,
                name: input.name,
                title: input.title,
                description: input.description || null,
                visibility: queuesPublication ? "private" : input.visibility,
                pendingVisibility: queuesPublication ? "public" : null,
                pendingAt: queuesPublication ? new Date() : null,
                type: "endpoint_agent",
                baseUrl: validateInputEndpointUrl(input.url),
                upstreamModel: input.upstreamModel ?? input.name,
                requiredSafetyFeatures: input.requiredSafetyFeatures,
                payload: JSON.stringify(payload),
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            return c.json(
                toCommunityEndpointResponse(row, ownerGithubUsername),
            );
        },
    )
    .post(
        "/",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Create My Model",
            description:
                "Register a private, unlisted, or public community text, image, video, transcription, speech, or embedding model. Private is the default. Unlisted models are callable by anyone who knows the ID but are not listed. Public models require an allowlisted account and become public after 3 hours. API keys require `account:keys`. The upstream bearer token is encrypted and never returned.",
            responses: {
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
                200: {
                    description: "Created community model",
                    content: {
                        "application/json": {
                            schema: resolver(CommunityEndpointResponseSchema),
                        },
                    },
                },
                400: { description: "Invalid model configuration" },
                409: { description: "Model name already registered" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        validator("json", CreateEndpointSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-create", user.id);
            const ownerGithubUsername = await requireOwnerGithubUsername(
                db,
                user.id,
            );
            await ensureModelNameAvailable(
                db,
                user.id,
                ownerGithubUsername,
                input.name,
            );
            const targetPolicy = deriveCreateProxyPolicy(input);
            const queuesPublication = input.visibility === "public";
            const modelId = communityModelId(ownerGithubUsername, input.name);
            const bearerTokenCiphertext = await encryptSecret(
                normalizeInputBearerToken(input.bearerToken),
                c.env.BETTER_AUTH_SECRET,
            );
            const api = input.modality === "text" ? input.api : null;
            const fallbacks = input.fallbacks
                ? await resolveFallbacks(db, input.fallbacks, {
                      modelId,
                      ownerUserId: user.id,
                      ...targetPolicy,
                  })
                : [];
            const payload: ProxyListingPayload = {
                bearerTokenCiphertext,
                api,
                ...targetPolicy,
                fallbacks,
            };
            await enforcePublishingAccess(db, user.id, input.visibility);
            const row = await insertCommunityModel(db, {
                id: crypto.randomUUID(),
                ownerUserId: user.id,
                name: input.name,
                title: input.title,
                description: input.description || null,
                visibility: queuesPublication ? "private" : input.visibility,
                type: "proxy",
                baseUrl: validateInputEndpointUrl(
                    input.modality === "text" ? input.url : input.baseUrl,
                ),
                upstreamModel: input.upstreamModel ?? input.name,
                requiredSafetyFeatures: input.requiredSafetyFeatures,
                payload: JSON.stringify(payload),
                pendingPayload: queuesPublication
                    ? JSON.stringify({
                          bearerTokenCiphertext,
                          api,
                          ...targetPolicy,
                          fallbacks,
                      } satisfies ProxyListingPayload)
                    : null,
                pendingVisibility: queuesPublication ? "public" : null,
                pendingAt: queuesPublication ? new Date() : null,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            return c.json(
                toCommunityEndpointResponse(row, ownerGithubUsername),
            );
        },
    )
    .post(
        "/models",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "List Upstream Models",
            description:
                "Fetch OpenAI-compatible upstream model IDs from a provider before registering a My Models endpoint. Limited to one probe every 30 seconds per account. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Upstream model IDs",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointModelsResponseSchema,
                            ),
                        },
                    },
                },
                400: { description: "Endpoint probe failed" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                429: { description: "Probe rate limited" },
            },
        }),
        validator("json", ModelListSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-probe", user.id);
            const throttled = await enforceEndpointProbeThrottle(
                c,
                user.id,
                "models",
            );
            if (throttled) return throttled;
            try {
                const models = await listCommunityEndpointModels(input);
                return c.json({ data: models });
            } catch (error) {
                throwEndpointTestError(error);
            }
        },
    )
    .post(
        "/test",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Test My Model Endpoint",
            description:
                "Test an upstream model before registering it. Text tests call the selected Chat Completions or Responses URL in JSON and streaming modes; both must return valid token usage, except that an endpoint without SSE (a JSON reply or a 400/422 to `stream: true`) passes with `streaming: false` and is registered with `advertised.streaming: false`. Image tests detect the image pricing mode and probe the derived `/images/edits` endpoint; video tests call the exact configured URL and validate completed MP4 data; speech tests send a short sample and accept a valid binary audio response. Limited to one probe every 30 seconds per account. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Endpoint test result",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointTestResponseSchema,
                            ),
                        },
                    },
                },
                400: { description: "Endpoint test failed" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                429: { description: "Probe rate limited" },
            },
        }),
        validator("json", TestEndpointSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-probe", user.id);
            const throttled = await enforceEndpointProbeThrottle(
                c,
                user.id,
                "test",
            );
            if (throttled) return throttled;
            return c.json(await runEndpointTest(input));
        },
    )
    .post(
        "/:id/test",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Test Saved Model",
            description:
                "Run the same upstream test as `POST /test` against a saved model, using its stored endpoint, upstream model and API token. Shares the one-probe-every-30-seconds limit. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Endpoint test result",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointTestResponseSchema,
                            ),
                        },
                    },
                },
                400: { description: "Endpoint test failed" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Community endpoint not found" },
                429: { description: "Probe rate limited" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-probe", user.id);
            const endpoint = await requireOwnedEndpoint(
                db,
                c.req.param("id"),
                user.id,
            );
            // Only a proxy stores an upstream token; agents get run tokens.
            const payload =
                endpoint.type === "proxy"
                    ? parseListingPayload("proxy", endpoint.payload)
                    : null;
            if (!payload) {
                throw new HTTPException(400, {
                    message: "Only models can be tested, not agents",
                });
            }
            const throttled = await enforceEndpointProbeThrottle(
                c,
                user.id,
                "test",
            );
            if (throttled) return throttled;
            const bearerToken = normalizeCommunityEndpointBearerToken(
                await decryptSecret(
                    payload.bearerTokenCiphertext,
                    c.env.BETTER_AUTH_SECRET,
                ),
            );
            return c.json(
                await runEndpointTest(
                    payload.modality === "text"
                        ? {
                              modality: "text",
                              // Gen routes anything but "responses" to Chat Completions.
                              api: payload.api ?? "chat_completions",
                              url: endpoint.baseUrl,
                              bearerToken,
                              model: endpoint.upstreamModel,
                          }
                        : {
                              modality: payload.modality,
                              baseUrl: endpoint.baseUrl,
                              bearerToken,
                              model: endpoint.upstreamModel || undefined,
                          },
                ),
            );
        },
    )
    .get(
        "/:id/health",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Get Model Health",
            description:
                "Calls a model's own upstream answered in the last seven UTC days: 2xx and 5xx per day, and the 5xx grouped by status, error code and host, newest first, with the latest message of each group. Up to five groups of 4xx refusals that were a caller's final answer, by status and Pollinations error code only, most common first; they do not count toward the success rate. Fallback attempts and caller identities are left out. For an agent, also lists your own recent runs with the generations and tool calls each made. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Model health",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointHealthResponseSchema,
                            ),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Community endpoint not found" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            const endpoint = await requireOwnedEndpoint(
                db,
                c.req.param("id"),
                user.id,
            );
            const ownerGithubUsername = await requireOwnerGithubUsername(
                db,
                user.id,
            );
            const fetchRows = <Row>(pipe: string) =>
                fetchTinybirdRows<Row>(
                    new URL(c.env.TINYBIRD_INGEST_URL).origin,
                    `/v0/pipes/${pipe}.json`,
                    requireTinybirdReadToken(c.env),
                    {
                        model: communityModelId(
                            ownerGithubUsername,
                            endpoint.name,
                        ),
                        owner_user_id: user.id,
                    },
                );
            const [rows, runs] = await Promise.all([
                fetchRows<HealthRow>("my_model_health"),
                endpoint.type === "proxy"
                    ? []
                    : fetchRows<RunRow>("my_model_runs"),
            ]);
            const byDay = new Map(
                rows
                    .filter((row) => !row.failure_group)
                    .map((row) => [row.day, row]),
            );
            const days = Array.from({ length: 7 }, (_, index) => {
                const day = new Date(Date.now() - (6 - index) * 86_400_000)
                    .toISOString()
                    .slice(0, 10);
                const row = byDay.get(day);
                return {
                    day,
                    succeeded: row?.succeeded ?? 0,
                    failed: row?.failed ?? 0,
                };
            });
            const groups = rows.filter((row) => row.failure_group);
            return c.json({
                days,
                failures: groups
                    .filter((row) => row.status >= 500)
                    .slice(0, 10)
                    .map((row) => ({
                        status: row.status,
                        code: row.code,
                        host: row.host,
                        failures: row.failed,
                        counted: row.counted,
                        fromPollinations: row.from_pollinations,
                        fromOwner: row.from_owner,
                        lastAt: tinybirdTimeToIso(row.last_at),
                        message: row.message,
                    })),
                refusals: summarizeRefusals(groups),
                runs: runs.map((run) => ({
                    id: run.run_id,
                    startedAt: tinybirdTimeToIso(run.started_at),
                    status: run.status,
                    durationMs: run.duration_ms,
                    keyName: run.key_name === "undefined" ? "" : run.key_name,
                    cost: run.cost,
                    modelCalls: run.model_calls,
                    toolCalls: run.tool_calls,
                    failedCalls: run.failed_calls,
                    error: run.error === "undefined" ? "" : run.error,
                })),
            });
        },
    )
    .post(
        "/:id/update",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Update My Model",
            description:
                "Update a community model owned by the authenticated account. Code-agent names, titles, and descriptions come from GitHub; an empty description is ignored. Moving a model's endpoint to another origin requires its `bearerToken` in the same request. Unlisted models are callable by anyone who knows the ID but are not listed. Changing visibility to public requires an allowlisted account and takes effect after 3 hours; public models may be free or priced. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Updated community model",
                    content: {
                        "application/json": {
                            schema: resolver(CommunityEndpointResponseSchema),
                        },
                    },
                },
                400: { description: "Invalid model configuration" },
                409: { description: "Model name already registered" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Community endpoint not found" },
                429: {
                    description:
                        "Too many model update requests. Retry after the indicated delay.",
                },
            },
        }),
        validator("json", UpdateEndpointSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            const { id } = c.req.param();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            const ownerGithubUsername = await requireOwnerGithubUsername(
                db,
                user.id,
            );
            const endpoint = await requireOwnedEndpoint(db, id, user.id);
            // The row already owns its immutable type. Validate the external
            // body against that exact strict Zod schema instead of asking
            // every client to echo a redundant discriminator.
            assertValidUpdate(endpoint.type, input);
            await ensureModelNameAvailable(
                db,
                user.id,
                ownerGithubUsername,
                input.name ?? endpoint.name,
                id,
            );

            const update: Partial<
                typeof schema.communityEndpoint.$inferInsert
            > = {
                updatedAt: new Date(),
            };
            const pendingReady = pendingCommunityEndpointChangeIsReady(
                endpoint.pendingAt,
            );
            const currentVisibility = effectiveCommunityEndpointVisibility(
                endpoint.visibility,
                endpoint.pendingVisibility,
                endpoint.pendingAt,
            );
            let pendingPayload = pendingReady ? null : endpoint.pendingPayload;
            let pendingVisibility = pendingReady
                ? null
                : endpoint.pendingVisibility;
            let pendingAt = pendingReady ? null : endpoint.pendingAt;
            if (input.name !== undefined) update.name = input.name;
            if (input.title !== undefined) update.title = input.title;
            if (
                endpoint.type !== "code_agent" &&
                input.description !== undefined
            ) {
                update.description = input.description || null;
            }
            if (input.requiredSafetyFeatures !== undefined) {
                update.requiredSafetyFeatures = input.requiredSafetyFeatures;
            }
            await enforcePublishingAccess(
                db,
                user.id,
                input.visibility ?? currentVisibility,
            );
            if (
                endpoint.type === "prompt_agent" &&
                input.visibility !== undefined &&
                input.visibility !== "private" &&
                input.visibility !== chosenVisibility(endpoint)
            ) {
                const agent = parseListingPayload(
                    "prompt_agent",
                    endpoint.payload,
                );
                if (!agent) {
                    throw new Error(
                        `Invalid prompt_agent payload for ${endpoint.id}`,
                    );
                }
                await requireValidBaseModel(
                    db,
                    user.id,
                    agent.baseModel,
                    input.visibility,
                );
            }
            if (
                endpoint.type === "proxy" &&
                input.visibility === "private" &&
                currentVisibility !== "private"
            ) {
                await requireNoSharedAgentOnModel(
                    db,
                    user.id,
                    ownerGithubUsername,
                    endpoint.name,
                );
            }
            // Leaving public, or staying off it, is immediate; publishing waits.
            const unpublish =
                input.visibility === "public" ? undefined : input.visibility;
            const nextVisibility = unpublish ?? currentVisibility;
            const queuesPublication =
                input.visibility === "public" && currentVisibility !== "public";
            if (unpublish) {
                pendingPayload = null;
                pendingVisibility = null;
                pendingAt = null;
            } else if (queuesPublication) {
                pendingVisibility = "public";
                pendingAt ??= new Date();
            }
            update.visibility = nextVisibility;
            // Changing visibility or name ends a no-success warning: a model
            // the owner publishes again starts over, and a renamed one's
            // calls are counted under its new id from scratch.
            if (
                noSuccessSince(endpoint) &&
                ((input.visibility !== undefined &&
                    input.visibility !== currentVisibility) ||
                    (input.name !== undefined && input.name !== endpoint.name))
            ) {
                update.hiddenAt = null;
                update.hiddenReason = null;
                update.hiddenBy = null;
            }
            if (
                endpoint.type === "prompt_agent" ||
                endpoint.type === "code_agent"
            ) {
                // Managed configuration is edited through /account/agents.
            } else if (endpoint.type === "endpoint_agent") {
                const current = parseListingPayload(
                    "endpoint_agent",
                    endpoint.payload,
                );
                if (!current) {
                    throw new Error(
                        `Invalid endpoint_agent payload for ${endpoint.id}`,
                    );
                }
                if (input.url !== undefined) {
                    update.baseUrl = validateInputEndpointUrl(input.url);
                }
                if (input.upstreamModel !== undefined) {
                    update.upstreamModel = input.upstreamModel;
                }
                update.payload = JSON.stringify({
                    ...current,
                    perUserRpm:
                        input.perUserRpm === undefined
                            ? current.perUserRpm
                            : input.perUserRpm,
                    api: input.api ?? current.api,
                    inputModalities:
                        input.inputModalities ?? current.inputModalities,
                    outputModalities:
                        input.outputModalities ?? current.outputModalities,
                    capabilities: input.capabilities ?? current.capabilities,
                });
            } else {
                const current = parseListingPayload("proxy", endpoint.payload);
                if (!current) {
                    throw new Error(`Invalid proxy payload for ${endpoint.id}`);
                }
                const stored = resolveEffectiveProxyListing({
                    visibility: endpoint.visibility,
                    payload: current,
                    pendingVisibility: endpoint.pendingVisibility,
                    pendingPayload: parseListingPayload(
                        "proxy",
                        endpoint.pendingPayload,
                    ),
                    pendingAt: endpoint.pendingAt,
                }).payload;
                const queued = parseListingPayload(
                    "proxy",
                    pendingReady ? null : endpoint.pendingPayload,
                );
                const targetBase = queued ?? stored;
                // Unpublishing applies the latest queued pricing instead of
                // discarding it with the publication delay. Everything else,
                // the token included, is already current in `stored`.
                const base = unpublish
                    ? applyPendingProxyPricing(stored, queued)
                    : stored;
                if (
                    (stored.modality === "text" &&
                        input.baseUrl !== undefined) ||
                    (stored.modality !== "text" && input.api !== undefined)
                ) {
                    throw new HTTPException(400, {
                        message:
                            "Text endpoints accept api and url; media endpoints accept baseUrl",
                    });
                }
                const url = input.url ?? input.baseUrl;
                const baseUrl =
                    url === undefined
                        ? endpoint.baseUrl
                        : validateInputEndpointUrl(url);
                // A saved token is only ever sent to the origin it was saved for.
                if (
                    input.bearerToken === undefined &&
                    new URL(baseUrl).origin !== new URL(endpoint.baseUrl).origin
                ) {
                    throw new HTTPException(400, {
                        message:
                            "Changing the endpoint's origin requires bearerToken",
                    });
                }
                const targetVisibility = pendingVisibility ?? nextVisibility;
                const targetPolicy = deriveUpdatedProxyPolicy(
                    targetBase,
                    input,
                );
                const delayPricing =
                    targetVisibility === "public" &&
                    (currentVisibility === "public" ||
                        pendingVisibility === "public") &&
                    hasProxyPricingInput(input);
                const pricingChanged = proxyPricingChanged(
                    targetBase,
                    targetPolicy,
                );
                const immediateInput = delayPricing
                    ? withoutProxyPricingChanges(input)
                    : input;
                const policy = deriveUpdatedProxyPolicy(base, immediateInput);
                const fallbacks =
                    input.fallbacks === undefined
                        ? base.fallbacks
                        : await resolveFallbacks(db, input.fallbacks, {
                              modelId: communityModelId(
                                  ownerGithubUsername,
                                  input.name ?? endpoint.name,
                              ),
                              ownerUserId: user.id,
                              ...targetPolicy,
                          });
                const bearerTokenCiphertext =
                    input.bearerToken === undefined
                        ? base.bearerTokenCiphertext
                        : await encryptSecret(
                              normalizeInputBearerToken(input.bearerToken),
                              c.env.BETTER_AUTH_SECRET,
                          );
                const api = input.api ?? base.api;
                if (input.upstreamModel !== undefined) {
                    update.upstreamModel = input.upstreamModel;
                }
                if (
                    pendingReady ||
                    url !== undefined ||
                    changesProxyPayload(input)
                ) {
                    // The URL and its token are written together, so concurrent
                    // updates can't pair one's URL with another's token.
                    update.baseUrl = baseUrl;
                    const payload: ProxyListingPayload = {
                        bearerTokenCiphertext,
                        api,
                        ...policy,
                        fallbacks,
                    };
                    update.payload = JSON.stringify(payload);
                }
                if ((delayPricing && pricingChanged) || queuesPublication) {
                    const targetPayload: ProxyListingPayload = {
                        bearerTokenCiphertext,
                        api,
                        ...targetPolicy,
                        fallbacks,
                    };
                    pendingPayload = JSON.stringify(targetPayload);
                    if (pricingChanged) {
                        pendingAt = new Date();
                    }
                } else if (queued && input.api !== undefined) {
                    pendingPayload = JSON.stringify({
                        ...queued,
                        api,
                    } satisfies ProxyListingPayload);
                }
            }
            update.pendingPayload = pendingPayload;
            update.pendingVisibility = pendingVisibility;
            update.pendingAt = pendingAt;
            const [row] = await db
                .update(schema.communityEndpoint)
                .set(update)
                .where(
                    and(
                        eq(schema.communityEndpoint.id, id),
                        eq(schema.communityEndpoint.ownerUserId, user.id),
                    ),
                )
                .returning();
            return c.json(
                toCommunityEndpointResponse(row, ownerGithubUsername),
            );
        },
    )
    .delete(
        "/:id",
        describeRoute({
            tags: ["🧩 Community Models"],
            summary: "Delete My Model",
            description:
                "Delete a community model owned by the authenticated account. API keys require `account:keys`.",
            responses: {
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
                200: {
                    description: "Deleted community model",
                    content: {
                        "application/json": {
                            schema: resolver(
                                CommunityEndpointDeleteResponseSchema,
                            ),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Community endpoint not found" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const { id } = c.req.param();
            const db = drizzle(c.env.DB, { schema });
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "deployment-delete", user.id);
            const endpoint = await requireOwnedEndpoint(db, id, user.id);
            await db
                .delete(schema.communityEndpoint)
                .where(
                    and(
                        eq(schema.communityEndpoint.id, id),
                        eq(schema.communityEndpoint.ownerUserId, user.id),
                    ),
                );
            if (endpoint.type === "code_agent") {
                await deleteCodeAgent(c.env, id).catch((error) => {
                    console.error("Failed to remove code agent Worker", error);
                });
            }
            return c.json({ id });
        },
    );
