import { Buffer } from "node:buffer";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import {
    getWalletAvailability,
    type HoldBucket,
    releaseWalletHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import {
    getCostSheetsForModel,
    getPriceDefinitionForModel,
    isFreeModel,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import type { Env } from "../env.ts";
import {
    type FallbackCandidate,
    isNetworkFailure,
    upstreamStatus,
} from "../fallback.ts";
import type { RequestData } from "../text/types.ts";
import { walletHoldRefused } from "./refusals.ts";

export type WalletHold = {
    id: string;
    bucket: HoldBucket;
    amount: number;
    /** Default answer limit sent upstream when the request set none. */
    maxOutputTokens?: number;
};

/** Each attempt's hold. */
export type WalletHolds = Map<FallbackCandidate, WalletHold>;

/**
 * Providers whose output-token limit bounds every billed output token,
 * reasoning included. Adding one requires checking its API contract.
 */
const CAPPED_OUTPUT_PROVIDERS = new Set([
    "azure",
    "openai",
    "ovhcloud",
    "fireworks",
    "deepinfra",
]);

// Each token covers at least one byte of the serialized request. This
// allowance covers chat templates and the gateway's short system prompts.
const FRAMING_TOKENS = 4096;
// Answer limit sent when a request sets none, the same for every caller,
// so a reservation is a real ceiling. The model's own lower limit wins.
export const DEFAULT_OUTPUT_LIMIT = 16_384;
const RESERVE_TRIES = 3;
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

/** Our cost and customer price sheets, so a hold covers whichever is higher. */
function rateSheets(definition: ModelDefinition) {
    return [
        ...getCostSheetsForModel(definition),
        ...[undefined, ...Object.keys(definition.costVariants ?? {})].map(
            (variant) => getPriceDefinitionForModel(definition, variant),
        ),
    ];
}

/**
 * The most a text attempt can bill, or undefined when nothing bounds it.
 * Rates take the higher of provider cost and customer price, so a Quest
 * request never commits more provider spend than its hold. A request without
 * an answer limit gets DEFAULT_OUTPUT_LIMIT, sent upstream as `maxOutputTokens`.
 */
export function textAttemptCost(
    definition: ModelDefinition | undefined,
    request: RequestData,
): AttemptCost | undefined {
    if (
        definition?.category !== "text" ||
        definition.billing ||
        !CAPPED_OUTPUT_PROVIDERS.has(definition.provider) ||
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
    const modelOutput = positiveInteger(definition.maxCompletionTokens);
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
    const maxOutputTokens =
        capsOutput && !requested
            ? Math.min(
                  DEFAULT_OUTPUT_LIMIT,
                  modelOutput ?? DEFAULT_OUTPUT_LIMIT,
              )
            : undefined;
    const outputTokens = Math.min(
        maxOutputTokens ?? (requested || Number.POSITIVE_INFINITY),
        modelOutput ?? Number.POSITIVE_INFINITY,
        context ?? Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(outputTokens)) return undefined;
    // A provider rejects input beyond the context window instead of billing it.
    const inputTokens = Math.min(
        Buffer.byteLength(JSON.stringify(request)) + FRAMING_TOKENS,
        context ?? Number.POSITIVE_INFINITY,
    );
    const choices = positiveInteger(request.n) ?? 1;
    return {
        fixed: inputTokens * inputRate + outputTokens * choices * outputRate,
        maxOutputTokens,
    };
}

const roundUp = (amount: number) => {
    const units = 10 ** POLLEN_BILLING_PRECISION;
    return Math.ceil(Math.round(amount * units * 100) / 100) / units;
};

/** The most one attempt can bill, plus the answer limit text must send. */
export type AttemptCost = { fixed: number; maxOutputTokens?: number };

function sizeHold(
    { fixed, maxOutputTokens }: AttemptCost,
    available: number,
    markup: (amount: number) => number,
): Pick<WalletHold, "amount" | "maxOutputTokens"> | undefined {
    const amount = roundUp(markup(fixed));
    return amount <= available ? { amount, maxOutputTokens } : undefined;
}

/**
 * Sets aside what `cost` can bill from the first wallet that can pay it,
 * Quest first. Returns undefined when nothing needs holding: a zero cost, or
 * Paid funds starting a request whose cost has no known maximum. The Quest
 * balance never pays for such a request.
 */
export async function reserveFunds(
    c: Context<Env>,
    paidOnly: boolean,
    cost: AttemptCost | undefined,
): Promise<WalletHold | undefined> {
    const userId = c.var.auth?.user?.id;
    if (!userId || (cost && cost.fixed <= 0)) return;
    const apiKey = c.var.auth.apiKey;
    const buckets: HoldBucket[] = [];
    if (!paidOnly && c.env.QUEST_SPENDING_PAUSED !== "on") buckets.push("tier");
    if (!apiKey?.questPollenOnly) buckets.push("pack");
    const questOnly = !buckets.includes("pack");

    const db = drizzle(c.env.DB);
    let wallet = await getWalletAvailability(db, userId);
    if (!cost) {
        if (!questOnly && wallet.pack > 0) return;
        throw walletHoldRefused(c, { questOnly });
    }
    const markup = (amount: number) =>
        withByopMarkup(amount, Boolean(apiKey?.byopMarkupApplies));
    for (const bucket of buckets) {
        // A concurrent request may take the funds first; retry with what is left.
        for (let tries = 0; tries < RESERVE_TRIES; tries++) {
            if (tries > 0) wallet = await getWalletAvailability(db, userId);
            const hold = sizeHold(cost, wallet[bucket], markup);
            if (!hold) break;
            const id = crypto.randomUUID();
            if (await reserveWalletHold(db, { id, userId, bucket, ...hold }))
                return { id, bucket, ...hold };
        }
    }
    throw walletHoldRefused(c, {
        questOnly,
        needed: sizeHold(cost, Number.POSITIVE_INFINITY, markup)?.amount,
    });
}

/** Runs before every provider attempt, on every route that tries models. */
export async function reserveAttemptFunds(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    if (c.env.WALLET_HOLDS !== "on" || !c.var.auth?.user?.id) return;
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

/** Sends the default answer limit the hold was sized for. */
export function withHeldOutputLimit(
    c: Context<Env>,
    request: RequestData,
    candidate: FallbackCandidate,
): RequestData {
    const limit = c.var.walletHolds?.get(candidate)?.maxOutputTokens;
    return limit ? { ...request, max_tokens: limit } : request;
}

/**
 * A provider refusal releases the hold so a fallback can use the funds. A
 * timeout, network loss or server error may still be billed, so its hold
 * stays open until reconciled.
 */
export async function resolveFailedAttemptHold(
    c: Context<Env>,
    candidate: FallbackCandidate,
    error: unknown,
): Promise<void> {
    const hold = c.var.walletHolds?.get(candidate);
    const userId = hold && c.var.auth?.user?.id;
    if (!hold || !userId) return;
    // The provider answered and billed; settlement or reconciliation closes it.
    if ((error as { billedUsage?: unknown })?.billedUsage) return;
    const status =
        error instanceof Error && !isNetworkFailure(error)
            ? upstreamStatus(error)
            : undefined;
    if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 499
    ) {
        await releaseWalletHold(drizzle(c.env.DB), userId, hold.id);
        c.var.walletHolds?.delete(candidate);
        return;
    }
    c.get("log").warn(
        "Wallet hold {holdId} stays open: attempt outcome unknown ({status})",
        { holdId: hold.id, status: status ?? "no status" },
    );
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
): AttemptCost | undefined {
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
        fixed = Math.max(fixed, amount);
    }
    return { fixed };
}
