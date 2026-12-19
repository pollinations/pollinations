import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import {
    PLAY_SEARCH_KEYS,
    type PlaySearch,
} from "../../../routes/-play-search";

// Kept in memory so leaving /play and coming back restores the last inputs,
// result and any run still in flight. Connect saves selected files for the redirect.
let lastInputs: PlaySearch | undefined;

export type UsePlayInputsValue = {
    params: PlaySearch;
    setParams: React.Dispatch<React.SetStateAction<PlaySearch>>;
    /** Set one input, leaving the rest untouched. */
    setParam: (key: keyof PlaySearch, value: string) => void;
    /** Write one tab's inputs to the URL, clearing the other tab's keys. */
    showInUrl: (values: PlaySearch) => void;
    /** Remember the inputs across page visits and mirror them to the URL. */
    rememberInputs: (values: PlaySearch) => void;
};

/**
 * The playground's URL-driven inputs. A URL with Play keys wins on first
 * load; a bare /play restores the last in-memory inputs. Updates flow back
 * through `rememberInputs`, which keeps the address bar a shareable
 * description of the current tab.
 */
export function usePlayInputs(): UsePlayInputsValue {
    const urlSearch = useSearch({ from: "/play" });
    const navigate = useNavigate({ from: "/play" });
    const [params, setParams] = useState<PlaySearch>(() =>
        PLAY_SEARCH_KEYS.some((key) => urlSearch[key] !== undefined)
            ? Object.fromEntries(
                  PLAY_SEARCH_KEYS.map((key) => [key, urlSearch[key]]),
              )
            : (lastInputs ?? {}),
    );

    function setParam(key: keyof PlaySearch, value: string) {
        setParams((previous) => ({ ...previous, [key]: value }));
    }

    // Writes one tab's inputs and clears the other tab's from the URL.
    const showInUrl = useCallback(
        (values: PlaySearch) => {
            void navigate({
                replace: true,
                // Typing must not scroll the page.
                resetScroll: false,
                search: (prev) => ({
                    ...prev,
                    ...Object.fromEntries(
                        PLAY_SEARCH_KEYS.map((key) => [
                            key,
                            values.task === "decide" &&
                            [
                                "prompt",
                                "question",
                                "choices",
                                "levels",
                            ].includes(key)
                                ? values[key]
                                : values[key] || undefined,
                        ]),
                    ),
                }),
            });
        },
        [navigate],
    );

    const rememberInputs = useCallback(
        (values: PlaySearch) => {
            lastInputs = values;
            showInUrl(values);
        },
        [showInUrl],
    );

    return { params, setParams, setParam, showInUrl, rememberInputs };
}
