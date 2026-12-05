import type { ApiKey } from "./types.ts";

export const KEY_SORTS = [
    "recently-used",
    "budget",
    "created",
    "name",
] as const;
export type KeySort = (typeof KEY_SORTS)[number];

export const KEY_SORT_LABELS: Record<KeySort, string> = {
    "recently-used": "Recently used",
    budget: "Budget left",
    created: "Date created",
    name: "Name",
};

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

/** Keys whose name or key prefix contains the query, ignoring case. */
export function filterKeys(keys: ApiKey[], query: string): ApiKey[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return keys;
    return keys.filter((apiKey) =>
        [apiKey.name, apiKey.start].some((value) =>
            value?.toLowerCase().includes(needle),
        ),
    );
}
