import {
    isModelReliable,
    type ModelHealth,
    modelHealthFromRow,
    modelHealthLookup,
} from "@shared/model-health.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import {
    type ModelListHeaders,
    type ModelListQueryParams,
    splitList,
} from "@/schemas/models.ts";
import type { GenerationModelEntry } from "../model-registry.ts";
import {
    fetchCatalogHealthRows,
    fetchModelHealthRows,
} from "./model-status.ts";

type HealthLookup = (
    entry: GenerationModelEntry,
) => ModelHealth & { listed: boolean };
const isCommunity = (entry: GenerationModelEntry) => entry.info.community;

// Listing memory: the community models hidden at the last check, so a hidden
// model returns only above RELIST_PERCENT instead of flipping daily on sample
// noise. Without it every model is judged as if it were listed.
export const HIDDEN_COMMUNITY_MODELS_KEY = "community-models:hidden";

function readHiddenModels(env: Pick<CloudflareBindings, "KV">) {
    return env.KV.get<string[]>(HIDDEN_COMMUNITY_MODELS_KEY, {
        type: "json",
        cacheTtl: 60,
    });
}

// Run by the 5-minute cron. Writes only when the hidden set changes. A failed
// read throws instead of resetting the memory.
export async function updateHiddenCommunityModels(
    env: Pick<CloudflareBindings, "KV">,
): Promise<void> {
    const [rows, before] = await Promise.all([
        fetchCatalogHealthRows(),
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
    if (hidden.join("\n") !== [...wasHidden].sort().join("\n"))
        await env.KV.put(HIDDEN_COMMUNITY_MODELS_KEY, JSON.stringify(hidden));
}

// A missing feed must not turn discovery into a 502 or label a model
// healthy; an empty row set makes every lookup resolve to "unknown".
export async function getModelHealthLookup(
    env: Pick<CloudflareBindings, "KV">,
    entries: GenerationModelEntry[],
): Promise<HealthLookup> {
    const community = entries.some(isCommunity);
    const official = entries.some((entry) => !isCommunity(entry));
    const [catalogRows, officialRows, hiddenModels] = await Promise.all([
        (community ? fetchCatalogHealthRows() : Promise.resolve([])).catch(
            (error) => {
                console.warn("Community catalog health unavailable", error);
                return [];
            },
        ),
        (official ? fetchModelHealthRows() : Promise.resolve([])).catch(
            (error) => {
                console.warn("Official model health unavailable", error);
                return [];
            },
        ),
        (community ? readHiddenModels(env) : Promise.resolve(null)).catch(
            (error) => {
                console.warn("Community listing memory unavailable", error);
                return null;
            },
        ),
    ]);
    const communityHealth = modelHealthLookup(catalogRows);
    const officialHealth = modelHealthLookup(officialRows);
    const wasHidden = new Set(hiddenModels);
    return (entry) => {
        const health: ModelHealth = entry.baseModelMissing
            ? { status: "down", requests: 0, successRate: 0 }
            : (isCommunity(entry) ? communityHealth : officialHealth)(
                  entry.id,
                  entry.eventType.replace("generate.", ""),
              );
        // Official and owner-only private models are never filtered.
        const listed =
            !isCommunity(entry) ||
            entry.communityEndpoint?.visibility === "private" ||
            isModelReliable(
                health.successRate,
                health.requests,
                wasHidden.has(entry.id),
            );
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
    const filtered = entries.filter(({ info }) => {
        if (source !== undefined && info.community !== (source === "community"))
            return false;
        if (query.agent !== undefined && Boolean(info.agent) !== agent)
            return false;
        if (query.category !== undefined && info.category !== query.category)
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

    const lookup = await getModelHealthLookup(c.env, filtered);
    const reliability =
        query.reliability ??
        headers["pollinations-model-reliability"] ??
        "reliable";
    const reliable = filtered
        .map((entry) => attachModelHealth(entry, lookup))
        .filter((entry) => reliability === "all" || entry.info.health?.listed);
    return query.limit === undefined
        ? reliable
        : reliable.slice(0, query.limit);
}
