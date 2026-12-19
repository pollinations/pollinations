import { useCallback } from "react";

/** A dropped connection: Chrome's "Failed to fetch", Safari's "Load failed". */
export function connectionDropped(error: unknown): boolean {
    return (
        error instanceof TypeError &&
        /failed to fetch|load failed|network ?error/i.test(error.message)
    );
}

/** Resolves once the page is visible again, e.g. after a phone wakes up. */
export function pageVisible(): Promise<void> {
    return new Promise<void>((resolve) => {
        const check = () => {
            if (document.visibilityState !== "visible") return;
            document.removeEventListener("visibilitychange", check);
            resolve();
        };
        document.addEventListener("visibilitychange", check);
        check();
    });
}

export type ReconnectingRunOptions = {
    /** Total tries, including the first. */
    attempts?: number;
    /** Called before each retry with the attempt that just failed. */
    onRetry?: (attempt: number, attempts: number) => void;
    /** Decides whether an error is worth resending. */
    isDropped?: (error: unknown) => boolean;
    /** Waits until the page can talk to the network again. */
    waitForVisible?: () => Promise<void>;
    /** Backoff before the next attempt, in ms. */
    delayMs?: (attempt: number) => number;
};

/**
 * Sends a request and resends it when the connection drops, up to `attempts`
 * tries. Gen answers 4xx/5xx as a PollinationsError, which is rethrown at once;
 * resending an identical request joins the running generation or returns its
 * cached file, so a reconnect is billed once.
 */
export function useReconnectingRun({
    attempts = 3,
    onRetry,
    isDropped = connectionDropped,
    waitForVisible = pageVisible,
    delayMs = (attempt) => attempt * 2000,
}: ReconnectingRunOptions = {}) {
    return useCallback(
        async <Result>(send: () => Promise<Result>): Promise<Result> => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await send();
                } catch (error) {
                    if (!isDropped(error) || attempt === attempts) throw error;
                    onRetry?.(attempt, attempts);
                    await new Promise((resolve) =>
                        setTimeout(resolve, delayMs(attempt)),
                    );
                    await waitForVisible();
                }
            }
        },
        [attempts, onRetry, isDropped, waitForVisible, delayMs],
    );
}
