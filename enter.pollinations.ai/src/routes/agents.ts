import { requireAccountPermission } from "@shared/auth/account-permissions.ts";
import { isUserBanned } from "@shared/auth/ban.ts";
import {
    CODE_AGENT_BASE_URL_PLACEHOLDER,
    COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
    COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH,
    COMMUNITY_ENDPOINT_VISIBILITIES,
    CodeAgentConfigSchema,
    CodeAgentInputSchema,
    communityModelId,
    effectiveCommunityEndpointVisibility,
    isCommunityEndpointOwnerAllowed,
    PROMPT_AGENT_BASE_URL_PLACEHOLDER,
    parseCommunityModelId,
    parseListingPayload,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import { validator } from "@shared/middleware/validator.ts";
import {
    actionRateLimit,
    limit,
    recordRateLimitRefusal,
} from "@shared/rate-limit.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import type { AuthEnv } from "../middleware/auth.ts";
import { limitAccountAction } from "../services/action-cooldown.ts";
import {
    deleteCodeAgent,
    deployCodeAgent,
    loadCodeAgentSource,
    resolveCodeAgentRepository,
} from "../services/code-agent.ts";
import {
    BuiltinMcpServerIdSchema,
    PromptAgentInputSchema,
    serializePromptAgentConfig,
} from "../services/prompt-agent.ts";
import {
    findReferenceableCommunityModel,
    registryModelId,
} from "./community-endpoints/fallbacks.ts";
import {
    CodeAgentUpdateSchema,
    RequiredSafetyFeaturesSchema,
} from "./community-endpoints/schemas.ts";
import {
    ensureModelLimit,
    insertCommunityModel,
} from "./community-endpoints.ts";

const ListingFieldsSchema = z.object({
    name: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .regex(
            /^[A-Za-z0-9._:-]+$/,
            "Model name may only contain letters, numbers, periods, underscores, colons, and hyphens",
        ),
    title: z.string().trim().min(1).max(COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH),
    description: z
        .string()
        .trim()
        .max(
            COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
            `Description must be at most ${COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH} characters`,
        ),
    visibility: z.enum(COMMUNITY_ENDPOINT_VISIBILITIES),
});

const CreateListingFieldsSchema = ListingFieldsSchema.extend({
    description: ListingFieldsSchema.shape.description.optional().default(""),
    visibility: ListingFieldsSchema.shape.visibility
        .optional()
        .default("private"),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional().default([]),
});
const UpdateListingFieldsSchema = z.object({
    name: ListingFieldsSchema.shape.name.optional(),
    title: ListingFieldsSchema.shape.title.optional(),
    description: ListingFieldsSchema.shape.description.optional(),
    visibility: ListingFieldsSchema.shape.visibility.optional(),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional(),
});

const CreatePromptAgentSchema = PromptAgentInputSchema.extend({
    ...CreateListingFieldsSchema.shape,
    type: z.literal("prompt_agent").optional().default("prompt_agent"),
}).strict();
const CreateCodeAgentSchema = CodeAgentInputSchema.extend({
    type: z.literal("code_agent"),
    description: CodeAgentUpdateSchema.shape.description,
    visibility: ListingFieldsSchema.shape.visibility
        .optional()
        .default("private"),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional().default([]),
}).strict();
const CreateAgentSchema = z.discriminatedUnion("type", [
    CreateCodeAgentSchema,
    CreatePromptAgentSchema,
]);
const UpdatePromptAgentSchema = PromptAgentInputSchema.extend(
    UpdateListingFieldsSchema.shape,
).strict();
const UpdateAgentEnvelopeSchema = z
    .object({
        ...UpdateListingFieldsSchema.shape,
        systemPrompt: z.unknown().optional(),
        baseModel: z.unknown().optional(),
        mcpServers: z.unknown().optional(),
    })
    .strict();

const AgentResponseBaseSchema = z.object({
    id: z.string(),
    name: z.string(),
    // The exact string to pass as `model` when calling this agent, e.g.
    // "community/octocat/my-agent". Null only for pre-migration agents whose
    // owner has not linked a GitHub account; new agents always have one.
    model: z.string().nullable(),
    title: z.string(),
    description: z.string().nullable(),
    visibility: z.enum(COMMUNITY_ENDPOINT_VISIBILITIES),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
});
const AgentResponseSchema = z.discriminatedUnion("type", [
    AgentResponseBaseSchema.extend({
        type: z.literal("prompt_agent"),
        systemPrompt: z.string(),
        baseModel: z.string(),
        mcpServers: z.array(BuiltinMcpServerIdSchema),
    }),
    AgentResponseBaseSchema.extend({
        type: z.literal("code_agent"),
        ...CodeAgentConfigSchema.shape,
    }),
]);
const AgentListResponseSchema = z.object({
    data: z.array(AgentResponseSchema),
});
const AgentDeleteResponseSchema = z.object({ id: z.string() });
const CodeAgentSyncResponseSchema = z.object({
    updated: z.boolean(),
    deployedCommitSha: z.string(),
});

type Db = ReturnType<typeof drizzle<typeof schema>>;
type AgentRow = typeof schema.communityEndpoint.$inferSelect;

function toResponse(row: AgentRow, ownerGithubUsername: string | null) {
    if (row.type !== "prompt_agent" && row.type !== "code_agent") {
        throw new Error(`Listing ${row.id} is not a managed agent`);
    }
    const config = parseListingPayload(row.type, row.payload);
    if (!config) throw new Error(`Agent ${row.id} has invalid configuration`);
    return {
        id: row.id,
        name: row.name,
        model: ownerGithubUsername
            ? communityModelId(ownerGithubUsername, row.name)
            : null,
        title: row.title,
        description: row.description,
        visibility: row.visibility,
        type: row.type,
        ...config,
        requiredSafetyFeatures: row.requiredSafetyFeatures,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

async function requireOwnedAgent(db: Db, id: string, ownerUserId: string) {
    const row = await db.query.communityEndpoint.findFirst({
        where: and(
            eq(schema.communityEndpoint.id, id),
            eq(schema.communityEndpoint.ownerUserId, ownerUserId),
            inArray(schema.communityEndpoint.type, [
                "prompt_agent",
                "code_agent",
            ]),
        ),
    });
    if (!row) throw new HTTPException(404, { message: "Agent not found" });
    return row;
}

// Gen resolves baseModel on every call; an unknown id would otherwise only
// surface as a 400 to the agent's callers.
async function requireValidBaseModel(
    db: Db,
    ownerUserId: string,
    baseModel: string,
): Promise<void> {
    const invalid = () =>
        new HTTPException(400, {
            message: `baseModel "${baseModel}" is not a callable text model`,
        });
    const registryId = registryModelId(baseModel);
    if (registryId) {
        const definition = getRegistryModelDefinition(registryId);
        if (definition.category !== "text" || definition.fallbackOnly)
            throw invalid();
        return;
    }
    const parsed = parseCommunityModelId(baseModel);
    const target = parsed
        ? await findReferenceableCommunityModel(db, ownerUserId, parsed)
        : undefined;
    if (
        target?.type !== "proxy" ||
        parseListingPayload("proxy", target.payload)?.modality !== "text"
    ) {
        throw invalid();
    }
}

async function lookupOwnerGithubUsername(
    db: Db,
    ownerUserId: string,
): Promise<string | null> {
    const owner = await db.query.user.findFirst({
        columns: { githubUsername: true },
        where: eq(schema.user.id, ownerUserId),
    });
    return owner?.githubUsername ?? null;
}

const CODE_AGENT_SYNC_THROTTLE_SECONDS = 30;

function codeAgentListingFields(repository: {
    name: string;
    description: string | null;
}) {
    return {
        name: repository.name.toLowerCase(),
        title: repository.name.slice(0, COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH),
        description:
            repository.description
                ?.trim()
                .slice(0, COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH) || null,
    };
}

async function findSyncableCodeAgent(db: Db, id: string) {
    const [entry] = await db
        .select({
            endpoint: schema.communityEndpoint,
            banned: schema.user.banned,
            banExpires: schema.user.banExpires,
        })
        .from(schema.communityEndpoint)
        .innerJoin(
            schema.user,
            eq(schema.communityEndpoint.ownerUserId, schema.user.id),
        )
        .where(
            and(
                eq(schema.communityEndpoint.id, id),
                eq(schema.communityEndpoint.type, "code_agent"),
                isNull(schema.communityEndpoint.hiddenAt),
            ),
        )
        .limit(1);
    if (!entry || isUserBanned(entry)) return null;
    return entry.endpoint;
}

async function syncCodeAgent(c: Context<Env>, id: string) {
    const db = drizzle(c.env.DB, { schema });
    const row = await findSyncableCodeAgent(db, id);
    if (!row) throw new HTTPException(404, { message: "Agent not found" });
    const config = parseListingPayload("code_agent", row.payload);
    if (!config) {
        throw new Error(`Agent ${id} has invalid configuration`);
    }

    // Claim the sync with one conditional write so parallel requests, even
    // from other colos, start at most one deploy. Rows written in the last
    // 30 seconds (created, edited or synced) are refused without a write.
    const cutoff = new Date(
        Date.now() - CODE_AGENT_SYNC_THROTTLE_SECONDS * 1000,
    );
    const claimed =
        row.updatedAt <= cutoff &&
        (
            await db
                .update(schema.communityEndpoint)
                .set({ updatedAt: new Date() })
                .where(
                    and(
                        eq(schema.communityEndpoint.id, id),
                        eq(schema.communityEndpoint.type, "code_agent"),
                        isNull(schema.communityEndpoint.hiddenAt),
                        lte(schema.communityEndpoint.updatedAt, cutoff),
                    ),
                )
        ).meta.changes === 1;
    if (!claimed) {
        recordRateLimitRefusal(c, "AGENT_SYNC_COOLDOWN");
        throw new HTTPException(429, {
            message: "Agent sync is limited to once every 30 seconds",
        });
    }

    const repository = await resolveCodeAgentRepository(
        c.env,
        config.repository,
    );
    const { deployedCommitSha } = repository;
    const listing = codeAgentListingFields(repository);
    // Explicit sync also refreshes the platform runtime and pinned SDK when
    // the owner's source commit has not changed.
    const source = await loadCodeAgentSource(
        repository.repository,
        deployedCommitSha,
    );
    // Re-check before deploying so an agent deleted, hidden, or banned during
    // GitHub fetches is not uploaded back into the dispatch namespace.
    if (!(await findSyncableCodeAgent(db, id))) {
        throw new HTTPException(404, { message: "Agent not found" });
    }
    await deployCodeAgent(c.env, id, source);
    const updated = await db
        .update(schema.communityEndpoint)
        .set({
            title: listing.title,
            description: listing.description,
            payload: JSON.stringify({
                ...config,
                repository: repository.repository,
                deployedCommitSha,
            }),
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(schema.communityEndpoint.id, id),
                eq(schema.communityEndpoint.type, "code_agent"),
                isNull(schema.communityEndpoint.hiddenAt),
            ),
        );
    if (updated.meta.changes !== 1) {
        // Compensate if the row was deleted or hidden while deployCodeAgent
        // was in flight, preventing an orphaned Worker in CODE_AGENTS.
        await deleteCodeAgent(c.env, id).catch(() => undefined);
        throw new HTTPException(404, { message: "Agent not found" });
    }
    return { updated: true, deployedCommitSha };
}

async function requireAgentWriteAccess(
    db: Db,
    ownerUserId: string,
    name: string,
    visibility: "private" | "public",
    currentId?: string,
): Promise<string | null> {
    const owner = await db.query.user.findFirst({
        columns: { githubId: true, githubUsername: true },
        where: eq(schema.user.id, ownerUserId),
    });
    // Old standalone agents could exist before an owner linked GitHub. Keep
    // those preserved private rows editable after migration; creating a new
    // callable listing or publishing still requires a stable owner slug.
    if (!owner?.githubUsername && (!currentId || visibility === "public")) {
        throw new HTTPException(400, {
            message:
                "Connect GitHub on your account page to create or publish an agent.",
        });
    }
    if (visibility === "public" && !isCommunityEndpointOwnerAllowed(owner)) {
        throw new HTTPException(403, {
            message:
                "Community model publishing requires approval. Agents can stay private for your own use.",
        });
    }
    const existing = await db.query.communityEndpoint.findFirst({
        columns: { id: true },
        where: and(
            eq(schema.communityEndpoint.ownerUserId, ownerUserId),
            eq(schema.communityEndpoint.name, name),
        ),
    });
    if (existing && existing.id !== currentId) {
        // 409 with the existing id, so a client can PATCH it instead of
        // listing every agent to find the one that holds the name.
        throw new HTTPException(409, {
            message: `Community model name is already registered (id: ${existing.id})`,
        });
    }
    return owner?.githubUsername ?? null;
}

export const agentsRoutes = new Hono<Env & AuthEnv>()
    .get(
        "/",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "List Agents",
            description:
                "List managed agents owned by the authenticated account. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Owned agents",
                    content: {
                        "application/json": {
                            schema: resolver(AgentListResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "keys");
            const db = drizzle(c.env.DB, { schema });
            const rows = await db.query.communityEndpoint.findMany({
                where: and(
                    eq(schema.communityEndpoint.ownerUserId, user.id),
                    inArray(schema.communityEndpoint.type, [
                        "prompt_agent",
                        "code_agent",
                    ]),
                ),
                orderBy: (endpoint, { desc }) => [desc(endpoint.createdAt)],
            });
            const ownerGithubUsername = await lookupOwnerGithubUsername(
                db,
                user.id,
            );
            return c.json({
                data: rows.map((row) => toResponse(row, ownerGithubUsername)),
            });
        },
    )
    .get(
        "/:id",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "Get Agent",
            description:
                "Get an agent owned by the authenticated account. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Owned agent",
                    content: {
                        "application/json": {
                            schema: resolver(AgentResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Agent not found" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "keys");
            const db = drizzle(c.env.DB, { schema });
            const row = await requireOwnedAgent(db, c.req.param("id"), user.id);
            const ownerGithubUsername = await lookupOwnerGithubUsername(
                db,
                user.id,
            );
            return c.json(toResponse(row, ownerGithubUsername));
        },
    )
    .post(
        "/",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "Create Agent",
            description:
                "Create a prompt agent or deploy `agent.ts` from a public GitHub repository. Code-agent identity comes from the repository, and public visibility requires community publisher access. Code agents export a default function accepting `{ request, pollinations, mcp }` and return an OpenAI Responses-compatible Response. API keys require `account:keys`.",
            responses: {
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
                200: {
                    description: "Created agent",
                    content: {
                        "application/json": {
                            schema: resolver(AgentResponseSchema),
                        },
                    },
                },
                400: { description: "Invalid agent configuration" },
                409: { description: "Agent name already registered" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        validator("json", CreateAgentSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "community-create", user.id);
            const db = drizzle(c.env.DB, { schema });
            const id = crypto.randomUUID();
            let payload: string;
            let listing: {
                name: string;
                title: string;
                description: string | null;
            };
            let ownerGithubUsername: string | null;
            if (input.type === "code_agent") {
                await ensureModelLimit(db, user.id);
                const repository = await resolveCodeAgentRepository(
                    c.env,
                    input.repository,
                );
                const { deployedCommitSha } = repository;
                listing = codeAgentListingFields(repository);
                ownerGithubUsername = await requireAgentWriteAccess(
                    db,
                    user.id,
                    listing.name,
                    input.visibility,
                );
                const source = await loadCodeAgentSource(
                    repository.repository,
                    deployedCommitSha,
                );
                await deployCodeAgent(c.env, id, source);
                payload = JSON.stringify({
                    repository: repository.repository,
                    deployedCommitSha,
                });
            } else {
                listing = {
                    name: input.name,
                    title: input.title,
                    description: input.description || null,
                };
                ownerGithubUsername = await requireAgentWriteAccess(
                    db,
                    user.id,
                    listing.name,
                    input.visibility,
                );
                await requireValidBaseModel(db, user.id, input.baseModel);
                payload = serializePromptAgentConfig(input);
            }
            const now = new Date();
            // Enforce the same 3-hour public publication cooldown as /my-models.
            const initialVisibility =
                input.visibility === "public"
                    ? {
                          visibility: "private" as const,
                          pendingVisibility: "public" as const,
                          pendingAt: now,
                      }
                    : { visibility: input.visibility };
            let row: AgentRow;
            try {
                row = await insertCommunityModel(db, {
                    id,
                    ownerUserId: user.id,
                    name: listing.name,
                    title: listing.title,
                    description: listing.description,
                    type: input.type,
                    baseUrl:
                        input.type === "code_agent"
                            ? CODE_AGENT_BASE_URL_PLACEHOLDER
                            : PROMPT_AGENT_BASE_URL_PLACEHOLDER,
                    upstreamModel: id,
                    requiredSafetyFeatures: input.requiredSafetyFeatures,
                    payload,
                    ...initialVisibility,
                    createdAt: now,
                    updatedAt: now,
                });
            } catch (error) {
                if (input.type === "code_agent") {
                    await deleteCodeAgent(c.env, id).catch(() => undefined);
                }
                throw error;
            }
            return c.json(toResponse(row, ownerGithubUsername));
        },
    )
    .patch(
        "/:id",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "Update Agent",
            description:
                "Update a prompt agent's configuration or a code agent's visibility and safety policy. Send only the fields to change; the rest keep their current values. A code agent's identity and repository are fixed after creation. API keys require `account:keys`.",
            responses: {
                200: {
                    description: "Updated agent",
                    content: {
                        "application/json": {
                            schema: resolver(AgentResponseSchema),
                        },
                    },
                },
                400: { description: "Invalid agent configuration" },
                409: { description: "Agent name already registered" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Agent not found" },
                429: {
                    description:
                        "Too many agent update requests. Retry after the indicated delay.",
                },
            },
        }),
        validator("json", UpdateAgentEnvelopeSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const input = c.req.valid("json");
            requireAccountPermission(c, "keys");
            const db = drizzle(c.env.DB, { schema });
            const id = c.req.param("id");
            const stored = await requireOwnedAgent(db, id, user.id);
            const current = parseListingPayload(stored.type, stored.payload);
            if (!current) {
                throw new Error(`Agent ${id} has invalid configuration`);
            }
            // Prompt fields left out of the update keep their stored values.
            const parsed =
                stored.type === "code_agent"
                    ? CodeAgentUpdateSchema.safeParse(input)
                    : UpdatePromptAgentSchema.safeParse({
                          ...current,
                          ...input,
                      });
            if (!parsed.success) {
                const issue = parsed.error.issues[0];
                throw new HTTPException(400, {
                    message: issue?.path.length
                        ? `${issue.path.join(".")}: ${issue.message}`
                        : issue?.message,
                });
            }
            const data = parsed.data;
            // Only a changed baseModel is checked, so other edits still save.
            if (
                "baseModel" in data &&
                input.baseModel !== undefined &&
                !(
                    "baseModel" in current &&
                    current.baseModel === data.baseModel
                )
            ) {
                await requireValidBaseModel(db, user.id, data.baseModel);
            }
            const now = new Date();
            const currentVisibility = effectiveCommunityEndpointVisibility(
                stored.visibility,
                stored.pendingVisibility,
                stored.pendingAt,
                now,
            );
            const visibilityUpdate: Partial<
                typeof schema.communityEndpoint.$inferInsert
            > = {};
            if (data.visibility === "private") {
                visibilityUpdate.visibility = "private";
                visibilityUpdate.pendingVisibility = null;
                visibilityUpdate.pendingAt = null;
            } else if (
                data.visibility === "public" &&
                currentVisibility === "private"
            ) {
                visibilityUpdate.visibility = "private";
                visibilityUpdate.pendingVisibility = "public";
                visibilityUpdate.pendingAt = stored.pendingAt ?? now;
            } else if (
                currentVisibility === "public" &&
                stored.visibility !== "public"
            ) {
                visibilityUpdate.visibility = "public";
                visibilityUpdate.pendingVisibility = null;
                visibilityUpdate.pendingAt = null;
            }
            const update: Partial<
                typeof schema.communityEndpoint.$inferInsert
            > = {
                ...visibilityUpdate,
                requiredSafetyFeatures: data.requiredSafetyFeatures,
                updatedAt: now,
            };
            if ("systemPrompt" in data) {
                update.name = data.name;
                update.title = data.title;
                update.description =
                    data.description === undefined
                        ? undefined
                        : data.description || null;
                update.payload = serializePromptAgentConfig({
                    systemPrompt: data.systemPrompt,
                    baseModel: data.baseModel,
                    mcpServers: data.mcpServers,
                });
            }
            const ownerGithubUsername = await requireAgentWriteAccess(
                db,
                user.id,
                update.name ?? stored.name,
                data.visibility ?? currentVisibility,
                id,
            );
            const [row] = await db
                .update(schema.communityEndpoint)
                .set(update)
                .where(
                    and(
                        eq(schema.communityEndpoint.id, id),
                        eq(schema.communityEndpoint.ownerUserId, user.id),
                        eq(schema.communityEndpoint.type, stored.type),
                    ),
                )
                .returning();
            return c.json(toResponse(row, ownerGithubUsername));
        },
    )
    .delete(
        "/:id",
        describeRoute({
            tags: ["🤖 Community Agents"],
            summary: "Delete Agent",
            description:
                "Delete an agent and its model listing. API keys require `account:keys`.",
            responses: {
                429: {
                    description:
                        "Too many requests. Retry after the interval in Retry-After.",
                },
                200: {
                    description: "Deleted agent",
                    content: {
                        "application/json": {
                            schema: resolver(AgentDeleteResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Agent not found" },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "keys");
            await limitAccountAction(c, "deployment-delete", user.id);
            const db = drizzle(c.env.DB, { schema });
            const id = c.req.param("id");
            const stored = await requireOwnedAgent(db, id, user.id);
            await db
                .delete(schema.communityEndpoint)
                .where(
                    and(
                        eq(schema.communityEndpoint.id, id),
                        eq(schema.communityEndpoint.ownerUserId, user.id),
                        eq(schema.communityEndpoint.type, stored.type),
                    ),
                );
            if (stored.type === "code_agent") {
                await deleteCodeAgent(c.env, id).catch((error) => {
                    console.error("Failed to remove code agent Worker", error);
                });
            }
            return c.json({ id });
        },
    );

export const publicAgentSyncRoutes = new Hono<Env>().post(
    "/:id/sync",
    actionRateLimit("agent-sync"),
    // Agent IDs are public and each agent may sync every 30 seconds, so many
    // agents could keep redeploying, each sync spending the shared GitHub
    // installation's quota. One total for all of them, before D1.
    async (c, next) => {
        await limit(c, "ACTION_RATE_LIMITER", "agent-sync:all", 60);
        await next();
    },
    describeRoute({
        tags: ["🤖 Community Agents"],
        summary: "Sync Code Agent",
        description:
            "Deploy the latest `agent.ts` revision and refresh the bundled runtime, even when the source commit is unchanged. The repository binding cannot be changed through this unauthenticated trigger, which is limited to once every 30 seconds.",
        responses: {
            200: {
                description: "Agent synchronized",
                content: {
                    "application/json": {
                        schema: resolver(CodeAgentSyncResponseSchema),
                    },
                },
            },
            404: { description: "Code agent not found" },
            429: { description: "Sync rate limited" },
        },
    }),
    async (c) => c.json(await syncCodeAgent(c, c.req.param("id"))),
);
