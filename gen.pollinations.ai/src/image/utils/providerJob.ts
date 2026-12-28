import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "hono";
import type { Env } from "../../env.ts";

// Scoped to one provider attempt, including when a fallback serves the request.
export const providerJob = new AsyncLocalStorage<{
    admittedAt: number;
    id?: string;
    /** Price looked up before submitting, saved with the job. */
    unitPrice?: number;
    onSubmitted: (id: string) => Promise<void>;
}>();

export async function runProviderAttempt<T>(
    c: Context<Env>,
    model: string,
    run: () => Promise<T>,
): Promise<T> {
    const execution = c.var.generationExecution;
    const update = execution?.updateProviderJob;
    if (!update) return run();
    let id = execution.providerJob?.id;
    const save = async (submitted?: string) => {
        if (
            await update(
                id,
                submitted
                    ? { id: submitted, model, hold: c.var.walletHold }
                    : undefined,
            ).catch(() => false)
        )
            return;
        // A superseded origin must neither release the active hold nor try a fallback.
        c.var.track.detachedExecutionTracked = true;
        throw new Error("Generation step is no longer active");
    };
    try {
        return await providerJob.run(
            {
                admittedAt: execution.admittedAt ?? Date.now(),
                id,
                async onSubmitted(submitted) {
                    await save(submitted);
                    id = submitted;
                },
            },
            run,
        );
    } finally {
        if (id) {
            await save();
            execution.providerJob = undefined;
        }
    }
}
