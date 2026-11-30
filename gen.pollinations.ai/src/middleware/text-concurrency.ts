import { localTextLimits } from "@shared/billing/text-limits.ts";
import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../env.ts";
import {
    apiKeyBudgetReservation,
    textFundingEligibility,
} from "../utils/generation-access.ts";

export const accountTextConcurrency = createMiddleware<Env>(async (c, next) => {
    const { questConcurrency, totalConcurrency } = localTextLimits(c.env);
    if (!questConcurrency && !totalConcurrency) return next();
    const user = c.var.auth.requireUser();
    const { quest, paid } = textFundingEligibility(c);
    // Prefer Quest when both wallets can fund this request. Only the account
    // owner's opt-in and an eligible key allow a saturated Quest lane to spill.
    const canSpendPaid = paid && !c.var.auth.apiKey?.questPollenOnly;
    const funding =
        !quest && canSpendPaid
            ? "paid"
            : canSpendPaid && user.allowPaidOverflow
              ? "quest-or-paid"
              : "quest";
    const account = c.env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
        `text-concurrency:${user.id}`,
    ) as DurableObjectStub<CommunityModelRateLimiter>;
    const admission = await account.acquireTextSlot(
        questConcurrency,
        totalConcurrency,
        funding,
    );
    if (!admission.slot) {
        const questFull = admission.denied === "quest";
        const limit = questFull ? questConcurrency : totalConcurrency;
        const fundingLabel = questFull ? " funded with Quest Pollen" : "";
        c.header("Retry-After", "1");
        throw new HTTPException(429, {
            message: `Your account has reached its limit of ${limit} simultaneous text generation${limit === 1 ? "" : "s"}${fundingLabel} across all keys. Wait for one to finish, then retry with backoff.`,
        });
    }
    const { slot } = admission;
    if (admission.paid) c.set("fundingBucket", "pack");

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
