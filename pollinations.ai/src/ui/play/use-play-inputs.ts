import {
    type Dispatch,
    type SetStateAction,
    useCallback,
    useState,
} from "react";

type SearchValue = string | undefined;
type Search = Record<string, SearchValue>;

export type PlayInputsOptions<Values extends Search> = {
    /** The /play search the page opened with. */
    search: Values;
    /** Input keys the Playground owns in the URL. */
    keys: readonly (keyof Values & string)[];
    /** Replaces those keys in the URL, keeping the rest of the search. */
    onSearch: (update: Values) => void;
    /** Keys that keep an empty value in the URL for these inputs. */
    keepEmptyWhen?: (values: Values) => readonly (keyof Values & string)[];
};

export type PlayInputs<Values extends Search> = {
    params: Values;
    setParams: Dispatch<SetStateAction<Values>>;
    setParam: (key: keyof Values & string, value: SearchValue) => void;
    /** Writes these inputs to the URL and remembers them for the next visit. */
    showInUrl: (values: Values) => void;
};

/** Inputs survive a Connect round-trip, so a bare /play returns to them. */
let remembered: Search = {};

/** Test seam: forget what a previous Playground visit left behind. */
export function forgetPlayInputs(): void {
    remembered = {};
}

/**
 * The Playground's input state: a URL with Play keys wins, a bare /play
 * restores the last inputs, and every change is mirrored back into the URL.
 */
export function usePlayInputs<Values extends Search>({
    search,
    keys,
    onSearch,
    keepEmptyWhen,
}: PlayInputsOptions<Values>): PlayInputs<Values> {
    const [params, setParams] = useState<Values>(
        () =>
            (keys.some((key) => search[key] !== undefined)
                ? Object.fromEntries(keys.map((key) => [key, search[key]]))
                : remembered) as Values,
    );

    const showInUrl = useCallback(
        (values: Values) => {
            const keepEmpty = new Set<string>(keepEmptyWhen?.(values) ?? []);
            remembered = values;
            onSearch(
                Object.fromEntries(
                    keys.map((key) => [
                        key,
                        values[key] ||
                            (keepEmpty.has(key) ? values[key] : undefined),
                    ]),
                ) as Values,
            );
        },
        [keys, onSearch, keepEmptyWhen],
    );

    const setParam = useCallback(
        (key: keyof Values & string, value: SearchValue) => {
            setParams((previous) => ({ ...previous, [key]: value }));
        },
        [],
    );

    return { params, setParams, setParam, showInUrl };
}
