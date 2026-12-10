import {
    isModelReliable,
    type ModelHealth,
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
import {
    fetchCatalogHealthRows,
    fetchModelHealthRows,
} from "./model-status.ts";

type HealthLookup = (entry: GenerationModelEntry) => ModelHealth;
const isCommunity = (entry: GenerationModelEntry) => entry.info.community;

// No request can cost Pollen. Agents are excluded: their own price is zero,
// but the generations they delegate are billed to the caller.
const isFreeEntry = ({ definition, info }: GenerationModelEntry) =>
    isFreeModel(definition) && !info.paid_only && !info.agent;

// A missing feed must not turn discovery into a 502 or label a model
// healthy; an empty row set makes every lookup resolve to "unknown".
export async function getModelHealthLookup(
    entries: GenerationModelEntry[],
): Promise<HealthLookup> {
    const community = entries.some(isCommunity);
    const official = entries.some((entry) => !isCommunity(entry));
    const [catalogRows, officialRows] = await Promise.all([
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
    ]);
    const communityHealth = modelHealthLookup(catalogRows);
    const officialHealth = modelHealthLookup(officialRows);
    return (entry) =>
        entry.baseModelMissing
            ? { status: "down", requests: 0, successRate: 0 }
            : (isCommunity(entry) ? communityHealth : officialHealth)(
                  entry.id,
                  entry.eventType.replace("generate.", ""),
              );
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
    const free = query.free === "true" || query.free === "1";
    const filtered = entries.filter((entry) => {
        const { info } = entry;
        if (source !== undefined && info.community !== (source === "community"))
            return false;
        if (query.agent !== undefined && Boolean(info.agent) !== agent)
            return false;
        if (query.category !== undefined && info.category !== query.category)
            return false;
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

    const lookup = await getModelHealthLookup(filtered);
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
            return (
                reliability === "all" ||
                isModelReliable(health?.success_rate, health?.requests)
            );
        });
    return query.limit === undefined
        ? reliable
        : reliable.slice(0, query.limit);
}
