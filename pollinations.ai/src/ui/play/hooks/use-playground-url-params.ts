import { useCallback, useState } from "react";
import {
    PLAY_SEARCH_KEYS,
    type PlaySearch,
} from "../../../routes/-play-search";

/** A URL with Play keys wins; a bare /play restores the last inputs. */
export function initialPlayParams(
    urlSearch: PlaySearch,
    restored?: PlaySearch,
): PlaySearch {
    return PLAY_SEARCH_KEYS.some((key) => urlSearch[key] !== undefined)
        ? Object.fromEntries(
              PLAY_SEARCH_KEYS.map((key) => [key, urlSearch[key]]),
          )
        : (restored ?? {});
}

/**
 * The search values one tab writes to the URL. Empty values clear their key,
 * except a decision's own fields, which stay even when blank so the form
 * the visitor is editing round-trips through a Connect redirect.
 */
export function playSearchUrlValues(
    values: PlaySearch,
): Record<(typeof PLAY_SEARCH_KEYS)[number], string | undefined> {
    return Object.fromEntries(
        PLAY_SEARCH_KEYS.map((key) => [
            key,
            values.task === "decide" &&
            ["prompt", "question", "choices", "levels"].includes(key)
                ? values[key]
                : values[key] || undefined,
        ]),
    ) as Record<(typeof PLAY_SEARCH_KEYS)[number], string | undefined>;
}

// Kept in memory so leaving /play and coming back restores the last inputs.
// Connect saves selected files separately for the redirect.
let lastInputs: PlaySearch | undefined;

export type UsePlaygroundUrlParamsOptions = {
    /** The search params the route was opened with. */
    urlSearch: PlaySearch;
    /**
     * Replaces the URL search with the updater's result. Must be stable
     * across renders (memoised on the router's navigate), or the effect
     * syncing inputs to the URL would run on every render.
     */
    replaceSearch: (update: (previous: PlaySearch) => PlaySearch) => void;
};

export function usePlaygroundUrlParams({
    urlSearch,
    replaceSearch,
}: UsePlaygroundUrlParamsOptions) {
    const [params, setParams] = useState<PlaySearch>(() =>
        initialPlayParams(urlSearch, lastInputs),
    );

    const setParam = useCallback((key: keyof PlaySearch, value: string) => {
        setParams((previous) => ({ ...previous, [key]: value }));
    }, []);

    // Writes one tab's inputs and clears the other tab's from the URL.
    const showInUrl = useCallback(
        (values: PlaySearch) => {
            replaceSearch((previous) => ({
                ...previous,
                ...playSearchUrlValues(values),
            }));
        },
        [replaceSearch],
    );

    /** Remembers these inputs for a later visit and shows them in the URL. */
    const rememberInputs = useCallback(
        (values: PlaySearch) => {
            lastInputs = values;
            showInUrl(values);
        },
        [showInUrl],
    );

    return { params, setParams, setParam, showInUrl, rememberInputs };
}
