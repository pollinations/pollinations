/**
 * Search-param contract for /apps.
 *
 * Category is a single-select filter, platform a multi-select one and Pollinations
 * Pay a boolean. Ranking is a separate single-select choice: it changes order
 * without hiding apps.
 *
 * Same shape as enter's `model-search.ts` (PR #12458): `as const` whitelists,
 * a typed guard, and empty selections elided so a default view has a clean
 * URL. Lists round-trip as comma-separated values.
 */

import {
    APP_CATEGORIES,
    APP_PLATFORMS,
    type AppCategory,
    PLATFORM_LABELS,
} from "../../../shared/app-catalog.ts";

export {
    APP_CATEGORIES,
    APP_PLATFORMS,
    type AppCategory,
    type AppPlatform,
    CATEGORY_LABELS,
    PLATFORM_LABELS,
} from "../../../shared/app-catalog.ts";

export type AppFilterKey = "platform" | "pollinations-pay";

export function findAppPlatform(value: string) {
    const normalized = value.trim().toLowerCase();
    return APP_PLATFORMS.find(
        (platform) =>
            platform === normalized ||
            PLATFORM_LABELS[platform].toLowerCase() === normalized,
    );
}

export function parseAppFilter(input: string) {
    const keys = ["platform", "pollinations-pay"] as const;
    let key: AppFilterKey | undefined;
    let start = 0;
    let colon = 0;
    let lineBreak = -1;
    // Scan once and retain the last key that starts at a token boundary.
    for (let index = 0; index < input.length; index++) {
        const character = input[index];
        if ("\r\n\u2028\u2029".includes(character)) {
            if (lineBreak !== -1) return;
            lineBreak = index;
        }
        if (character !== ":") continue;
        for (const candidate of keys) {
            const offset = index - candidate.length;
            if (
                offset >= 0 &&
                (offset === 0 || input[offset - 1].trim() === "") &&
                input.slice(offset, index).toLowerCase() === candidate
            ) {
                key = candidate;
                start = offset;
                colon = index;
                break;
            }
        }
    }
    if (!key || (lineBreak !== -1 && lineBreak !== start - 1)) return;
    const value = input.slice(colon + 1).trim();
    // Treat prose as a query unless its multi-word suffix is a known label.
    for (const character of value) {
        if (character.trim() !== "") continue;
        if (key !== "platform" || !findAppPlatform(value)) return;
        break;
    }
    return { key, query: input.slice(0, start).trim(), value };
}

export const APP_SORTS = ["fresh", "buzz"] as const;
export type AppSort = (typeof APP_SORTS)[number];

/**
 * Platforms are stored comma-joined, not as arrays. TanStack serialises an
 * array as JSON, producing unreadable URLs that are difficult to edit or share.
 */
export type AppSearch = {
    category?: AppCategory;
    platform?: string;
    pollen?: boolean;
    sort?: AppSort;
    q?: string;
};

function cleanList<T extends string>(
    values: readonly T[],
    raw: unknown,
): string | undefined {
    const items =
        typeof raw === "string"
            ? raw.split(",")
            : Array.isArray(raw)
              ? raw.map(String)
              : [];
    const valid = items
        .map((item) => item.trim())
        .filter((item): item is T => values.includes(item as T));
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
    const pollen =
        search.pollen === true || search.pollen === "true"
            ? true
            : search.pollen === false || search.pollen === "false"
              ? false
              : undefined;
    const sort = cleanValue(APP_SORTS, search.sort);
    return {
        category: cleanValue(APP_CATEGORIES, search.category),
        platform: cleanList(APP_PLATFORMS, search.platform),
        pollen,
        // Fresh is the default, so keep the default URL clean.
        sort: sort === "fresh" ? undefined : sort,
        q: q === "" ? undefined : q,
    };
}
