import {
    isModelReliable,
    type ModelHealth,
    modelHealthFromRow,
    modelHealthLookup,
} from "@shared/model-health.ts";
import { isFreeModel } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import {
    type ModelListHeaders,
    type ModelListQueryParams,
    splitList,
} from "@/schemas/models.ts";
import type { GenerationModelEntry } from "../model-registry.ts";
import { fetchHealthRows } from "./model-status.ts";

type HealthEnv = Pick<
    CloudflareBindings,
    "KV" | "TINYBIRD_GEN_STATS_READ_TOKEN"
>;

type HealthLookup = (
    entry: GenerationModelEntry,
) => ModelHealth & { listed: boolean };
const isCommunity = (entry: GenerationModelEntry) => entry.info.community;

// The public community models the 5-minute cron decided to hide. The cron is
// the one place that applies the relist rule, since it alone knows what was
// hidden before; lists read its verdict and fall back to the stateless rule
// only while the key is missing or unreadable.
export const HIDDEN_COMMUNITY_MODELS_KEY = "community-models:hidden";

// Null for a missing key or a value that is not a string array, so a bad
// value fails open and the cron overwrites it. A failed KV read throws.
async function readHiddenModels(
    env: Pick<CloudflareBindings, "KV">,
): Promise<string[] | null> {
    const text = await env.KV.get(HIDDEN_COMMUNITY_MODELS_KEY, {
        cacheTtl: 60,
    });
    try {
        const value = JSON.parse(text ?? "null");
        return Array.isArray(value) &&
            value.every((id) => typeof id === "string")
            ? value
            : null;
    } catch {
        return null;
    }
}

// Writes when the hidden set changes or the stored one is missing or bad. A
// failed read throws instead of resetting the memory.
export async function updateHiddenCommunityModels(
    env: HealthEnv,
): Promise<void> {
    const [rows, before] = await Promise.all([
        fetchHealthRows(
            env.TINYBIRD_GEN_STATS_READ_TOKEN,
            "model_catalog_health",
        ),
        readHiddenModels(env),
    ]);
    const wasHidden = new Set(before);
    const hidden = rows
        .filter((row) => row.is_rollup && row.model)
        .filter((row) => {
            const health = modelHealthFromRow(row);
            return !isModelReliable(
                health.successRate,
                health.requests,
                wasHidden.has(row.model as string),
            );
        })
        .map((row) => row.model as string)
        .sort();
    if (!before || hidden.join("\n") !== [...wasHidden].sort().join("\n"))
        await env.KV.put(HIDDEN_COMMUNITY_MODELS_KEY, JSON.stringify(hidden));
}

// Every request must be free. Agents are excluded: their own price is zero,
// but the generations they delegate are billed to the caller.
const isFreeEntry = ({ definition, info }: GenerationModelEntry) =>
    isFreeModel(definition) && !info.paid_only && !info.agent;

// A missing feed must not turn discovery into a 502 or label a model
// healthy; an empty row set makes every lookup resolve to "unknown".
export async function getModelHealthLookup(
    env: HealthEnv,
    entries: GenerationModelEntry[],
    minSuccessRate?: number,
): Promise<HealthLookup> {
    const token = env.TINYBIRD_GEN_STATS_READ_TOKEN;
    const community = entries.some(isCommunity);
    const official = entries.some((entry) => !isCommunity(entry));
    const listing = (
        community ? readHiddenModels(env) : Promise.resolve(null)
    ).catch((error) => {
        console.warn("Community listing memory unavailable", error);
        return null;
    });
    const [catalogRows, officialRows, hiddenModels] = await Promise.all([
        (community
            ? listing.then((hidden) =>
                  fetchHealthRows(
                      token,
                      "model_catalog_health",
                      hidden !== null && minSuccessRate === undefined,
                  ),
              )
            : Promise.resolve([])
        ).catch((error) => {
            console.warn("Community catalog health unavailable", error);
            return [];
        }),
        (official
            ? fetchHealthRows(token, "model_health_24h")
            : Promise.resolve([])
        ).catch((error) => {
            console.warn("Official model health unavailable", error);
            return [];
        }),
        listing,
    ]);
    const communityHealth = modelHealthLookup(catalogRows);
    const officialHealth = modelHealthLookup(officialRows);
    const hidden = hiddenModels && new Set(hiddenModels);
    return (entry) => {
        const health: ModelHealth = entry.baseModelMissing
            ? { status: "down", requests: 0, successRate: 0 }
            : (isCommunity(entry) ? communityHealth : officialHealth)(
                  entry.id,
                  entry.eventType.replace("generate.", ""),
              );
        // Official and owner-only private models are never filtered. An agent
        // whose base model is gone has no rows for the cron to judge.
        const listed =
            !isCommunity(entry) ||
            entry.communityEndpoint?.visibility === "private" ||
            (hidden
                ? !entry.baseModelMissing && !hidden.has(entry.id)
                : isModelReliable(health.successRate, health.requests));
        return { ...health, listed };
    };
}

// Shared by the list and single-model routes so both return identical shapes.
export function attachModelHealth(
    entry: GenerationModelEntry,
    lookup: HealthLookup,
): GenerationModelEntry {
    const health = lookup(entry);
    return {
        ...entry,
        info: {
            ...entry.info,
            health: {
                status: health.status,
                success_rate: health.successRate,
                requests: health.requests,
                listed: health.listed,
            },
        },
    };
}

// Discovery only: callers apply access checks before entering this function.
export async function filterCatalogEntries(
    c: Context<Env>,
    entries: GenerationModelEntry[],
): Promise<GenerationModelEntry[]> {
    const query = c.req.valid("query" as never) as ModelListQueryParams;
    const headers = c.req.valid("header" as never) as ModelListHeaders;
    const communitySource =
        query.community === undefined
            ? undefined
            : query.community === "true" || query.community === "1"
              ? "community"
              : "official";
    const source =
        query.source ?? communitySource ?? headers["pollinations-model-source"];
    const words = query.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const capabilities = splitList(query.capabilities ?? "");
    const agent = query.agent === "true" || query.agent === "1";
    const category = query.category ?? query.type;
    const free = query.free === "true" || query.free === "1";
    const filtered = entries.filter((entry) => {
        const { info } = entry;
        if (source !== undefined && info.community !== (source === "community"))
            return false;
        if (query.agent !== undefined && Boolean(info.agent) !== agent)
            return false;
        if (category !== undefined && info.category !== category) return false;
        if (query.free !== undefined && isFreeEntry(entry) !== free)
            return false;
        const have: string[] = info.capabilities ?? [];
        if (!capabilities.every((item) => have.includes(item))) return false;
        const text = [
            info.name,
            ...info.aliases,
            info.title,
            info.description,
            info.publisher,
        ]
            .join(" ")
            .toLowerCase();
        return words.every((word) => text.includes(word));
    });

    const lookup = await getModelHealthLookup(
        c.env,
        filtered,
        query.min_success_rate,
    );
    const reliability =
        query.reliability ??
        headers["pollinations-model-reliability"] ??
        "reliable";
    const reliable = filtered
        .map((entry) => attachModelHealth(entry, lookup))
        .filter((entry) => {
            if (
                !isCommunity(entry) ||
                entry.communityEndpoint?.visibility === "private"
            )
                return true;
            const health = entry.info.health;
            // An explicit cutoff replaces the default reliable threshold and
            // counts only measured traffic: an agent whose base model is gone
            // reports a synthetic 0% from no requests.
            if (query.min_success_rate !== undefined)
                return (
                    !!health?.requests &&
                    health.success_rate != null &&
                    health.success_rate >= query.min_success_rate
                );
            return reliability === "all" || !!health?.listed;
        });
    return query.limit === undefined
        ? reliable
        : reliable.slice(0, query.limit);
}
