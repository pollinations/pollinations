import {
    type CommunityEndpointRuntime,
    canAccessCommunityModel,
    communityEndpointSupportedEndpoints,
} from "@shared/community-endpoints.ts";
import { DEFAULT_AUDIO_MODEL } from "@shared/registry/audio.ts";
import { DEFAULT_EMBEDDING_MODEL } from "@shared/registry/embeddings.ts";
import { DEFAULT_IMAGE_MODEL } from "@shared/registry/image.ts";
import {
    type ModelInfo,
    modelInfoFromDefinition,
} from "@shared/registry/model-info.ts";
import { DEFAULT_3D_MODEL } from "@shared/registry/model3d.ts";
import { DEFAULT_REALTIME_MODEL } from "@shared/registry/realtime.ts";
import {
    type Category,
    getModels,
    getRegistryModelDefinition,
    isVisibleModelDefinition,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import { DEFAULT_DECISION_MODEL } from "@shared/schemas/decisions.ts";
import type { EventType } from "@shared/schemas/generation-event.ts";
import {
    type AgentCatalogConfig,
    applyAgentMetadata,
} from "./agent-catalog.ts";
import {
    type CommunityModelEnv,
    type CommunityModelRegistryEntry,
    getCommunityModelSnapshot,
    resetCommunityModelRegistryCache,
} from "./community-models.ts";
import { linkFallbackEntries } from "./fallback.ts";
import { mediaPromptRoute } from "./media/prompt-route.ts";

const RETIRED_QWEN_THINKING_IDS = new Set([
    "qwen/qwen3-vl-235b-a22b-thinking",
    "qwen3-vl-pro",
    "qwen3-vl-235b",
    "qwen3-vl-235b-a22b-thinking",
    "qwen-vl-pro",
    "qwen-vision-pro",
]);

const MODELS_LINK =
    "See https://gen.pollinations.ai/v1/models for current models.";
const STEP = 'Use "stepfun/step-3.7-flash" instead.';
const MIMO = 'Use "xiaomi/mimo-v2.6-flash" instead.';

// Gone from OpenRouter; no successful request in December 2026.
const RETIRED_OPENROUTER_HINTS = new Map([
    ["poolside/laguna-s-2.1", MODELS_LINK],
    ["laguna-s-2.1", MODELS_LINK],
    ["laguna-s2.1", MODELS_LINK],
    ["poolside-laguna-s-2.1", MODELS_LINK],
    ["laguna", MODELS_LINK],
    ["meituan/longcat-2.0", MODELS_LINK],
    ["longcat-2.0", MODELS_LINK],
    ["longcat-2", MODELS_LINK],
    ["longcat", MODELS_LINK],
    ["stepfun/step-3.5-flash", STEP],
    ["stepfun-3.5-flash", STEP],
    ["step-flash-3.5", STEP],
    ["step-3.5-flash", STEP],
    ["xiaomi/mimo-v2.5", MIMO],
    ["mimo", MIMO],
    ["mimo-2.5", MIMO],
    ["mimo-v2.5", MIMO],
]);

export function getRetiredModelMessage(model: string): string | undefined {
    if (RETIRED_QWEN_THINKING_IDS.has(model)) {
        return `Model "${model}" has been retired. Use "qwen/qwen3.7-plus" instead.`;
    }
    const hint = RETIRED_OPENROUTER_HINTS.get(model);
    if (hint) return `Model "${model}" has been retired. ${hint}`;
}

const REGISTRY_TTL_MS = 30_000;
// A static-only registry is cached briefly so the community models come back
// seconds after the shared snapshot recovers, instead of being missing for a full TTL.
const DEGRADED_REGISTRY_TTL_MS = 5_000;
const TEXT_MODEL_ENDPOINTS = [
    "/v1/chat/completions",
    "/text",
    "/text/{prompt}",
];
const IMAGE_MODEL_ENDPOINTS = [
    "/v1/images/generations",
    "/v1/images/edits",
    "/image/{prompt}",
];
const VIDEO_MODEL_ENDPOINTS = [
    "/v1/images/generations",
    "/image/{prompt}",
    "/video/{prompt}",
];
const MODEL3D_ENDPOINTS = ["/3d/{prompt}"];
const CATEGORY_ORDER: Record<Category, number> = {
    text: 0,
    decision: 1,
    image: 2,
    video: 3,
    "3d": 4,
    audio: 5,
    realtime: 6,
    embedding: 7,
};
const DEFAULT_MODEL_BY_CATEGORY: Partial<Record<Category, string>> = {
    text: DEFAULT_TEXT_MODEL,
    decision: DEFAULT_DECISION_MODEL,
    image: DEFAULT_IMAGE_MODEL,
    "3d": DEFAULT_3D_MODEL,
    audio: DEFAULT_AUDIO_MODEL,
    realtime: DEFAULT_REALTIME_MODEL,
    embedding: DEFAULT_EMBEDDING_MODEL,
};

export type GenerationModelEntry = {
    id: string;
    aliases: string[];
    eventType: EventType;
    supportedEndpoints: string[];
    definition: ModelDefinition;
    info: ModelInfo;
    communityEndpoint?: CommunityEndpointRuntime;
    agentConfig?: AgentCatalogConfig;
    // A hosted agent whose base model is gone cannot run: it counts as down.
    baseModelMissing?: boolean;
    visible: boolean;
    // Entries that serve this model when its own upstream fails, in declared
    // order. A fallback's own list is not followed, so routing stays depth one.
    fallbackEntries?: GenerationModelEntry[];
};

export type GenerationModelRegistry = {
    resolve: (model: string) => GenerationModelEntry | null;
    visibleEntries: (
        callerUserId?: string,
        appOwnerId?: string,
    ) => GenerationModelEntry[];
};

export function isModelVisibleToCaller(
    entry: GenerationModelEntry,
    userId?: string,
    appOwnerId?: string,
): boolean {
    return (
        entry.visible ||
        (entry.communityEndpoint !== undefined &&
            isVisibleModelDefinition(entry.definition) &&
            canAccessCommunityModel(
                entry.communityEndpoint,
                userId,
                appOwnerId,
            ))
    );
}

type CachedRegistry = {
    dbBinding: CloudflareBindings["DB"] | undefined;
    kvBinding: CloudflareBindings["KV"];
    expiresAt: number;
    // When the community snapshot behind this registry expires; undefined
    // for a static-only registry.
    communityExpiresAt?: number;
    registry: GenerationModelRegistry;
};

let cachedRegistry: CachedRegistry | null = null;

function eventTypeForCategory(category: Category): EventType {
    if (category === "audio") return "generate.audio";
    if (category === "embedding") return "generate.embedding";
    if (category === "realtime") return "generate.realtime";
    // Decision models are billed, cached and tracked as text, the way video
    // shares image events.
    if (category === "text" || category === "decision") return "generate.text";
    return "generate.image";
}

function supportedEndpointsForCategory(category: Category): string[] {
    if (category === "text" || category === "decision") {
        return TEXT_MODEL_ENDPOINTS;
    }
    if (category === "audio") return ["/audio/{text}", "/v1/audio/speech"];
    if (category === "embedding") return ["/v1/embeddings"];
    if (category === "realtime") return ["/realtime", "/v1/realtime"];
    // Video and 3D models share the image billing event but are served by
    // their own native routes.
    if (category === "video") return VIDEO_MODEL_ENDPOINTS;
    if (category === "3d") return MODEL3D_ENDPOINTS;
    return IMAGE_MODEL_ENDPOINTS;
}

const STATIC_ENTRIES: GenerationModelEntry[] = getModels().map((modelName) => {
    const definition = getRegistryModelDefinition(modelName);
    const eventType = eventTypeForCategory(definition.category);
    const endpoints =
        definition.supportedEndpoints ??
        supportedEndpointsForCategory(definition.category);
    // Only image models can consume a source image, so others must not
    // advertise `/v1/images/edits`.
    const supportedEndpoints = definition.inputModalities?.includes("image")
        ? endpoints
        : endpoints.filter((endpoint) => endpoint !== "/v1/images/edits");
    const info = modelInfoFromDefinition(modelName, definition);
    return {
        id: modelName,
        aliases: definition.aliases,
        eventType,
        supportedEndpoints,
        definition,
        info: { ...info, supported_endpoints: supportedEndpoints },
        visible: isVisibleModelDefinition(definition),
    };
});

function communityEntryToGenerationEntry(
    entry: CommunityModelRegistryEntry,
): GenerationModelEntry {
    const eventType = eventTypeForCategory(entry.definition.category);
    const supportedEndpoints = communityEndpointSupportedEndpoints(
        entry.communityEndpoint.modality,
        entry.definition.inputModalities ?? [],
    );
    return {
        id: entry.id,
        aliases: entry.aliases,
        eventType,
        supportedEndpoints,
        definition: entry.definition,
        info: { ...entry.info, supported_endpoints: supportedEndpoints },
        communityEndpoint: entry.communityEndpoint,
        agentConfig: entry.agentConfig,
        // Public endpoints appear for everyone. Nonpublic endpoints are added
        // back for authorized callers by visibleEntries().
        visible:
            isVisibleModelDefinition(entry.definition) &&
            entry.communityEndpoint.visibility === "public",
    };
}

function compareModelEntries(
    left: GenerationModelEntry,
    right: GenerationModelEntry,
): number {
    const leftCommunity = left.communityEndpoint !== undefined;
    const rightCommunity = right.communityEndpoint !== undefined;
    if (leftCommunity !== rightCommunity) return leftCommunity ? 1 : -1;

    if (!leftCommunity) {
        const categoryDifference =
            CATEGORY_ORDER[left.definition.category] -
            CATEGORY_ORDER[right.definition.category];
        if (categoryDifference !== 0) return categoryDifference;

        const defaultModel =
            DEFAULT_MODEL_BY_CATEGORY[left.definition.category];
        const defaultDifference =
            Number(right.id === defaultModel) -
            Number(left.id === defaultModel);
        if (defaultDifference !== 0) return defaultDifference;

        const alphaDifference =
            Number(left.definition.alpha === true) -
            Number(right.definition.alpha === true);
        if (alphaDifference !== 0) return alphaDifference;
    }

    const addedDateDifference =
        right.definition.addedDate - left.definition.addedDate;
    if (addedDateDifference !== 0) return addedDateDifference;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function buildRegistry(
    sourceEntries: GenerationModelEntry[],
): GenerationModelRegistry {
    // Link on copies: STATIC_ENTRIES is module-level and shared across registry
    // rebuilds, so resolution must never mutate the originals.
    const entries = sourceEntries.map((entry) => {
        const supportedEndpoints = mediaPromptRoute(entry)
            ? [
                  ...new Set([
                      ...entry.supportedEndpoints,
                      "/v1/responses",
                      "/v1/chat/completions",
                  ]),
              ]
            : entry.eventType === "generate.text" &&
                entry.supportedEndpoints.includes("/v1/chat/completions")
              ? // Responses calls a native upstream or adapts to Chat;
                // /v1/messages always runs as a Chat request.
                [
                    ...new Set([
                        ...entry.supportedEndpoints,
                        "/v1/responses",
                        "/v1/messages",
                    ]),
                ]
              : entry.supportedEndpoints;
        // Refresh official metadata once per registry build so dated prices
        // update within the existing cache TTL without getters on every read.
        const info = entry.communityEndpoint
            ? entry.info
            : modelInfoFromDefinition(entry.id, entry.definition);
        return {
            ...entry,
            supportedEndpoints,
            info: { ...info, supported_endpoints: supportedEndpoints },
        };
    });
    // Build lookup keys before presentation sorting so duplicate aliases keep
    // their declaration-order, first-wins resolution behavior.
    const byIdOrAlias = new Map<string, GenerationModelEntry>();
    for (const entry of entries) {
        if (!byIdOrAlias.has(entry.id)) {
            byIdOrAlias.set(entry.id, entry);
        }
    }
    for (const entry of entries) {
        for (const alias of entry.aliases) {
            if (!byIdOrAlias.has(alias)) {
                byIdOrAlias.set(alias, entry);
            }
        }
    }
    applyAgentMetadata(entries, byIdOrAlias);
    linkFallbackEntries(entries, byIdOrAlias);
    entries.sort(compareModelEntries);

    return {
        resolve: (model) => byIdOrAlias.get(model) ?? null,
        visibleEntries: (callerUserId, appOwnerId) =>
            entries.filter((entry) =>
                isModelVisibleToCaller(entry, callerUserId, appOwnerId),
            ),
    };
}

async function loadGenerationModelRegistry(
    env: CommunityModelEnv,
    previous: CachedRegistry | null,
): Promise<Omit<CachedRegistry, "dbBinding" | "kvBinding">> {
    let communityEntries: GenerationModelEntry[] = [];
    let expiresAt: number | undefined;
    let communityExpiresAt: number | undefined;
    try {
        const snapshot = await getCommunityModelSnapshot(env);
        // A stalled read keeps the community models this isolate already
        // has, until their snapshot expires, and tries KV again shortly.
        if (
            snapshot === undefined &&
            previous?.communityExpiresAt &&
            previous.communityExpiresAt > Date.now()
        ) {
            return {
                ...previous,
                expiresAt: Math.min(
                    previous.communityExpiresAt,
                    Date.now() + DEGRADED_REGISTRY_TTL_MS,
                ),
            };
        }
        if (snapshot && snapshot.expiresAt > Date.now()) {
            communityExpiresAt = snapshot.expiresAt;
            communityEntries = snapshot.entries.map(
                communityEntryToGenerationEntry,
            );
            expiresAt = Math.min(
                snapshot.expiresAt,
                Date.now() + REGISTRY_TTL_MS,
            );
        }
    } catch (error) {
        // Community models are additive: every request that resolves a model
        // goes through this registry, so letting a catalog failure escape turns a
        // community-catalog problem into a total gen outage. The realistic
        // trigger is schema skew — a migration lands before the Worker that
        // understands it — which is exactly when the static models are still
        // perfectly servable.
        console.error("Community model registry unavailable", error);
    }
    return {
        registry: buildRegistry([...STATIC_ENTRIES, ...communityEntries]),
        expiresAt: expiresAt ?? Date.now() + DEGRADED_REGISTRY_TTL_MS,
        communityExpiresAt,
    };
}

export async function getGenerationModelRegistry(
    env: CommunityModelEnv,
): Promise<GenerationModelRegistry> {
    if (
        cachedRegistry &&
        cachedRegistry.dbBinding === env.DB &&
        cachedRegistry.kvBinding === env.KV &&
        cachedRegistry.expiresAt > Date.now()
    ) {
        return cachedRegistry.registry;
    }

    // Deliberately no in-flight promise cache: sharing one pending promise
    // across requests hands request A's D1 I/O to requests B..N, and if A is
    // cancelled the promise can never settle, wedging the isolate for good.
    // Requests only read the cron's KV snapshot, never D1.
    const dbBinding = env.DB;
    const kvBinding = env.KV;
    const previous =
        cachedRegistry?.dbBinding === dbBinding &&
        cachedRegistry.kvBinding === kvBinding
            ? cachedRegistry
            : null;
    const loaded = await loadGenerationModelRegistry(env, previous);
    cachedRegistry = { ...loaded, dbBinding, kvBinding };
    return loaded.registry;
}

export async function resetGenerationModelRegistryCache(
    env: CommunityModelEnv,
): Promise<void> {
    cachedRegistry = null;
    await resetCommunityModelRegistryCache(env);
}
