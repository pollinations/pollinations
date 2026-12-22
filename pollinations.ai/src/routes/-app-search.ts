/**
 * Search-param contract for /apps.
 *
 * Category is a single-select filter, platform a multi-select one and Pollinations
 * Pay a toggle. Ranking is a separate single-select choice: it changes order
 * without hiding apps.
 *
 * Same shape as enter's `model-search.ts` (PR #12458): `as const` whitelists,
 * a typed guard, and empty selections elided so a default view has a clean
 * URL. Lists round-trip as comma-separated values.
 */

import { matchesSearch } from "@pollinations/ui";
import {
    APP_CATEGORIES,
    type AppCategory,
    PLATFORM_LABELS,
} from "../../../shared/app-catalog.ts";
import {
    type DirectoryApp,
    isPollen,
    platformsOf,
} from "../data/publicStats.ts";

export {
    APP_CATEGORIES,
    type AppCategory,
    CATEGORY_LABELS,
} from "../../../shared/app-catalog.ts";

export const APP_SORTS = ["fresh", "buzz"] as const;
export type AppSort = (typeof APP_SORTS)[number];

/**
 * Platforms are stored comma-joined, not as arrays. TanStack serialises an
 * array as JSON, producing unreadable URLs that are difficult to edit or share.
 */
export type AppSearch = {
    category?: AppCategory;
    platform?: string;
    pollen?: true;
    sort?: AppSort;
    q?: string;
};

/** Any platform: the apps decide which ones exist. */
function cleanList(raw: unknown): string | undefined {
    const items =
        typeof raw === "string"
            ? raw.split(",")
            : Array.isArray(raw)
              ? raw.map(String)
              : [];
    const valid = items
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
    // Deduplicate so ?platform=web,web doesn't double-count.
    const unique = [...new Set(valid)];
    return unique.length > 0 ? unique.join(",") : undefined;
}

function cleanValue<T extends string>(
    values: readonly T[],
    raw: unknown,
): T | undefined {
    if (typeof raw !== "string") return undefined;
    const value = raw.trim();
    return values.includes(value as T) ? (value as T) : undefined;
}

export function validateAppSearch(search: Record<string, unknown>): AppSearch {
    // The URL also controls the input; preserve whitespace while typing.
    const q = typeof search.q === "string" ? search.q : "";
    // On or off: an old link with pollen=false shows every app.
    const pollen =
        search.pollen === true || search.pollen === "true" ? true : undefined;
    const sort = cleanValue(APP_SORTS, search.sort);
    return {
        category: cleanValue(APP_CATEGORIES, search.category),
        platform: cleanList(search.platform),
        pollen,
        // Fresh is the default, so keep the default URL clean.
        sort: sort === "fresh" ? undefined : sort,
        q: q === "" ? undefined : q,
    };
}

/** Within an axis it's OR; across axes it's AND. An empty axis is no constraint. */
export function matchesApp(app: DirectoryApp, search: AppSearch) {
    const { q, category, platform, pollen } = search;
    if (category && category !== app.category?.toLowerCase()) return false;
    if (platform) {
        const wanted = platform.split(",");
        if (!platformsOf(app).some((own) => wanted.includes(own))) return false;
    }
    if (pollen && !isPollen(app)) return false;
    return matchesSearch(q ?? "", [
        app.name,
        app.description,
        app.github_username,
    ]);
}

// A Map, since links can ask for a platform named like an object's own method.
const platformLabels = new Map<string, string>(Object.entries(PLATFORM_LABELS));

/**
 * The platforms of the category's apps, the most common first. Those the other
 * filters leave without apps are greyed out.
 */
export function platformOptions(apps: DirectoryApp[], search: AppSearch) {
    const { category, platform, ...others } = search;
    const selected = platform?.split(",") ?? [];
    const counts = new Map<string, number>();
    const available = new Set(selected);
    for (const app of apps) {
        if (!matchesApp(app, { category })) continue;
        const matching = matchesApp(app, others);
        for (const value of platformsOf(app)) {
            counts.set(value, (counts.get(value) ?? 0) + 1);
            if (matching) available.add(value);
        }
    }
    for (const value of selected) if (!counts.has(value)) counts.set(value, 0);
    return [...counts]
        .sort(([, a], [, b]) => b - a)
        .map(([value]) => ({
            value,
            label:
                platformLabels.get(value) ??
                value.charAt(0).toUpperCase() + value.slice(1),
            disabled: !available.has(value),
        }));
}
