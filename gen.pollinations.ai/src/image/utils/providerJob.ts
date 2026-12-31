import { AsyncLocalStorage } from "node:async_hooks";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import type { Context } from "hono";
import type { Env } from "../../env.ts";
import type { GenerationCacheVariables } from "../../middleware/generation-cache.ts";

// Scoped to one provider attempt, including when a fallback serves the request.
export const providerJob = new AsyncLocalStorage<{
    admittedAt: number;
    id?: string;
    /** Price looked up before submitting, saved with the job. */
    unitPrice?: number;
    onSubmitted: (
        id: string,
        priceCap?: number,
        overrun?: string,
    ) => Promise<void>;
    /** Throws only when the answer is lost, so the caller can repeat it. */
    onOverrun?: (overrun: string) => Promise<void>;
}>();

type JobContext = {
    var: Pick<GenerationCacheVariables, "generationExecution"> & {
        track?: { detachedExecutionTracked?: boolean };
    };
};

/** A superseded run must neither release the active hold nor try a fallback. */
function stopTracking(c: JobContext): Error {
    if (c.var.track) c.var.track.detachedExecutionTracked = true;
    return new Error("Generation step is no longer active");
}

/**
 * Ends the saved job once it is billed or failed without a charge. Throws when
 * another run took it over. If the answer is lost the job stays with this run,
 * so the coordinator runs it again.
 */
export async function endProviderJob(
    c: JobContext,
    billed?: TinybirdEvent,
): Promise<void> {
    const execution = c.var.generationExecution;
    if (!execution?.providerJob) return;
    const ended = await execution
        .updateProviderJob?.(execution.providerJob.id, undefined, billed)
        .catch(() => undefined);
    if (ended === undefined) throw stopTracking(c);
    execution.providerJob = undefined;
    execution.onJobEnded?.();
    if (!ended) throw stopTracking(c);
}

/** On success the caller decides when to end the job. Dubs wait for billing. */
export async function runProviderAttempt<T>(
    c: Context<Env>,
    model: string,
    run: () => Promise<T>,
): Promise<T> {
    const execution = c.var.generationExecution;
    const update = execution?.updateProviderJob;
    if (!update) return run();
    const job: NonNullable<ReturnType<typeof providerJob.getStore>> = {
        admittedAt: execution.admittedAt ?? Date.now(),
        id: execution.providerJob?.id,
        async onSubmitted(id, priceCap, overrun) {
            const submitted = {
                id,
                model,
                hold: c.var.walletHold,
                priceCap,
                overrun,
            };
            const saved = await update(
                execution.providerJob?.id,
                submitted,
            ).catch(() => undefined);
            // A lost reply can mean the coordinator already saved the purchase.
            if (saved !== false) execution.providerJob = submitted;
            if (!saved) throw stopTracking(c);
        },
        async onOverrun(overrun) {
            const saved = execution.providerJob;
            if (saved) await update(saved.id, { ...saved, overrun });
        },
    };
    try {
        return await providerJob.run(job, run);
    } catch (error) {
        if (!c.var.track?.detachedExecutionTracked) await endProviderJob(c);
        throw error;
    }
}
