import { isUserBanned } from "@shared/auth/ban.ts";
import { isOfficialAgentPublisherGithubId } from "@shared/auth/official-agent-publishers.ts";
import {
    communityResponsesUrl,
    validateCommunityEndpointUrl,
} from "@shared/community-endpoint-urls.ts";
import {
    type CommunityEndpointRuntime,
    communityEndpointPrices,
    communityModelDefinition,
    communityModelId,
    effectiveCommunityEndpointVisibility,
    parseListingPayload,
    resolveEffectiveProxyListing,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import {
    type ModelInfo,
    modelInfoFromDefinition,
} from "@shared/registry/model-info.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AgentCatalogConfig } from "./agent-catalog.ts";
import type { CommunityCatalog } from "./durable-objects/CommunityCatalog.ts";

export type CommunityModelRegistryEntry = {
    id: string;
    aliases: string[];
    info: ModelInfo;
    definition: ModelDefinition;
    communityEndpoint: CommunityEndpointRuntime;
    agentConfig?: AgentCatalogConfig;
};

export type CommunityModelEnv = Pick<
    CloudflareBindings,
    "DB" | "KV" | "COMMUNITY_CATALOG"
>;

// The minute cron refreshes this shared catalog before expiry. Request-driven
// expiry alone fans out the full-table query across KV's cached misses.
// Bump the version when the entry shape changes.
export const COMMUNITY_CATALOG_CACHE_KEY = "community-catalog:v3";
export function communityCatalog(env: CommunityModelEnv) {
    return env.COMMUNITY_CATALOG.getByName(
        "catalog",
    ) as DurableObjectStub<CommunityCatalog>;
}

export type CommunityModelSnapshot = {
    entries: CommunityModelRegistryEntry[];
    expiresAt: number;
};

const CATALOG_READ_WAIT_MS = 2_000;

export async function getCommunityModelSnapshot(
    env: CommunityModelEnv,
): Promise<CommunityModelSnapshot | null> {
    const deadline = Date.now() + CATALOG_READ_WAIT_MS;
    async function read() {
        const cached = await env.KV.get<CommunityModelSnapshot>(
            COMMUNITY_CATALOG_CACHE_KEY,
            { type: "json", cacheTtl: 30 },
        ).catch(() => null);
        if (cached && cached.expiresAt > Date.now()) return cached;
        if (Date.now() >= deadline) return null;
        // A location can still cache a KV miss after another one publishes.
        const response = await communityCatalog(env).read(deadline);
        const snapshot = await response?.json<CommunityModelSnapshot>();
        return snapshot && snapshot.expiresAt > Date.now() ? snapshot : null;
    }

    return waitForCatalogRead(read(), deadline);
}

/** The edge and the shared coordinator use the same caller deadline. */
export async function waitForCatalogRead<T>(
    read: Promise<T>,
    deadline: number,
): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            read,
            new Promise<null>((resolve) => {
                timer = setTimeout(
                    () => resolve(null),
                    Math.max(0, deadline - Date.now()),
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export async function resetCommunityModelRegistryCache(
    env: CommunityModelEnv,
): Promise<void> {
    await env.KV.delete(COMMUNITY_CATALOG_CACHE_KEY);
}

export async function queryCommunityModelRegistryEntries(
    dbBinding: CloudflareBindings["DB"],
): Promise<CommunityModelRegistryEntry[]> {
    const db = drizzle(dbBinding, { schema });
    const rows = await db
        .select({
            id: schema.communityEndpoint.id,
            ownerUserId: schema.communityEndpoint.ownerUserId,
            banned: schema.user.banned,
            banExpires: schema.user.banExpires,
            ownerGithubUsername: schema.user.githubUsername,
            ownerGithubId: schema.user.githubId,
            providerName: schema.user.communityProviderName,
            providerUrl: schema.user.communityProviderUrl,
            providerIconUrl: schema.user.communityProviderIconUrl,
            name: schema.communityEndpoint.name,
            title: schema.communityEndpoint.title,
            description: schema.communityEndpoint.description,
            type: schema.communityEndpoint.type,
            baseUrl: schema.communityEndpoint.baseUrl,
            upstreamModel: schema.communityEndpoint.upstreamModel,
            requiredSafetyFeatures:
                schema.communityEndpoint.requiredSafetyFeatures,
            payload: schema.communityEndpoint.payload,
            pendingPayload: schema.communityEndpoint.pendingPayload,
            pendingVisibility: schema.communityEndpoint.pendingVisibility,
            pendingAt: schema.communityEndpoint.pendingAt,
            visibility: schema.communityEndpoint.visibility,
            createdAt: schema.communityEndpoint.createdAt,
        })
        .from(schema.communityEndpoint)
        .innerJoin(
            schema.user,
            eq(schema.communityEndpoint.ownerUserId, schema.user.id),
        )
        .where(isNotNull(schema.user.githubUsername));
    return rows.flatMap((row): CommunityModelRegistryEntry[] => {
        if (!row.ownerGithubUsername || isUserBanned(row)) return [];
        const baseUrl = row.baseUrl;
        if (!baseUrl || !row.upstreamModel) return [];
        // A destination inside the platform's own zones turns a proxy hop into
        // a request the platform issues to itself; registration refuses these,
        // and a row that predates that rule (or bypassed it) is dropped here
        // rather than served.
        try {
            validateCommunityEndpointUrl(baseUrl);
        } catch {
            return [];
        }
        const modelId = communityModelId(row.ownerGithubUsername, row.name);
        let proxyState: ReturnType<typeof resolveEffectiveProxyListing> | null =
            null;
        if (row.type === "proxy") {
            const currentPayload = parseListingPayload("proxy", row.payload);
            if (!currentPayload) return [];
            proxyState = resolveEffectiveProxyListing({
                visibility: row.visibility,
                payload: currentPayload,
                pendingVisibility: row.pendingVisibility,
                pendingPayload: parseListingPayload(
                    "proxy",
                    row.pendingPayload,
                ),
                pendingAt: row.pendingAt,
            });
        }
        const effectiveVisibility =
            proxyState?.visibility ??
            effectiveCommunityEndpointVisibility(
                row.visibility,
                row.pendingVisibility,
                row.pendingAt,
            );
        const identity = {
            id: row.id,
            ownerUserId: row.ownerUserId,
            modelId,
            name: row.name,
            title: row.title,
            description: row.description,
            providerName: row.providerName,
            providerUrl: row.providerUrl,
            providerIconUrl: row.providerIconUrl,
            baseUrl,
            upstreamModel: row.upstreamModel,
            requiredSafetyFeatures: row.requiredSafetyFeatures,
            visibility: effectiveVisibility,
        };
        // An agent charges nothing of its own and fans out to nothing: the
        // caller pays for whatever it consumes downstream. All agent kinds
        // share empty purchase fields; endpoint agents declare their modalities
        // and gateway per-user rate limit in their payload.
        const agentDefaults = {
            modality: "text" as const,
            imagePricing: "request" as const,
            inputModalities: null,
            paidOnly: false,
            perUserRpm: null,
            fallbacks: [],
            ...communityEndpointPrices({}),
        };
        // Each arm parses its own payload, so the shape is narrowed to the one
        // its type declares. A payload that cannot be read leaves the listing
        // out of the catalog rather than in it half-populated: an entry
        // missing its target would fail at call time, not registration time.
        let communityEndpoint: CommunityEndpointRuntime;
        let agentConfig: AgentCatalogConfig | undefined;
        switch (row.type) {
            case "prompt_agent": {
                const payload = parseListingPayload(
                    "prompt_agent",
                    row.payload,
                );
                if (!payload) return [];
                agentConfig = {
                    baseModel: payload.baseModel,
                    mcpServers: payload.mcpServers,
                };
                communityEndpoint = {
                    ...identity,
                    ...agentDefaults,
                    type: "prompt_agent",
                    baseUrl: communityResponsesUrl(baseUrl),
                    api: "responses",
                };
                break;
            }
            case "code_agent": {
                const payload = parseListingPayload("code_agent", row.payload);
                if (!payload) return [];
                // The catalog's publisher link points at the source
                // repository: for a code agent the code is the provider.
                communityEndpoint = {
                    ...identity,
                    ...agentDefaults,
                    providerName: row.providerName ?? row.ownerGithubUsername,
                    providerUrl: payload.repository,
                    type: "code_agent",
                    api: "responses",
                };
                break;
            }
            case "endpoint_agent": {
                const payload = parseListingPayload(
                    "endpoint_agent",
                    row.payload,
                );
                if (!payload) return [];
                communityEndpoint = {
                    ...identity,
                    ...agentDefaults,
                    perUserRpm: payload.perUserRpm,
                    type: "endpoint_agent",
                    api: payload.api,
                    inputModalities: payload.inputModalities ?? null,
                    outputModalities: payload.outputModalities,
                    capabilities: payload.capabilities,
                };
                break;
            }
            case "proxy": {
                if (!proxyState) return [];
                const payload = proxyState.payload;
                communityEndpoint = {
                    ...identity,
                    type: "proxy",
                    bearerTokenCiphertext: payload.bearerTokenCiphertext,
                    paidOnly: payload.paidOnly,
                    modality: payload.modality,
                    imagePricing: payload.imagePricing,
                    inputModalities: payload.inputModalities,
                    perUserRpm: payload.perUserRpm,
                    fallbacks: payload.fallbacks,
                    advertised: payload.advertised,
                    api: payload.api,
                    ...payload.prices,
                };
            }
        }
        // The stored public configuration survives Private, but private calls
        // are free. Fallback linking compares prices, so a private model only
        // reaches free targets.
        const runtimeEndpoint =
            effectiveVisibility === "private"
                ? {
                      ...communityEndpoint,
                      paidOnly: false,
                      ...communityEndpointPrices({}),
                  }
                : communityEndpoint;
        const definition = communityModelDefinition({
            ...runtimeEndpoint,
            addedDate: row.createdAt.getTime(),
        });
        const isAgent = usesAgentRunToken(communityEndpoint);
        const info = modelInfoFromDefinition(modelId, definition, {
            community: true,
            agent: isAgent,
            verified:
                isAgent && isOfficialAgentPublisherGithubId(row.ownerGithubId),
        });
        // Definitions carry only provider traits. An endpoint agent's own
        // declared traits, such as calling Pollinations models through its
        // tools, are listed as well so catalog filters can find them.
        if (communityEndpoint.type === "endpoint_agent") {
            info.capabilities = [
                ...new Set([
                    ...info.capabilities,
                    ...(communityEndpoint.capabilities ?? []),
                ]),
            ];
        }
        const pendingPayload = proxyState?.pending?.payload ?? null;
        if (
            proxyState?.pending &&
            row.visibility === "public" &&
            pendingPayload
        ) {
            const pendingDefinition = communityModelDefinition({
                ...communityEndpoint,
                paidOnly: pendingPayload.paidOnly,
                imagePricing: pendingPayload.imagePricing,
                ...pendingPayload.prices,
            });
            info.pending_change = {
                effective_at: proxyState.pending.effectiveAt.toISOString(),
                paid_only: pendingPayload.paidOnly,
                pricing: modelInfoFromDefinition(modelId, pendingDefinition)
                    .pricing,
            };
        }
        return [
            {
                id: modelId,
                aliases: definition.aliases,
                info,
                definition,
                communityEndpoint: runtimeEndpoint,
                agentConfig,
            },
        ];
    });
}
