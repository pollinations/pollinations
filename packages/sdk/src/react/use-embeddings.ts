import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pollinations } from "../client.js";
import type {
    EmbeddingInput,
    EmbeddingsOptions,
    EmbeddingsResponse,
} from "../types.js";
import { PollinationsError } from "../types.js";
import { useAuth } from "./hooks.js";

/**
 * Vector embeddings for text or multimodal input. `run(input, options?)`.
 * Returns the same `{ data, isLoading, error, run, rerun, cancel }` shape as
 * the other generation hooks, and uses the signed-in user's key.
 */
export function useEmbeddings() {
    const { apiKey, logout } = useAuth();
    const [data, setData] = useState<EmbeddingsResponse | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<Error | null>(null);
    const controllerRef = useRef<AbortController | null>(null);
    const lastArgsRef = useRef<{
        input: EmbeddingInput;
        options?: EmbeddingsOptions;
    } | null>(null);

    const cancel = useCallback(() => {
        controllerRef.current?.abort();
        controllerRef.current = null;
        setIsLoading(false);
    }, []);

    // A key change resets state and aborts the request in flight.
    useEffect(() => {
        lastArgsRef.current = null;
        setData(null);
        setError(null);
        return cancel;
    }, [apiKey, cancel]);

    const run = useCallback(
        async (input: EmbeddingInput, options?: EmbeddingsOptions) => {
            controllerRef.current?.abort();
            const controller = new AbortController();
            controllerRef.current = controller;
            lastArgsRef.current = { input, options };
            setIsLoading(true);
            setError(null);
            const callerSignal = options?.signal;
            const abort = () => controller.abort();
            try {
                if (callerSignal?.aborted) {
                    abort();
                    return;
                }
                callerSignal?.addEventListener("abort", abort, {
                    once: true,
                });
                if (!apiKey) {
                    throw new Error("Log in to Pollinations to generate");
                }
                const result = await new Pollinations({
                    apiKey,
                }).embeddings(input, { ...options, signal: controller.signal });
                if (!controller.signal.aborted) setData(result);
            } catch (err) {
                if (controller.signal.aborted) return;
                if (err instanceof PollinationsError && err.status === 401) {
                    logout();
                }
                setData(null);
                setError(
                    err instanceof Error
                        ? err
                        : new Error(String(err)),
                );
            } finally {
                callerSignal?.removeEventListener("abort", abort);
                if (controllerRef.current === controller) {
                    controllerRef.current = null;
                    setIsLoading(false);
                }
            }
        },
        [apiKey, logout],
    );

    const rerun = useCallback(() => {
        const previous = lastArgsRef.current;
        if (!previous) return Promise.resolve();
        const { signal: _signal, ...rest } = previous.options ?? {};
        return run(previous.input, rest);
    }, [run]);

    return useMemo(
        () => ({ data, isLoading, error, run, rerun, cancel }),
        [data, isLoading, error, run, rerun, cancel],
    );
}

/** Alias for `useEmbeddings`. */
export const useEmbeddingsGeneration = useEmbeddings;
