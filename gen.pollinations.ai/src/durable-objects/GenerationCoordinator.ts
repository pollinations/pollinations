import { DurableObject } from "cloudflare:workers";
import {
    type HappyWanJob,
    type HappyWanStep,
    syncImageEnvironment,
} from "@/image/handler.ts";
import type { HappyWanPrediction } from "@/image/models/happyWanVideoModel.ts";
import {
    pollReplicateOnce,
    predictionPending,
    REPLICATE_DEADLINE_MS,
} from "@/image/utils/replicateClient.ts";
import type {
    AsyncJobRecord,
    GenerationCacheIdentity,
    GenerationJob,
    GenerationOutcome,
    ProviderJob,
} from "@/middleware/generation-deduplication.ts";
import {
    executeGeneration,
    GENERATION_HANDOFF_HEADER,
    GENERATION_HANDOFF_PATH,
    readHandoffResponse,
} from "@/utils/execute-generation.ts";

// Leave a minute to hand off polling before Cloudflare ends the alarm.
const STEP_MS = 14 * 60_000;
const JOB_KEY = "job";
const ASYNC_KEY = "async";
const ASYNC_TTL_MS = 24 * 60 * 60 * 1_000;
const BODY_KEY_PREFIX = "body:";
const BODY_CHUNK_BYTES = 1_000_000;

type PersistedJob = GenerationJob & {
    bodyChunks: number;
    started: boolean;
    handle?: HappyWanJob;
};

/** Splits a streamed request body into storage-sized values. */
async function readBodyChunks(
    body: ReadableStream<Uint8Array>,
): Promise<Uint8Array[]> {
    const chunks: Uint8Array[] = [];
    let chunk = new Uint8Array(BODY_CHUNK_BYTES);
    let filled = 0;
    const reader = body.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.byteLength; ) {
            const size = Math.min(
                value.byteLength - offset,
                BODY_CHUNK_BYTES - filled,
            );
            chunk.set(value.subarray(offset, offset + size), filled);
            filled += size;
            offset += size;
            if (filled === BODY_CHUNK_BYTES) {
                chunks.push(chunk);
                chunk = new Uint8Array(BODY_CHUNK_BYTES);
                filled = 0;
            }
        }
    }
    // Copy the tail so storage does not serialize the unused buffer.
    if (filled > 0) chunks.push(chunk.slice(0, filled));
    return chunks;
}

function bodyChunkKeys(count: number): string[] {
    return Array.from(
        { length: count },
        (_, index) => `${BODY_KEY_PREFIX}${index}`,
    );
}

async function cacheExists(
    env: CloudflareBindings,
    cache: GenerationCacheIdentity,
): Promise<boolean> {
    return cache.storage === "media"
        ? env.MEDIA.has(cache.key)
        : (await env.TEXT_BUCKET.head(cache.key)) !== null;
}

function unavailable(message: string): GenerationOutcome {
    return {
        status: "failed",
        error: {
            httpStatus: 503,
            headers: [["content-type", "text/plain; charset=UTF-8"]],
            body: new TextEncoder().encode(message),
        },
    };
}

/** The API error's own message, so a refused job reads like a refused request. */
function errorMessage(body: Uint8Array): string {
    const text = new TextDecoder().decode(body);
    try {
        const message = (JSON.parse(text) as { error?: { message?: unknown } })
            .error?.message;
        if (typeof message === "string") return message;
    } catch {}
    return text.slice(0, 500);
}

/**
 * V2 because the first class's namespace was deleted: its objects predated
 * deleteAll() and nothing would wake them to free their storage.
 */
export class GenerationCoordinatorV2 extends DurableObject<CloudflareBindings> {
    private readonly waiters = new Set<(outcome: GenerationOutcome) => void>();
    private step?: {
        nonce: string;
        handoff?: GenerationJob;
        endsAt: number;
        polling: boolean;
    };

    /**
     * The body arrives as a stream: RPC streams it with flow control, while
     * serialized arguments are capped at 32 MiB.
     */
    async startAndWait(
        job: GenerationJob,
        body?: ReadableStream<Uint8Array>,
    ): Promise<GenerationOutcome> {
        let immediate: GenerationOutcome | undefined;
        let wait: Promise<GenerationOutcome> | undefined;

        // External cache I/O must not hold the 30-second concurrency gate.
        // The alarm rechecks a stale miss before executing the admitted job.
        const cachePresent = await cacheExists(this.env, job.cache);
        await this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.ctx.storage.get<PersistedJob>(JOB_KEY);

            if (cachePresent) {
                await body?.cancel();
                if (stored) {
                    await this.clear(stored.bodyChunks, true);
                    // The alarm cancelled above may have died after writing
                    // the cache, so settle its pending async record here.
                    await this.settleCacheHitRecord();
                }
                immediate = { status: "cached" };
                this.resolveWaiters(immediate);
                return;
            }

            if (stored) {
                // Joiners share the owner's persisted body.
                await body?.cancel();
            } else {
                await this.persist(job, body);
            }

            wait = new Promise<GenerationOutcome>((resolve) => {
                this.waiters.add(resolve);
            });
        });

        if (immediate) return immediate;
        if (!wait) throw new Error("Generation waiter was not registered");
        return wait;
    }

    /**
     * Waits on a run that is already admitted, never starting one: a caller
     * whose RPC failed mid-run still receives the outcome it is billed for.
     * Null means no run is left to join.
     */
    async join(
        cache: GenerationCacheIdentity,
    ): Promise<GenerationOutcome | null> {
        if (await cacheExists(this.env, cache)) return { status: "cached" };
        let wait: Promise<GenerationOutcome> | undefined;
        await this.ctx.blockConcurrencyWhile(async () => {
            if (!(await this.ctx.storage.get<PersistedJob>(JOB_KEY))) return;
            wait = new Promise((resolve) => this.waiters.add(resolve));
        });
        return wait ?? null;
    }

    /** Submit without waiting. The existing alarm owns execution and billing. */
    async submit(
        job: GenerationJob,
        body?: ReadableStream<Uint8Array>,
    ): Promise<AsyncJobRecord["status"]> {
        let status: AsyncJobRecord["status"] = "pending";
        const cachePresent = await cacheExists(this.env, job.cache);
        await this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.ctx.storage.get<PersistedJob>(JOB_KEY);
            const previous = await this.readRecord();
            const sameRun = stored && previous?.status === "pending";
            // Every account that submitted this identical request keeps
            // reading the shared record, including when a new run replaces
            // a terminal one.
            const ownerIds = [
                ...new Set([...(previous?.ownerIds ?? []), job.auth.user.id]),
            ];
            status = cachePresent ? "succeeded" : "pending";
            if (cachePresent) {
                await body?.cancel();
                if (stored) await this.clear(stored.bodyChunks, true);
            } else if (stored) {
                await body?.cancel();
            } else {
                await this.persist(job, body);
            }
            await this.ctx.storage.put<AsyncJobRecord>(ASYNC_KEY, {
                ownerIds,
                cache: job.cache,
                status,
                createdAt: sameRun ? previous.createdAt : Date.now(),
                ...(cachePresent && { completedAt: Date.now() }),
            });
            if (cachePresent) {
                await this.ctx.storage.setAlarm(Date.now() + ASYNC_TTL_MS);
                this.resolveWaiters({ status: "cached" });
            }
        });
        return status;
    }

    /** Other accounts see a 404, even if they can guess the request hash. */
    async status(userId: string): Promise<AsyncJobRecord | null> {
        const record = await this.readRecord();
        return record?.ownerIds.includes(userId) ? record : null;
    }

    private async readRecord(): Promise<AsyncJobRecord | null> {
        const record = await this.ctx.storage.get<AsyncJobRecord>(ASYNC_KEY);
        if (!record) return null;
        if (
            Date.now() - (record.completedAt ?? record.createdAt) >=
            ASYNC_TTL_MS
        ) {
            await this.ctx.storage.delete(ASYNC_KEY);
            return null;
        }
        return record;
    }

    /** The public execution route claims the job this alarm handed off. */
    async takeHandoff(nonce: string): Promise<GenerationJob | null> {
        if (this.step?.nonce !== nonce) return null;
        const job = this.step.handoff;
        this.step.handoff = undefined;
        return job ?? null;
    }

    /** Save before polling. Clearing the handle claims settlement for this step
     * only, even if an old origin request outlives its alarm. */
    async updateProviderJob(
        nonce: string,
        expectedId: string | undefined,
        providerJob: ProviderJob | undefined,
    ): Promise<boolean> {
        const job = await this.ctx.storage.get<PersistedJob>(JOB_KEY);
        if (
            !job ||
            this.step?.nonce !== nonce ||
            job.providerJob?.id !== expectedId
        )
            return false;
        this.step.polling = !!providerJob;
        const writes = [this.ctx.storage.put(JOB_KEY, { ...job, providerJob })];
        if (providerJob)
            writes.push(this.ctx.storage.setAlarm(this.step.endsAt));
        await Promise.all(writes);
        return true;
    }

    async alarm(): Promise<void> {
        let stored: PersistedJob | undefined;

        await this.ctx.blockConcurrencyWhile(async () => {
            const job = await this.ctx.storage.get<PersistedJob>(JOB_KEY);
            if (!job) {
                await this.releaseOrExpire(true);
                return;
            }

            // Only a fresh job may submit a new generation.
            stored = job;
            if (!job.started) {
                await this.ctx.storage.put(JOB_KEY, { ...job, started: true });
            }
        });

        if (!stored) return;
        const { bodyChunks, started, handle, ...job } = stored;

        let settlement: Promise<void> | undefined;
        try {
            let video: HappyWanStep | undefined;
            if (handle) {
                const prediction = await this.poll(handle);
                if (!prediction) return;
                // Claim finalization before any fallible output work, including
                // a possible fal fallback. A reset now recovers only from R2.
                if (!(await this.saveHandle(stored, undefined))) return;
                video = {
                    startedAt: handle.startedAt,
                    deadlineAt: handle.deadlineAt,
                    completion: { job: handle, prediction },
                };
            } else if (await cacheExists(this.env, job.cache)) {
                await this.finish({ status: "cached" }, bodyChunks);
                return;
            }
            if (started && !job.providerJob && !handle) {
                await this.finish(
                    unavailable("Detached generation was interrupted"),
                    bodyChunks,
                );
                return;
            }

            const nonce = crypto.randomUUID();
            const endsAt = Date.now() + STEP_MS;
            this.step = { nonce, endsAt, polling: !!job.providerJob };
            // Also wake after a hard cutoff, when the catch below cannot run.
            if (job.providerJob) await this.ctx.storage.setAlarm(endsAt);
            const body = await this.restoreBody(bodyChunks);
            const origin = this.env.GENERATION_EXECUTION_ORIGIN;
            if (job.pollHappyWan) {
                const startedAt = job.admittedAt ?? Date.now();
                video ??= {
                    startedAt,
                    deadlineAt: startedAt + REPLICATE_DEADLINE_MS,
                };
            } else if (origin) {
                this.step.handoff = job;
                await this.finish(
                    await this.executeAtOrigin(origin, nonce, body),
                    bodyChunks,
                );
                return;
            }
            const execution = await executeGeneration(
                job,
                body,
                this.env,
                (expectedId, providerJob) =>
                    this.updateProviderJob(nonce, expectedId, providerJob),
                video,
            );
            settlement = execution.settlement;
            if (execution.result.status === "pending") {
                const { handle } = execution.result;
                if (await this.saveHandle(stored, handle))
                    await this.schedulePoll(handle);
                return;
            }
            await this.finish(execution.result, bodyChunks);
        } catch {
            this.step = undefined;
            const pending = await this.ctx.storage.get<PersistedJob>(JOB_KEY);
            if (pending?.handle) {
                await this.schedulePoll(pending.handle);
                return;
            }
            if (
                pending?.providerJob &&
                pending.admittedAt &&
                Date.now() - pending.admittedAt < REPLICATE_DEADLINE_MS
            ) {
                await this.ctx.storage.setAlarm(Date.now() + 2000);
                return;
            }
            console.error("Detached generation failed");
            await this.finish(
                unavailable("Detached generation failed"),
                bodyChunks,
            );
        } finally {
            this.step = undefined;
            if (settlement) await settlement;
        }
    }

    // A cache-hit join can retire the job while the provider fetch is in flight.
    private async saveHandle(
        stored: PersistedJob,
        handle: HappyWanJob | undefined,
    ) {
        const current = await this.ctx.storage.get<PersistedJob>(JOB_KEY);
        if (current?.requestId !== stored.requestId) return false;
        await this.ctx.storage.put(JOB_KEY, { ...current, handle });
        return true;
    }

    private async schedulePoll(handle: HappyWanJob) {
        const now = Date.now();
        const delay = Math.min(
            15_000,
            5000 + Math.floor((now - handle.startedAt) / 60_000) * 5000,
        );
        await this.ctx.storage.setAlarm(
            Math.min(now + delay, handle.deadlineAt),
        );
    }

    private async poll(
        handle: HappyWanJob,
    ): Promise<HappyWanPrediction | undefined> {
        if (Date.now() >= handle.deadlineAt) {
            return {
                id: handle.id,
                status: "canceled",
                error: "Replicate prediction timed out after 60m",
            };
        }
        syncImageEnvironment(this.env);
        try {
            const prediction = await pollReplicateOnce<string | string[]>(
                handle.id,
                AbortSignal.timeout(30_000),
            );
            if (prediction.id === handle.id && !predictionPending(prediction))
                return prediction;
        } catch {
            // A failed status read says nothing about the running prediction.
            // Retrying a GET is safe, resubmitting the job is not.
        }
        await this.schedulePoll(handle);
    }

    /**
     * Fetches made by a Durable Object get Cloudflare's default 125 s proxy
     * read timeout, whatever the zone sets. Running the job behind the public
     * origin gives provider fetches the zone's timeout instead; the
     * global_fetch_strictly_public flag is what sends this fetch through the
     * zone. The nonce proves the request came from this alarm; the job itself
     * never leaves the Durable Object except through takeHandoff.
     */
    private async executeAtOrigin(
        origin: string,
        nonce: string,
        body: ReadableStream<Uint8Array> | undefined,
    ): Promise<GenerationOutcome> {
        // A single open HTTP request has no handle and cannot be handed over.
        const controller = new AbortController();
        const timer = setTimeout(() => {
            if (this.step?.polling) {
                this.step = undefined;
                controller.abort();
            }
        }, STEP_MS);
        try {
            return await readHandoffResponse(
                await fetch(
                    `${origin}${GENERATION_HANDOFF_PATH}/${this.ctx.id}`,
                    {
                        method: "POST",
                        headers: { [GENERATION_HANDOFF_HEADER]: nonce },
                        body,
                        signal: controller.signal,
                    },
                ),
            );
        } finally {
            clearTimeout(timer);
        }
    }

    private async persist(
        job: GenerationJob,
        body?: ReadableStream<Uint8Array>,
    ): Promise<void> {
        const chunks = body ? await readBodyChunks(body) : [];
        const stored: PersistedJob = {
            ...job,
            admittedAt: Date.now(),
            bodyChunks: chunks.length,
            started: false,
        };
        const entries: Record<string, unknown> = { [JOB_KEY]: stored };
        for (const [index, chunk] of chunks.entries()) {
            entries[`${BODY_KEY_PREFIX}${index}`] = chunk;
        }
        await this.ctx.storage.put(entries);
        await this.ctx.storage.setAlarm(Date.now());
    }

    private async restoreBody(
        bodyChunks: number,
    ): Promise<ReadableStream<Uint8Array> | undefined> {
        if (bodyChunks === 0) return undefined;
        const keys = bodyChunkKeys(bodyChunks);
        const storedChunks = await this.ctx.storage.get<Uint8Array>(keys);
        if (storedChunks.size !== keys.length) {
            throw new Error("Persisted generation request is incomplete");
        }
        // Stream the stored chunks instead of joining them into one copy.
        // Storage returns keys sorted as text (body:10 before body:2).
        return new ReadableStream<Uint8Array>({
            start(controller) {
                for (const key of keys) {
                    controller.enqueue(storedChunks.get(key));
                }
                controller.close();
            },
        });
    }

    private async finish(
        outcome: GenerationOutcome,
        bodyChunks: number,
    ): Promise<void> {
        await this.ctx.blockConcurrencyWhile(async () => {
            await this.clear(bodyChunks);
            const record = await this.readRecord();
            if (record?.status === "pending") {
                await this.ctx.storage.put<AsyncJobRecord>(ASYNC_KEY, {
                    ...record,
                    status:
                        outcome.status === "failed" ? "failed" : "succeeded",
                    completedAt: Date.now(),
                    ...(outcome.status === "failed" && {
                        error: {
                            httpStatus: outcome.error.httpStatus,
                            // Keep key-specific fix links out of stored job status.
                            message: outcome.error.skippedPaidFallback
                                ? "The provider failed and this model's backup route needs paid credit."
                                : errorMessage(outcome.error.body),
                        },
                    }),
                });
            }
            this.resolveWaiters(outcome);
            await this.releaseOrExpire();
        });
    }

    /** Cache-hit recovery may cancel the only alarm that could wake callers. */
    private resolveWaiters(outcome: GenerationOutcome): void {
        for (const resolve of this.waiters) resolve(outcome);
        this.waiters.clear();
    }

    /** A cache-hit join settles the pending record when the alarm cannot. */
    private async settleCacheHitRecord(): Promise<void> {
        const record = await this.readRecord();
        if (record?.status === "pending") {
            await this.ctx.storage.put<AsyncJobRecord>(ASYNC_KEY, {
                ...record,
                status: "succeeded",
                completedAt: Date.now(),
            });
        }
        await this.releaseOrExpire();
    }

    /**
     * Runs once the job is gone. A SQLite-backed object keeps about 12 KB of
     * metadata after its last key is deleted, until deleteAll(), and every
     * request gets its own object. An async record stays until it expires;
     * a sync run may have replaced the alarm that expires it.
     *
     * deleteAll() always holds outgoing responses until it reaches disk, and
     * a failed write drops them. Paths that answer callers only schedule an
     * alarm, which reclaims the storage once it finds no job.
     */
    private async releaseOrExpire(reclaimNow = false): Promise<void> {
        const record = await this.readRecord();
        if (record) {
            await this.ctx.storage.setAlarm(
                (record.completedAt ?? record.createdAt) + ASYNC_TTL_MS,
            );
        } else if (!reclaimNow) {
            await this.ctx.storage.setAlarm(Date.now());
        } else {
            // Before the 2026-02-24 compatibility date, deleteAll() keeps
            // the alarm.
            await this.ctx.storage.deleteAlarm();
            await this.ctx.storage.deleteAll();
        }
    }

    private async clear(
        bodyChunks: number,
        cancelAlarm = false,
    ): Promise<void> {
        if (cancelAlarm) await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.delete([JOB_KEY, ...bodyChunkKeys(bodyChunks)]);
    }
}
