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
    /** Runs once the job is claimed for billing or ended without a charge. */
    onSettled?: () => void;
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
    const job: NonNullable<ReturnType<typeof providerJob.getStore>> = {
        admittedAt: execution.admittedAt ?? Date.now(),
        id,
        async onSubmitted(submitted) {
            await save(submitted);
            id = submitted;
        },
    };
    const settle = async () => {
        if (!id) return;
        await save();
        execution.providerJob = undefined;
        job.onSettled?.();
    };
    let result: T;
    try {
        result = await providerJob.run(job, run);
    } catch (error) {
        await settle();
        throw error;
    }
    // Storage settles a job it may have to download from again.
    if (result && typeof result === "object" && "reopen" in result)
        execution.settleProviderJob = settle;
    else await settle();
    return result;
}
