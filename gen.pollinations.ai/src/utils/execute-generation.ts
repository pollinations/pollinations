import { nameD1Caller, withD1Calls } from "@shared/d1-calls.ts";
import { handleError } from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import { Hono } from "hono";
import type { Env } from "@/env.ts";
import { authFromSnapshot } from "@/middleware/auth.ts";
import { balance } from "@/middleware/balance.ts";
import type {
    GenerationErrorSnapshot,
    GenerationJob,
    GenerationJobHead,
    GenerationOutcome,
} from "@/middleware/generation-deduplication.ts";
import { logger } from "@/middleware/logger.ts";
import { generationExecutorRoutes } from "@/routes/generation-executor.ts";
import { isTextResultHeader } from "@/utils/text-cache.ts";

async function drainResponse(response: Response): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    while (!(await reader.read()).done) {
        // Draining completes the existing cache transform/clone.
    }
}

const ERROR_BODY_BYTES = 64 * 1024;
const ERROR_HEADERS = new Set(["content-type", "retry-after"]);
const ERROR_HEADER_PREFIXES = ["x-moderation-", "x-safety-"];

/** Reads at most `maxBytes` from the response body, cancelling the rest of
 * the stream, so an attacker-sized error body can never be fully buffered. */
async function readAtMost(
    response: Response,
    maxBytes: number,
): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (!reader) {
        return new Uint8Array(await response.arrayBuffer()).slice(0, maxBytes);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            const take = Math.min(value.byteLength, maxBytes - total);
            chunks.push(value.slice(0, take));
            total += take;
            if (take < value.byteLength) break;
        }
    } finally {
        try {
            await reader.cancel();
        } catch {
            // The stream may already be closed or errored.
        }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

const UNCACHED_TEXT_BODY_BYTES = 8 * 1024 * 1024;

/** Uncached (no-store) text outcomes are serialized through the coordinator
 * RPC; fail closed instead of buffering an unbounded success body. */
export async function readUncachedTextBody(
    response: Response,
): Promise<string> {
    return readResponseText(
        response,
        UNCACHED_TEXT_BODY_BYTES,
        () =>
            new Error(
                `Uncached text body exceeded ${UNCACHED_TEXT_BODY_BYTES} bytes`,
            ),
    );
}

export async function captureError(
    response: Response,
    chatMessage: string | undefined,
): Promise<GenerationErrorSnapshot> {
    const body = await readAtMost(response, ERROR_BODY_BYTES);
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
        ...(chatMessage !== undefined && { chatMessage }),
    };
}

export type DetachedGeneration = {
    result: GenerationOutcome;
    settlement: Promise<void>;
};

function generationExecutor(
    job: GenerationJob,
    registerCacheWrite: (promise: Promise<void>) => void,
    onRefusal: (refusal: PaymentRequiredError) => void,
): Hono<Env> {
    const executor = new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("requestId", job.requestId);
            c.header("X-Request-Id", job.requestId);
            await next();
        })
        .use("*", nameD1Caller)
        .use("*", logger)
        .use("*", authFromSnapshot(job.auth))
        .use("*", async (c, next) => {
            c.set("generationExecution", {
                cacheKey: job.cache.key,
                originalPath: job.request.originalPath,
                originalModel: job.request.originalModel,
                registerCacheWrite,
            });
            await next();
        })
        .use("*", balance)
        .use("*", async (c, next) => {
            c.var.balance.balanceCheckResult = job.balanceCheckResult;
            c.var.balance.apiKeyBudgetEstimate = job.apiKeyBudgetEstimate;
            await next();
        })
        .route("/", generationExecutorRoutes);
    executor.onError((error, c) => {
        // The response body keeps only the API wording; the caller's chat notice needs the other one.
        if (error instanceof PaymentRequiredError) onRefusal(error);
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
    env: CloudflareBindings,
): Promise<DetachedGeneration> {
    let cacheWrite: Promise<void> | undefined;
    let chatMessage: string | undefined;
    const { ctx: executionCtx, settled } = detachedContext();

    const request = new Request(job.request.url, {
        method: job.request.method,
        headers: job.request.headers,
        body: job.request.body?.slice().buffer,
    });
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
                (refusal) => {
                    chatMessage = refusal.chatMessage;
                },
            ).fetch(request, env, executionCtx),
    );
    const settlement = settled();

    try {
        const failed = !response.ok;
        const error = failed
            ? await captureError(response, chatMessage)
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
                    body: await readUncachedTextBody(response),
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
        const job = (await coordinators
            .get(id)
            .takeHandoff(
                c.req.header(GENERATION_HANDOFF_HEADER) ?? "",
            )) as GenerationJobHead | null;
        if (!job) return c.notFound();
        // Correlate handoff errors with the verified job's billing event.
        c.set("requestId", job.requestId);
        const body = new Uint8Array(await c.req.arrayBuffer());
        const { result, settlement } = await executeGeneration(
            {
                ...job,
                request: {
                    ...job.request,
                    ...(body.byteLength > 0 && { body }),
                },
            },
            c.env,
        );
        c.executionCtx.waitUntil(settlement);
        return c.json(handoffOutcome(result));
    },
);
