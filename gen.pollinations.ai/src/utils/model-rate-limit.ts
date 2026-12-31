import { usesAgentRunToken } from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import { PUBLIC_URLS } from "@shared/public-urls.ts";
import { recordRateLimitRefusal } from "@shared/rate-limit.ts";
import {
    FREE_MODEL_DAILY_LIMIT,
    FREE_MODEL_RPM,
} from "@shared/registry/free-model-limits.ts";
import { sharesFreeModelLimits } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../env.ts";
import { type FallbackCandidate, skipsModel } from "../fallback.ts";

export async function enforceModelRateLimit(
    c: Context<Env>,
    candidate: FallbackCandidate,
    /** In a caller's model list, the limit skips just this model. */
    inList = false,
) {
    const limit = candidate.definition?.perUserRpm;
    if (limit != null) {
        const release = await checkLimit(c, candidate.id, limit, inList);
        if (release) return release;
    }

    // A provider fallback serves the original request. A caller's list can
    // enter the free pool later, but still uses only one slot per request.
    if (c.var.freeModelAdmitted || (!inList && candidate.entry)) return;
    const { definition, communityEndpoint } = candidate;
    if (
        definition &&
        sharesFreeModelLimits(
            definition,
            communityEndpoint && usesAgentRunToken(communityEndpoint),
        )
    ) {
        await checkLimit(c, null, FREE_MODEL_RPM, inList);
        c.set("freeModelAdmitted", true);
    }
}

async function checkLimit(
    c: Context<Env>,
    model: string | null,
    limit: number,
    inList: boolean,
) {
    const userId = c.var.auth.requireUser().id;
    const namespace = c.env.COMMUNITY_MODEL_RATE_LIMITER;
    const stub = namespace.get(
        namespace.idFromName(`${model ?? "free-models"}:${userId}`),
    ) as DurableObjectStub<CommunityModelRateLimiter>;
    // A single MOSS GPU has eight slots shared by all accounts.
    const concurrentLimit = model === "openmoss/moss-image" ? 3 : undefined;
    const result = await stub.check(
        limit,
        model === null ? FREE_MODEL_DAILY_LIMIT : undefined,
        concurrentLimit,
    );
    if (result.allowed) {
        const { ticket } = result;
        if (!ticket) return;
        return async () => {
            try {
                await stub.release(ticket);
            } catch (error) {
                // A failed cleanup must not retry a completed generation.
                c.var.log.error(
                    "Model slot release failed for {model}: {error}",
                    { model, error },
                );
            }
        };
    }

    recordRateLimitRefusal(c, "COMMUNITY_MODEL_RATE_LIMITER");
    const error = new UpstreamError(429, {
        message: result.concurrent
            ? `This account already has ${concurrentLimit} concurrent requests for ${model}. Wait for one to finish.`
            : model
              ? `Per-user limit of ${limit} RPM exceeded for model ${model}`
              : result.daily
                ? `This account has reached the shared limit of ${FREE_MODEL_DAILY_LIMIT.toLocaleString("en-US")} requests in the past 24 hours across all free models and API keys. To continue, choose a priced model your balance covers at ${PUBLIC_URLS.enter.production}/models`
                : `This account has reached the shared limit of ${limit} requests per minute across all free models and API keys.`,
        // Kept for API compatibility and the existing model-health exclusion.
        errorCode: result.concurrent
            ? "CONCURRENCY_LIMIT"
            : "community_model_rate_limit",
    });
    const retryAfter = () =>
        c.header("Retry-After", String(result.retryAfterSeconds));
    // A skipped model's Retry-After is sent only if its refusal answers.
    if (inList) throw skipsModel(error, retryAfter);
    retryAfter();
    throw error;
}
