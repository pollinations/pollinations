import { matchesSearch } from "@pollinations/ui";
import type { ApiKey } from "./types.ts";

export type KeySort = "created" | "recently-used" | "budget" | "name";

const time = (date?: string | null) => (date ? new Date(date).getTime() : 0);

/** A key without a budget has no cap, so it sorts after every capped key. */
const budgetLeft = (apiKey: ApiKey) =>
    apiKey.pollenBalance ?? Number.POSITIVE_INFINITY;

const compare: Record<KeySort, (a: ApiKey, b: ApiKey) => number> = {
    // Never-used keys count as time 0, so they come last.
    "recently-used": (a, b) => time(b.lastRequest) - time(a.lastRequest),
    budget: (a, b) => budgetLeft(a) - budgetLeft(b),
    created: (a, b) => time(b.createdAt) - time(a.createdAt),
    name: (a, b) =>
        (a.name ?? "").localeCompare(b.name ?? "", undefined, {
            sensitivity: "base",
        }),
};

export function sortKeys(keys: ApiKey[], sort: KeySort): ApiKey[] {
    return [...keys].sort(compare[sort]);
}

/** Keys whose name or key prefix contains every word of the query. */
export function filterKeys(keys: ApiKey[], query: string): ApiKey[] {
    return keys.filter((apiKey) =>
        matchesSearch(query, [apiKey.name, apiKey.start]),
    );
}
