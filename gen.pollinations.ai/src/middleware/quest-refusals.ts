import { storeQuestRefusal } from "@shared/auth/api-key.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { handleError } from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import {
    getRegistryModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import { MODEL_REQUESTED_HEADER } from "@shared/registry/usage-headers.ts";
import type { CreateChatCompletionRequest } from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";
import { appOrigin } from "../utils/refusals.ts";
import { generateCacheKey } from "../utils/text-cache.ts";
import { textAttemptCost } from "../utils/wallet-hold.ts";
import { getRequiredSafetyFeatures } from "./model.ts";
import { textBalanceNotice } from "./text-balance-notice.ts";
import { versionedTextPartition } from "./text-cache.ts";

const TTL_MS = 5_000;
export type QuestRefusal = {
    until: number;
    requested: string;
    resolved: ModelName;
    cost: number;
    budget?: number;
    markup: boolean;
    refererOrigin?: string;
    partition?: string;
    safety: ReturnType<typeof getRequiredSafetyFeatures>;
    message: string;
    chatMessage: string;
    fixUrl: string;
};

/** A cache entry can only answer a refusal. Anything that could succeed goes
 * back through real authentication, including an existing public chat result. */
async function refusedRetry(
    c: Context<Env>,
    entry: QuestRefusal,
    body: CreateChatCompletionRequest,
) {
    if (
        (body.model ?? DEFAULT_TEXT_MODEL) !== entry.requested ||
        appOrigin(undefined, c.req.header("referer")) !== entry.refererOrigin
    )
        return;
    let definition: ReturnType<typeof getRegistryModelDefinition>;
    try {
        definition = getRegistryModelDefinition(entry.resolved);
    } catch {
        return;
    }
    const cost = textAttemptCost(definition, body);
    if (
        typeof cost !== "number" ||
        cost < entry.cost ||
        (entry.budget !== undefined &&
            withByopMarkup(cost, entry.markup) > entry.budget)
    )
        return;
    if (body.seed !== -1) {
        const key = await generateCacheKey(
            c.req.raw,
            await c.req.text(),
            entry.partition,
            entry.safety,
        );
        // An unavailable cache follows the ordinary route's error handling.
        if (await c.env.TEXT_BUCKET.head(key).catch(() => true)) return;
    }
    if (Date.now() >= entry.until) return;
    c.set("model", {
        requested: entry.requested,
        resolved: entry.resolved,
        definition,
    });
    c.header(MODEL_REQUESTED_HEADER, entry.resolved);
    c.header("X-Cache", "MISS");
    c.header("Cache-Control", "private, no-store");
    const error = new PaymentRequiredError(
        "QUEST_POLLEN_RESTRICTED",
        (_link, api) => (api ? entry.message : entry.chatMessage),
        entry.fixUrl,
        true,
    );
    c.var.log.info("Cached Quest refusal", { model: entry.resolved });
    await textBalanceNotice(c, async () => {
        c.res = await handleError(error, c);
    });
    return c.res;
}

export const questChatRetries = createMiddleware<Env>(async (c, next) => {
    const body = c.req.valid("json" as never) as CreateChatCompletionRequest;
    const retry = c.var.questRetry;
    if (retry) {
        const response = await refusedRetry(c, retry.entry, body);
        if (response) return response;
        await retry.authenticate();
        return next(); // A hit never extends the original window.
    }
    const start = Date.now();
    await next();

    const error = c.var.error;
    if (
        !(error instanceof PaymentRequiredError) ||
        error.errorCode !== "QUEST_POLLEN_RESTRICTED"
    )
        return;
    const { user, apiKey, agentRun } = c.var.auth;
    const model = c.var.model;
    if (
        !apiKey?.rawKey ||
        agentRun ||
        apiKey.metadata?.createdVia === "x402" ||
        user?.questPollenRestricted !== true ||
        user.autoTopUpEnabled !== false ||
        user.lastPackPollen !== null ||
        user.stripeCustomerId !== null ||
        (user.packBalance ?? 0) > 0 ||
        model?.definition.category !== "text" ||
        model.definition.ownerUserId ||
        model.communityEndpoint ||
        model.cacheScope ||
        model.requested.includes(",")
    )
        return;
    const cost = textAttemptCost(model.definition, body);
    if (typeof cost !== "number" || cost <= 0) return;
    const until = Math.min(
        start + TTL_MS,
        apiKey.expiresAt?.getTime() ?? Infinity,
    );
    if (until <= Date.now()) return;
    const rawKey = apiKey.rawKey;
    const entry: QuestRefusal = {
        until,
        requested: model.requested,
        resolved: model.resolved as ModelName,
        cost,
        budget: apiKey.pollenBalance ?? undefined,
        markup: Boolean(apiKey.byopMarkupApplies),
        refererOrigin: appOrigin(undefined, c.req.header("referer")),
        partition: versionedTextPartition(model),
        safety: getRequiredSafetyFeatures(model),
        message: error.message,
        chatMessage: error.chatMessage,
        fixUrl: error.fixUrl,
    };
    // Balance alone cannot distinguish a depleted pack or an old Polar purchase.
    c.executionCtx.waitUntil(
        (async () => {
            const eligible = await c.env.DB.prepare(`
            SELECT 1 FROM user WHERE id = ?1 AND quest_pollen_restricted = 1
            AND auto_top_up_enabled = 0 AND last_pack_pollen IS NULL
            AND stripe_customer_id IS NULL AND COALESCE(pack_balance, 0) <= 0
            AND NOT EXISTS (SELECT 1 FROM stripe_checkout_credits WHERE user_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM polar_checkout_credits WHERE user_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM stripe_auto_top_up_attempt
                INDEXED BY idx_stripe_auto_top_up_attempt_user_id
                WHERE user_id = ?1 AND status = 'paid')`)
                .bind(user.id)
                .first();
            if (eligible && until > Date.now())
                await storeQuestRefusal(
                    c.req.url,
                    rawKey,
                    Response.json(entry, {
                        headers: { "Cache-Control": "max-age=5" },
                    }),
                );
        })().catch(() => c.var.log.warn("Could not cache Quest refusal")),
    );
});
