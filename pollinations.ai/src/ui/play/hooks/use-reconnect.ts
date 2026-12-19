import { useCallback, useRef } from "react";

/** How many times a dropped request is resent before giving up. */
export const RECONNECT_ATTEMPTS = 3;

// A dropped connection rejects fetch with a TypeError: "Failed to fetch" in
// Chrome, "Load failed" in Safari, "NetworkError…" in Firefox. Gen's own
// 4xx/5xx answers arrive as PollinationsError and are never resent.
export const connectionDropped = (error: unknown) =>
    error instanceof TypeError &&
    /failed to fetch|load failed|network ?error/i.test(error.message);

// A phone that locks its screen suspends the page and drops the request, so
// reconnect once the visitor is back rather than while the network is down.
export const pageVisible = () =>
    new Promise<void>((resolve) => {
        const check = () => {
            if (document.visibilityState !== "visible") return;
            document.removeEventListener("visibilitychange", check);
            resolve();
        };
        document.addEventListener("visibilitychange", check);
        check();
    });

export type UseReconnectOptions = {
    attempts?: number;
    /** Runs between attempts, e.g. to show a reconnect notice. */
    onRetry?: (nextAttempt: number) => void;
};

export type Reconnecting = <T>(send: () => Promise<T>) => Promise<T>;

/**
 * Resends a request when the connection drops mid-flight, with backoff and a
 * wait for the page to become visible again. Resending the identical request
 * joins the generation still running or returns its cached file, so a
 * reconnect is billed once. Anything else is rethrown untouched.
 */
export function useReconnect({
    attempts = RECONNECT_ATTEMPTS,
    onRetry,
}: UseReconnectOptions = {}): Reconnecting {
    const retryRef = useRef(onRetry);
    retryRef.current = onRetry;
    return useCallback(
        async <T>(send: () => Promise<T>) => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await send();
                } catch (error) {
                    if (!connectionDropped(error) || attempt === attempts)
                        throw error;
                    retryRef.current?.(attempt + 1);
                    await new Promise((resolve) =>
                        setTimeout(resolve, attempt * 2000),
                    );
                    await pageVisible();
                }
            }
        },
        [attempts],
    );
}
