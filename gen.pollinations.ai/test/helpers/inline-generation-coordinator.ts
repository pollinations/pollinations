import type { GenerationJob } from "@/middleware/generation-deduplication.ts";
import { executeGeneration } from "@/utils/execute-generation.ts";

/** Keeps provider mocks in one isolate while exercising the real middleware. */
export function withInlineGenerationCoordinator(
    bindings: CloudflareBindings,
): CloudflareBindings {
    const coordinated = { ...bindings } as CloudflareBindings;
    const active = new Map<
        string,
        { execution: ReturnType<typeof executeGeneration>; ranFor: string }
    >();
    coordinated.GENERATION_COORDINATOR = {
        getByName(name: string) {
            return {
                async startAndWait(
                    job: GenerationJob,
                    body?: ReadableStream<Uint8Array>,
                ) {
                    let run = active.get(name);
                    if (!run) {
                        // Register at once, as the real coordinator does,
                        // so concurrent joiners share it.
                        run = {
                            execution: executeGeneration(
                                job,
                                body,
                                coordinated,
                            ),
                            ranFor: job.requestId,
                        };
                        active.set(name, run);
                    } else {
                        await body?.cancel();
                    }
                    try {
                        const completed = await run.execution;
                        await completed.settlement;
                        // Like the real coordinator, a failure names whose
                        // request it ran for.
                        return completed.result.status === "failed"
                            ? { ...completed.result, ranFor: run.ranFor }
                            : completed.result;
                    } finally {
                        if (active.get(name) === run) {
                            active.delete(name);
                        }
                    }
                },
            } as never;
        },
    } as never;
    return coordinated;
}
