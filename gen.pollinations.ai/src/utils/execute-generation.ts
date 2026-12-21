import { nameD1Caller, withD1Calls } from "@shared/d1-calls.ts";
import { handleError } from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { Hono } from "hono";
import type { Env } from "@/env.ts";
import {
    generateImageOrVideoResponse,
    type HappyWanJob,
    type HappyWanStep,
} from "@/image/handler.ts";
import { authFromSnapshot } from "@/middleware/auth.ts";
import { balance } from "@/middleware/balance.ts";
import type {
    GenerationErrorSnapshot,
    GenerationJob,
    GenerationOutcome,
    UpdateProviderJob,
} from "@/middleware/generation-deduplication.ts";
import { logger } from "@/middleware/logger.ts";
import { imageExecutionCache } from "@/middleware/media-cache.ts";
import { resolveModel } from "@/middleware/model.ts";
import { withSafetyHeaders } from "@/middleware/safety.ts";
import { track } from "@/middleware/track.ts";
import { generationExecutorRoutes } from "@/routes/generation-executor.ts";
import { isTextResultHeader } from "@/utils/text-cache.ts";

async function drainResponse(response: Response, prefixLength = 0) {
    const reader = response.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const prefix = new Uint8Array(prefixLength);
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        // A copy, so a small error body does not keep the whole prefix alive.
        if (done) return prefix.slice(0, size);
        if (size < prefixLength) {
            const chunk = value.subarray(0, prefixLength - size);
            prefix.set(chunk, size);
            size += chunk.length;
        }
    }
}

const ERROR_BODY_BYTES = 64 * 1024;
const ERROR_HEADERS = new Set(["content-type", "retry-after"]);
const ERROR_HEADER_PREFIXES = ["x-moderation-", "x-safety-"];

type RefusalDetails = Pick<
    GenerationErrorSnapshot,
    "chatMessage" | "skippedPaidFallback"
>;

async function captureError(
    response: Response,
    refusal: RefusalDetails,
): Promise<GenerationErrorSnapshot> {
    const body = await drainResponse(response, ERROR_BODY_BYTES);
    return {
        httpStatus: response.status,
        headers: [...response.headers.entries()].filter(([name]) => {
            const lowerName = name.toLowerCase();
            return (
                ERROR_HEADERS.has(lowerName) ||
                ERROR_HEADER_PREFIXES.some((prefix) =>
                    lowerName.startsWith(prefix),
                )
            );
        }),
        body,
        ...refusal,
    };
}

export type DetachedGeneration = {
    result: GenerationOutcome | { status: "pending"; handle: HappyWanJob };
    settlement: Promise<void>;
};

function generationExecutor(
    job: GenerationJob,
    registerCacheWrite: (promise: Promise<void>) => void,
    refusal: RefusalDetails,
    updateProviderJob?: UpdateProviderJob,
    video?: HappyWanStep,
): Hono<Env> {
    const executor = new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("requestId", job.requestId);
            if (job.safetyScanSettled) c.set("safetyScanSettled", true);
            c.header("X-Request-Id", job.requestId);
            await next();
        })
        .use("*", nameD1Caller)
        .use("*", logger)
        .use("*", authFromSnapshot(job.auth))
        .use("*", async (c, next) => {
            c.set("generationExecution", {
                admittedAt: job.admittedAt,
                providerJob: job.providerJob,
                updateProviderJob,
                cacheKey: job.cache.key,
                originalPath: job.request.originalPath,
                originalModel: job.request.originalModel,
                registerCacheWrite,
                video,
            });
            await next();
        })
        .use("*", balance)
        .use("*", async (c, next) => {
            c.var.balance.balanceCheckResult = job.balanceCheckResult;
            await next();
        });
    const completion = video?.completion;
    if (completion) {
        // Resume at the output boundary. No admission, scan, frame preparation,
        // new reservation or prediction creation on the terminal alarm.
        const { model, prompt, safetyHeaders } = completion.job;
        executor.get(
            "*",
            resolveModel("generate.image"),
            async (c, next) => {
                if (c.var.model.resolved !== model)
                    throw new Error("Prediction model changed");
                // A cache hit can end execution before the first attempt.
                c.set("walletHold", completion.job.hold);
                c.set("safetyHeaders", safetyHeaders);
                await next();
            },
            track("generate.image"),
            imageExecutionCache,
            async (c) =>
                withSafetyHeaders(
                    c,
                    await generateImageOrVideoResponse(c, prompt),
                ),
        );
    } else {
        executor.route("/", generationExecutorRoutes);
    }
    executor.onError((error, c) => {
        // The response body keeps only the API wording; the caller's chat notice needs the other one.
        if (error instanceof PaymentRequiredError)
            refusal.chatMessage = error.chatMessage;
        if (c.var.skippedPaidFallback) refusal.skippedPaidFallback = true;
        return handleError(error, c);
    });
    return executor;
}

/** An ExecutionContext for detached work. settled() also waits for work
 * registered while earlier work runs, such as the D1 telemetry a failing
 * post-response billing query sends. */
export function detachedContext() {
    const promises: Promise<unknown>[] = [];
    const ctx = {
        waitUntil(promise: Promise<unknown>) {
            promises.push(promise);
        },
        passThroughOnException() {},
    } as ExecutionContext;
    const settled = async () => {
        for (let done = 0; done < promises.length; ) {
            const pending = promises.slice(done);
            done = promises.length;
            await Promise.allSettled(pending);
        }
    };
    return { ctx, settled };
}

/** Runs a provider handler for the coordinator alarm that owns the job. */
export async function executeGeneration(
    job: GenerationJob,
    body: ReadableStream<Uint8Array> | undefined,
    env: CloudflareBindings,
    updateProviderJob?: UpdateProviderJob,
    video?: HappyWanStep,
): Promise<DetachedGeneration> {
    let cacheWrite: Promise<void> | undefined;
    const refusal: RefusalDetails = {};
    const { ctx: executionCtx, settled } = detachedContext();

    const request = new Request(job.request.url, { ...job.request, body });
    const response = await withD1Calls(
        "gen",
        env,
        executionCtx,
        // The method only: the job URL can carry the prompt.
        () => ({ route_path: "generation", method: request.method }),
        () =>
            generationExecutor(
                job,
                (promise) => {
                    cacheWrite = promise;
                },
                refusal,
                updateProviderJob,
                video,
            ).fetch(request, env, executionCtx),
    );
    const settlement = settled();
    if (video?.submitted)
        return {
            result: { status: "pending", handle: video.submitted },
            settlement,
        };

    try {
        const failed = !response.ok;
        const error = failed
            ? await captureError(response, refusal)
            : undefined;
        if (
            job.cache.storage === "text" &&
            response.status === 200 &&
            !cacheWrite &&
            response.headers.get("cache-control") === "private, no-store" &&
            response.headers.get("x-cache") !== "HIT"
        ) {
            return {
                result: {
                    status: "uncached",
                    body: await response.text(),
                    headers: [...response.headers.entries()].filter(
                        ([name]) =>
                            name === "cache-control" ||
                            name === "content-type" ||
                            isTextResultHeader(name),
                    ),
                },
                settlement,
            };
        }
        if (!failed) await drainResponse(response);

        if (response.headers.get("x-cache") === "HIT") {
            return { result: { status: "cached" }, settlement };
        }
        if (error) {
            return { result: { status: "failed", error }, settlement };
        }
        if (!cacheWrite) {
            throw new Error("Generation completed without a cacheable result");
        }

        await cacheWrite;
        // This execution produced a fresh cache entry (the R2 has() pre-check
        // inside missed), so the requester experienced a MISS, not a HIT.
        return { result: { status: "generated" }, settlement };
    } catch (error) {
        await settlement;
        throw error;
    }
}

export const GENERATION_HANDOFF_PATH = "/internal/generation";
export const GENERATION_HANDOFF_HEADER = "x-generation-handoff";

/** JSON form of an outcome; the error body travels as base64. */
type HandoffOutcome =
    | Exclude<GenerationOutcome, { status: "failed" }>
    | {
          status: "failed";
          error: Omit<GenerationErrorSnapshot, "body"> & { body: string };
      };

export async function readHandoffResponse(
    response: Response,
): Promise<GenerationOutcome> {
    if (!response.ok) {
        throw new Error(`Generation handoff returned HTTP ${response.status}`);
    }
    const outcome = await response.json<HandoffOutcome>();
    if (outcome.status !== "failed") return outcome;
    const body = new Uint8Array(Buffer.from(outcome.error.body, "base64"));
    return { status: "failed", error: { ...outcome.error, body } };
}

function handoffOutcome(outcome: GenerationOutcome): HandoffOutcome {
    if (outcome.status !== "failed") return outcome;
    const body = Buffer.from(outcome.error.body).toString("base64");
    return { status: "failed", error: { ...outcome.error, body } };
}

/** Runs a job handed off by a coordinator alarm, under this request's zone. */
export const generationHandoffRoutes = new Hono<Env>().post(
    "/:id{[0-9a-f]{64}}",
    async (c) => {
        const coordinators = c.env.GENERATION_COORDINATOR;
        let id: DurableObjectId;
        try {
            id = coordinators.idFromString(c.req.param("id"));
        } catch {
            return c.notFound();
        }
        // RPC typing can't map the auth snapshot; the value is unchanged.
        const stub = coordinators.get(id);
        const nonce = c.req.header(GENERATION_HANDOFF_HEADER) ?? "";
        const job = (await stub.takeHandoff(nonce)) as GenerationJob | null;
        if (!job) return c.notFound();
        // Correlate handoff errors with the verified job's billing event.
        c.set("requestId", job.requestId);
        // The coordinator's stored body streams straight into the route. A GET
        // replay has none, and a Request rejects a GET with a body.
        const { result, settlement } = await executeGeneration(
            job,
            job.request.method === "GET"
                ? undefined
                : (c.req.raw.body ?? undefined),
            c.env,
            (expectedId, providerJob) =>
                stub.updateProviderJob(nonce, expectedId, providerJob),
        );
        c.executionCtx.waitUntil(settlement);
        if (result.status === "pending")
            throw new Error("Only alarms can submit predictions");
        return c.json(handoffOutcome(result));
    },
);
