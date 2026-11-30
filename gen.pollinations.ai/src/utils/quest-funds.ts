import { Buffer } from "node:buffer";
import type { UserBalance } from "@shared/billing/balance.ts";
import {
    getCostSheetsForModel,
    getPriceDefinitionForModel,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import { QUEST_SLOTS } from "../durable-objects/QuestSlots.ts";
import type { Env } from "../env.ts";
import type { AuthVariables } from "../middleware/auth.ts";
import type { BalanceVariables } from "../middleware/balance.ts";
import type { RequestData } from "../text/types.ts";
import { questFundsRefused } from "./refusals.ts";

// Each token covers at least one byte of the serialized request. This
// allowance covers chat templates and the gateway's short system prompts.
const FRAMING_TOKENS = 4096;
// Quest-funded requests per account per minute.
const QUEST_RPM = 30;
const INPUT_UNITS = new Set([
    "promptTextTokens",
    "promptCachedTokens",
    "promptCacheWriteTokens",
]);
const OUTPUT_UNITS = new Set([
    "completionTextTokens",
    "completionReasoningTokens",
]);
// Billed only for media inputs, which a bounded request cannot contain.
const MEDIA_INPUT_UNITS = new Set([
    "promptImageTokens",
    "promptAudioTokens",
    "promptAudioSeconds",
    "promptVideoTokens",
    "promptVideoSeconds",
]);
const OUTPUT_CAP_PARAMETERS = ["max_tokens", "max_completion_tokens"] as const;

function positiveInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}

function isTextOnly(request: RequestData): boolean {
    if (
        request.web_search_options ||
        request.audio ||
        request.modalities?.some((modality) => modality !== "text")
    )
        return false;
    if (
        request.tools?.some(
            (tool) => (tool as { type?: unknown })?.type !== "function",
        )
    )
        return false;
    return request.messages.every(
        (message) =>
            !message.audio &&
            (message.content == null ||
                typeof message.content === "string" ||
                (Array.isArray(message.content) &&
                    message.content.every(
                        (part) => (part as { type?: unknown })?.type === "text",
                    ))),
    );
}

/** Our cost and customer price sheets, so an estimate covers whichever is higher. */
function rateSheets(definition: ModelDefinition) {
    return [
        ...getCostSheetsForModel(definition),
        ...[undefined, ...Object.keys(definition.costVariants ?? {})].map(
            (variant) => getPriceDefinitionForModel(definition, variant),
        ),
    ];
}

/**
 * What a text attempt can bill for its input plus the answer limit it sets,
 * or undefined for inputs priced only afterwards. Rates take the higher of
 * provider cost and customer price.
 */
export function textAttemptCost(
    definition: ModelDefinition | undefined,
    request: RequestData,
): number | undefined {
    if (
        definition?.category !== "text" ||
        definition.billing ||
        definition.outputModalities?.some((modality) => modality !== "text") ||
        !isTextOnly(request)
    )
        return undefined;

    let inputRate = 0;
    let outputRate = 0;
    for (const sheet of rateSheets(definition)) {
        for (const [unit, rate] of Object.entries(sheet)) {
            if (!rate) continue;
            const billedUnit =
                definition.priceUnits?.[unit as keyof typeof sheet]?.unit;
            if (
                !Number.isFinite(rate) ||
                (billedUnit && billedUnit !== "token")
            )
                return undefined;
            if (INPUT_UNITS.has(unit)) inputRate = Math.max(inputRate, rate);
            else if (OUTPUT_UNITS.has(unit))
                outputRate = Math.max(outputRate, rate);
            else if (!MEDIA_INPUT_UNITS.has(unit)) return undefined;
        }
    }

    const context = positiveInteger(definition.contextLength);
    const outputTokens = Math.min(
        Math.max(
            0,
            ...OUTPUT_CAP_PARAMETERS.map(
                (key) => positiveInteger(request[key]) ?? 0,
            ),
        ),
        positiveInteger(definition.maxCompletionTokens) ??
            Number.POSITIVE_INFINITY,
        context ?? Number.POSITIVE_INFINITY,
    );
    // A provider rejects input beyond the context window instead of billing it.
    const inputTokens = Math.min(
        Buffer.byteLength(JSON.stringify(request)) + FRAMING_TOKENS,
        context ?? Number.POSITIVE_INFINITY,
    );
    const choices = positiveInteger(request.n) ?? 1;
    return inputTokens * inputRate + outputTokens * choices * outputRate;
}

/**
 * The most a speech, music or sound request can bill: characters or bytes of
 * its text, or seconds of output. Undefined when token-metered or shaped by
 * reference media, which only the provider's receipt prices.
 */
export function audioAttemptCost(
    definition: ModelDefinition | undefined,
    request: {
        input?: unknown;
        duration?: number;
        seconds?: number;
        composition_plan?: unknown;
        reference_audio?: unknown;
        reference_video?: unknown;
        conditioning_ref?: unknown;
    },
): number | undefined {
    const { input } = request;
    if (
        definition?.category !== "audio" ||
        definition.billing ||
        typeof input !== "string" ||
        request.composition_plan ||
        request.reference_audio ||
        request.reference_video ||
        request.conditioning_ref
    )
        return undefined;
    const seconds =
        request.duration ??
        request.seconds ??
        definition.defaultDuration ??
        definition.maxDuration;
    let cost = 0;
    for (const sheet of rateSheets(definition)) {
        let amount = 0;
        for (const [unit, rate] of Object.entries(sheet)) {
            if (!rate) continue;
            const billedUnit =
                definition.priceUnits?.[unit as keyof typeof sheet]?.unit;
            if (
                unit === "completionAudioTokens" ||
                unit === "completionImageTokens"
            ) {
                if (definition.flatRate && !billedUnit) amount += rate;
                else if (
                    unit === "completionAudioTokens" &&
                    billedUnit !== "token"
                )
                    amount +=
                        rate *
                        (billedUnit === "byte"
                            ? Buffer.byteLength(input)
                            : input.length);
                else return undefined;
            } else if (unit === "completionAudioSeconds") {
                if (!seconds || seconds <= 0) return undefined;
                amount +=
                    rate * Math.max(seconds, definition.minBilledSeconds ?? 0);
            } else if (unit !== "promptAudioSeconds") return undefined;
        }
        cost = Math.max(cost, amount);
    }
    return cost;
}

/**
 * Gates requests from accounts with usable Quest balance: refuses when the
 * estimated cost exceeds the Quest and paid balances together. Requests that
 * depend on Quest credit, because the paid balance alone doesn't cover their
 * estimate, are also limited to 30 a minute and 2 at once per account; the
 * balance only drops when a request settles, so the in-flight limit is what
 * bounds concurrent spending. `cost` includes any app markup, and is
 * undefined when only the provider's receipt prices the request; those need a
 * paid balance, as in #20935.
 */
export async function requireQuestFunds(
    c: Context<Env>,
    balance: UserBalance,
    cost: number | undefined,
    paidOnly: boolean,
): Promise<void> {
    const quest = balance.questPollenRestricted ? 0 : balance.tierBalance;
    if (paidOnly || quest <= 0) return;
    const paid = c.var.auth.apiKey?.questPollenOnly
        ? 0
        : Math.max(0, balance.packBalance);
    if (cost === undefined ? paid <= 0 : cost > quest + paid)
        throw questFundsRefused(c, cost);
    // Paid users are not limited.
    if (cost === undefined || paid >= cost) return;
    // Fallback attempts keep the slot the first one took.
    if (c.var.questSlot) return;
    const userId = c.var.auth.requireUser().id;
    const namespace = c.env.COMMUNITY_MODEL_RATE_LIMITER;
    const minute = await (
        namespace.get(
            namespace.idFromName(`quest:${userId}`),
        ) as DurableObjectStub<CommunityModelRateLimiter>
    ).check(QUEST_RPM);
    if (!minute.allowed) {
        c.header("Retry-After", String(minute.retryAfterSeconds));
        throw new HTTPException(429, {
            message: `Quest balance pays for up to ${QUEST_RPM} requests a minute. Wait a moment, or top up to send more.`,
        });
    }
    const slot = c.get("requestId");
    if (!(await c.env.QUEST_SLOTS.getByName(userId).acquire(slot))) {
        c.header("Retry-After", "10");
        throw new HTTPException(429, {
            message: `Quest balance pays for ${QUEST_SLOTS} requests at a time. Wait for one to finish, or top up to send more.`,
        });
    }
    c.set("questSlot", slot);
}

/** Frees the request's Quest-funded slot once it has settled. */
export async function releaseQuestSlot(
    vars: AuthVariables & BalanceVariables,
    env: CloudflareBindings,
): Promise<void> {
    const userId = vars.auth.user?.id;
    if (!vars.questSlot || !userId) return;
    await env.QUEST_SLOTS.getByName(userId).release(vars.questSlot);
}

/** For routes that charge before responding, so nothing settles in `track`. */
export const questSlotUntilResponse = createMiddleware<Env>(async (c, next) => {
    await next();
    c.executionCtx.waitUntil(releaseQuestSlot(c.var, c.env));
});
