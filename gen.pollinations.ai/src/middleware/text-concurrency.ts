import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../env.ts";
import { apiKeyBudgetReservation } from "../utils/generation-access.ts";

export function localTextConcurrencyLimit(env: Env["Bindings"], paid: boolean) {
    if (env.ENVIRONMENT !== "development" && env.ENVIRONMENT !== "test")
        return 0;
    const limit = Number(
        paid
            ? env.LOCAL_TEXT_CONCURRENCY_PAID
            : env.LOCAL_TEXT_CONCURRENCY_FREE,
    );
    return Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
}

export const accountTextConcurrency = createMiddleware<Env>(async (c, next) => {
    const user = c.var.auth?.user;
    if (!user) return next();
    const limit = localTextConcurrencyLimit(c.env, user.hasPurchasedPack);
    if (!limit) return next();

    const account = c.env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
        `text-concurrency:${user.id}`,
    ) as DurableObjectStub<CommunityModelRateLimiter>;
    const slot = await account.acquireTextSlot(limit);
    if (!slot) {
        c.header("Retry-After", "1");
        throw new HTTPException(429, {
            message: `Your account has reached its limit of ${limit} simultaneous text generation${limit === 1 ? "" : "s"} across all keys. Wait for a generation to finish, then retry with backoff.`,
        });
    }

    const release = async () => {
        try {
            using held = slot;
            await held.release();
        } catch (error) {
            console.warn("Could not release the account text slot", error);
        }
    };
    let trackingStream = false;
    try {
        await next();
        // The provider can keep generating for usage tracking after the client
        // disconnects. That branch owns the slot until it reaches EOF or errors.
        if (c.var.track?.streamRequested && c.res.ok) {
            c.var.track.releaseTextSlot = async () => {
                delete c.var.track.releaseTextSlot;
                await release();
            };
            trackingStream = true;
        }
    } finally {
        if (!trackingStream) await release();
    }
});

export const textExecutionAdmission = every(
    accountTextConcurrency,
    apiKeyBudgetReservation,
);
