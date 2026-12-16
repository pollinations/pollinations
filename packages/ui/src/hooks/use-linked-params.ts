import { useState } from "react";

/**
 * Form inputs that can arrive in a link. A URL with any of `keys` wins;
 * without one the remembered inputs come back. Writing them to the URL is left
 * to the caller's router.
 */
export function useLinkedParams<T extends Record<string, unknown>>(
    keys: readonly (keyof T)[],
    search: Partial<T>,
    remembered?: Partial<T>,
) {
    const [params, setParams] = useState<Partial<T>>(() =>
        keys.some((key) => search[key] !== undefined)
            ? (Object.fromEntries(
                  keys.map((key) => [key, search[key]]),
              ) as Partial<T>)
            : (remembered ?? {}),
    );
    function setParam<K extends keyof T>(key: K, value: T[K]) {
        setParams((previous) => ({ ...previous, [key]: value }));
    }
    return { params, setParams, setParam };
}

export type UseLinkedParamsResult = ReturnType<typeof useLinkedParams>;
