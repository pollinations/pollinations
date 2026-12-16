import { useSyncExternalStore } from "react";
import { reconnect } from "./reconnect.ts";
import type { createRunStore } from "./run-store.ts";

export type RunStore<T extends { type: string; url?: string }> = ReturnType<
    typeof createRunStore<T>
>;

export type RunOptions = {
    /** Progress note shown while a dropped request is resent. */
    retryNotice?: (attempt: number, attempts: number) => string;
    errorMessage?: (error: unknown) => string;
};

/** Wrap each request of a run that may be resent after a dropped connection. */
export type Reconnect = <R>(send: () => Promise<R>) => Promise<R>;

/**
 * One generation at a time, held in a store outside React so a run started
 * before the visitor left the page still lands when they come back.
 */
export function useRun<T extends { type: string; url?: string }>(
    store: RunStore<T>,
    { attempts }: { attempts?: number } = {},
) {
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);

    /** `label` names what is running; the returned value becomes the result. */
    async function run(
        label: string,
        send: (reconnect: Reconnect) => Promise<T | undefined>,
        { retryNotice, errorMessage }: RunOptions = {},
    ) {
        store.start(label);
        try {
            const result = await send((request) =>
                reconnect(request, {
                    attempts,
                    onRetry: (attempt, total) =>
                        store.set({ notice: retryNotice?.(attempt, total) }),
                }),
            );
            if (result !== undefined) store.set({ result });
        } catch (error) {
            store.set({
                error: errorMessage
                    ? errorMessage(error)
                    : error instanceof Error
                      ? error.message
                      : "Something went wrong. Please try again.",
            });
        } finally {
            store.set({ running: null, notice: null });
        }
    }

    return { ...state, isRunning: state.running !== null, run };
}

export type UseRunResult = ReturnType<typeof useRun>;
