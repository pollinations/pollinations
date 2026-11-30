import { Buffer } from "node:buffer";
import type { UserBalance } from "@shared/billing/balance.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import {
    type HoldBucket,
    releaseWalletHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import {
    getPriceDefinitionForModel,
    isFreeModel,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import type { Env } from "../env.ts";
import type { FallbackCandidate } from "../fallback.ts";
import type { AuthVariables } from "../middleware/auth.ts";
import type { BalanceVariables } from "../middleware/balance.ts";
import type { LoggerVariables } from "../middleware/logger.ts";
import type { RequestData } from "../text/types.ts";
import { walletHoldRefused } from "./refusals.ts";

export type WalletHold = { id: string; bucket: HoldBucket; amount: number };

/** Each attempt's hold. */
export type WalletHolds = Map<FallbackCandidate, WalletHold>;

// English text averages about four bytes per token. Dense text can run to
// one, so a hold may cover as little as a quarter of the input it starts.
const BYTES_PER_TOKEN = 4;
// Answer size assumed when a request sets no limit. Nothing is sent upstream,
// so a longer answer overruns its hold, up to the model's own maximum.
export const ASSUMED_OUTPUT_TOKENS = 16_384;
// An attached image bills a bounded number of tokens whatever its file size.
const IMAGE_TOKENS = 4096;
// Set aside for a request whose cost is not known before it runs, or all
// that is left when the balance is smaller. Every request holds something,
// so a balance bounds how many can run at once.
export const UNSIZED_HOLD = 0.25;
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
const IMAGE_UNIT = "promptImageTokens";
const OUTPUT_CAP_PARAMETERS = ["max_tokens", "max_completion_tokens"] as const;

function positiveInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}

const isImagePart = (part: unknown) =>
    (part as { type?: unknown } | null)?.type === "image_url";

/** Text and attached images, which the request's size says enough about. */
function isSizable(request: RequestData): boolean {
    if (
        // Rejected predicted output is billed at the output rate.
        (request as { prediction?: unknown }).prediction ||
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
                        (part) =>
                            (part as { type?: unknown })?.type === "text" ||
                            isImagePart(part),
                    ))),
    );
}

/** Every price sheet the model can bill at, so a hold covers the highest. */
function priceSheets(definition: ModelDefinition) {
    return [undefined, ...Object.keys(definition.costVariants ?? {})].map(
        (variant) => getPriceDefinitionForModel(definition, variant),
    );
}

/**
 * What a text attempt is expected to bill at most, on any provider, or
 * undefined when its size says nothing about its cost. An estimate that stops
 * abuse, not a ceiling: unusually dense input or an answer longer than
 * assumed overruns it, and the account then goes negative once. Rates are
 * the customer price.
 */
export function textAttemptCost(
    definition: ModelDefinition | undefined,
    request: RequestData,
): number | undefined {
    if (
        definition?.category !== "text" ||
        definition.billing ||
        definition.outputModalities?.some((modality) => modality !== "text") ||
        !isSizable(request)
    )
        return undefined;

    // Images count by number: a base64 image is megabytes for a few tokens.
    let images = 0;
    const text = JSON.stringify(request, (_key, value) => {
        if (!isImagePart(value)) return value;
        images++;
    });
    let inputRate = 0;
    let outputRate = 0;
    for (const sheet of priceSheets(definition)) {
        for (const [unit, rate] of Object.entries(sheet)) {
            if (!rate) continue;
            const billedUnit =
                definition.priceUnits?.[unit as keyof typeof sheet]?.unit;
            if (
                !Number.isFinite(rate) ||
                (billedUnit && billedUnit !== "token")
            )
                return undefined;
            if (INPUT_UNITS.has(unit) || (images && unit === IMAGE_UNIT))
                inputRate = Math.max(inputRate, rate);
            else if (OUTPUT_UNITS.has(unit))
                outputRate = Math.max(outputRate, rate);
            else if (!MEDIA_INPUT_UNITS.has(unit)) return undefined;
        }
    }

    const context =
        positiveInteger(definition.contextLength) ?? Number.POSITIVE_INFINITY;
    const capsOutput = definition.supportedParameters?.some((parameter) =>
        (OUTPUT_CAP_PARAMETERS as readonly string[]).includes(parameter),
    );
    const requested = capsOutput
        ? Math.max(
              0,
              ...OUTPUT_CAP_PARAMETERS.map(
                  (key) => positiveInteger(request[key]) ?? 0,
              ),
          )
        : 0;
    const outputTokens = Math.min(
        requested || ASSUMED_OUTPUT_TOKENS,
        positiveInteger(definition.maxCompletionTokens) ??
            Number.POSITIVE_INFINITY,
        context,
    );
    // A provider rejects input beyond the context window instead of billing it.
    const inputTokens = Math.min(
        Buffer.byteLength(text) / BYTES_PER_TOKEN + images * IMAGE_TOKENS,
        context,
    );
    const choices = positiveInteger(request.n) ?? 1;
    return inputTokens * inputRate + outputTokens * choices * outputRate;
}

const roundUp = (amount: number) => {
    const units = 10 ** POLLEN_BILLING_PRECISION;
    return Math.ceil(Math.round(amount * units * 100) / 100) / units;
};

/**
 * Sets `cost` aside from the first wallet that can pay it, Quest first, by
 * the same rule for both. A request whose cost is not known before it runs
 * sets UNSIZED_HOLD aside instead, or what is left of a smaller balance.
 * Returns undefined only when the cost is zero. `balances` is for routes
 * without the balance middleware.
 */
export async function reserveFunds(
    c: Context<Env>,
    paidOnly: boolean,
    cost: number | undefined,
    balances?: UserBalance,
): Promise<WalletHold | undefined> {
    const userId = c.var.auth?.user?.id;
    if (!userId || (cost !== undefined && cost <= 0)) return;
    const apiKey = c.var.auth.apiKey;
    const buckets: HoldBucket[] = [];
    if (!paidOnly && c.env.QUEST_SPENDING_PAUSED !== "on") buckets.push("tier");
    if (!apiKey?.questPollenOnly) buckets.push("pack");
    const questOnly = !buckets.includes("pack");

    // Balances admission already read, so skipping a bucket costs no D1 call.
    // Only a top-up during the request makes them stale, which refuses early.
    // Sandbox and MCP routes have no balance middleware and pass `balances`.
    const admitted = (c.var.balance as typeof c.var.balance | undefined)
        ?.balanceCheckResult?.balances;
    const balance = (bucket: HoldBucket) =>
        admitted?.[`v1:meter:${bucket}`] ??
        (bucket === "tier" ? balances?.tierBalance : balances?.packBalance);
    const amount =
        cost === undefined
            ? UNSIZED_HOLD
            : roundUp(withByopMarkup(cost, Boolean(apiKey?.byopMarkupApplies)));
    const holds = buckets.map((bucket) => ({ bucket, amount }));
    // An unsized request can also take all that is left of a smaller balance.
    if (cost === undefined)
        for (const bucket of buckets) {
            const left = balance(bucket) ?? 0;
            if (left > 0 && left < amount) holds.push({ bucket, amount: left });
        }
    const db = drizzle(c.env.DB);
    for (const hold of holds) {
        if ((balance(hold.bucket) ?? hold.amount) < hold.amount) continue;
        const id = crypto.randomUUID();
        if (await reserveWalletHold(db, { id, userId, ...hold }))
            return { id, ...hold };
    }
    throw walletHoldRefused(c, { questOnly, needed: amount });
}

/** Runs before every provider attempt, on every route that tries models. */
export async function reserveAttemptFunds(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    if (!c.var.auth?.user?.id) return;
    // Another attempt starting means the previous one failed.
    await releaseRequestHolds(c);
    // A free model commits no spend, so it needs no hold.
    if (candidate.definition && isFreeModel(candidate.definition)) return;
    const hold = await reserveFunds(
        c,
        Boolean(candidate.definition?.paidOnly),
        c.var.attemptCost?.(candidate),
    );
    if (!hold) return;
    let holds = c.var.walletHolds;
    if (!holds) {
        holds = new Map();
        c.set("walletHolds", holds);
    }
    holds.set(candidate, hold);
}

/**
 * Gives back whatever this request still holds: a failed attempt's money
 * when the next attempt starts, and anything settlement left when the
 * request ends. Never throws, so it cannot replace the request's own outcome.
 */
export async function releaseRequestHolds(c: {
    env: CloudflareBindings;
    var: AuthVariables & BalanceVariables & LoggerVariables;
}): Promise<void> {
    const userId = c.var.auth?.user?.id;
    const holds = c.var.walletHolds;
    if (!userId || !holds?.size) return;
    const db = drizzle(c.env.DB);
    for (const { id } of holds.values()) {
        try {
            await releaseWalletHold(db, userId, id);
        } catch (error) {
            c.var.log.error("Wallet hold {holdId} not released: {error}", {
                holdId: id,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    holds.clear();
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
    let fixed = 0;
    for (const sheet of priceSheets(definition)) {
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
        fixed = Math.max(fixed, amount);
    }
    return fixed;
}
