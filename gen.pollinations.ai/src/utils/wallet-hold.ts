import { Buffer } from "node:buffer";
import type { UserBalance } from "@shared/billing/balance.ts";
import { UNSIZED_HOLD } from "@shared/billing/hold-limits.ts";
import { mayOverdraw } from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import {
    POLLEN_BILLING_PRECISION,
    roundPollenLedgerAmount,
} from "@shared/billing/precision.ts";
import { recordQuestBackupSpend } from "@shared/billing/quest-backup-budget.ts";
import {
    atRequestLimit,
    type HoldBucket,
    keyBudgetLeft,
    releaseWalletHold,
    reserveKeyHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { recordRateLimitRefusal } from "@shared/rate-limit.ts";
import {
    billedCharacters,
    getPriceDefinitionForModel,
    hasAdditionalBilling,
    isFreeModel,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";
import type { FallbackCandidate } from "../fallback.ts";
import type { AuthVariables } from "../middleware/auth.ts";
import type { BalanceVariables } from "../middleware/balance.ts";
import type { LoggerVariables } from "../middleware/logger.ts";
import type { StoredInput } from "../middleware/multipart-inputs.ts";
import {
    keyReservationFailed,
    requestLimitReached,
    walletHoldRefused,
} from "./refusals.ts";

/**
 * `keyReserved` is what the hold set aside from a key's budget. It is stored
 * on the hold, so it ends with the hold: settled, released or expired.
 */
export type WalletHold = {
    id: string;
    bucket: HoldBucket;
    amount: number;
    /** Only unsized holds can shrink to a smaller balance on a paid backup. */
    minimum?: number;
    keyReserved?: number;
    /** What a Quest-funded paid backup set aside from that day's backup cap. */
    questBackup?: { day: string; amount: number };
};

// English text averages about four bytes per token. Dense text can run to
// one, so a hold may cover as little as a quarter of the input it starts.
const BYTES_PER_TOKEN = 4;
// Answer size assumed when a request sets no limit. Nothing is sent upstream,
// so a longer answer overruns its hold, up to the model's own maximum.
export const ASSUMED_OUTPUT_TOKENS = 16_384;
// Share of a request's own answer limit set aside. Most answers stop far short
// of it, so a longer one overruns its hold, up to the limit it asked for.
export const HELD_SHARE_OF_OUTPUT_LIMIT = 0.25;
// An attached image bills a bounded number of tokens whatever its file size.
const IMAGE_TOKENS = 4096;
const INPUT_UNITS = new Set([
    "promptTextTokens",
    "promptCachedTokens",
    "promptCacheWriteTokens",
]);
const OUTPUT_UNITS = new Set([
    "completionTextTokens",
    "completionReasoningTokens",
]);
// Billed for attached audio, video and files.
const MEDIA_INPUT_UNITS = new Set([
    "promptAudioTokens",
    "promptAudioSeconds",
    "promptVideoTokens",
    "promptVideoSeconds",
]);
const IMAGE_UNIT = "promptImageTokens";
const OUTPUT_CAP_PARAMETERS = ["max_tokens", "max_completion_tokens"] as const;
// Responses requests name their answer limit differently.
const OUTPUT_LIMITS = [...OUTPUT_CAP_PARAMETERS, "max_output_tokens"] as const;
const SIZED_CATEGORIES = new Set(["text", "decision", "safety"]);
const IMAGE_PARTS = new Set(["image_url", "input_image"]);
// Audio, video and files bill by length, which their bytes show only when
// sent inline. One sent by link or file id may fill the context window.
const MEDIA_PARTS = new Set([
    "input_audio",
    "audio_url",
    "video_url",
    "input_video",
    "file",
    "input_file",
]);
const LINKED = /"(?:file_id|file_url)"|"https?:\/\//;

/** A strict reservation, or a minimum with an optional preferred hold. */
export type AttemptCost =
    | number
    | { atLeast: number; target?: number }
    | undefined;

type SizedRequest = {
    n?: unknown;
    prediction?: unknown;
    web_search_options?: unknown;
    tools?: unknown[];
} & { [key in (typeof OUTPUT_LIMITS)[number]]?: unknown };

function positiveInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}

/** Charges a request's size cannot show: search, built-in tools, rejected predicted output. */
const billsExtras = (request: SizedRequest) =>
    Boolean(
        request.prediction ||
            request.web_search_options ||
            request.tools?.some(
                (tool) =>
                    (tool as { type?: unknown } | null)?.type !== "function",
            ),
    );

/** Every price sheet the model can bill at, so a hold covers the highest. */
function priceSheets(definition: ModelDefinition) {
    return [undefined, ...Object.keys(definition.costVariants ?? {})].map(
        (variant) => getPriceDefinitionForModel(definition, variant),
    );
}

/**
 * What a text, decision or safety attempt is expected to bill, sized from
 * the request alone, at the customer price. Charges its size cannot show
 * make it `{ atLeast }`. Undefined only when the model bills nothing by the
 * token. An estimate that stops abuse, not a ceiling: unusually dense input
 * or an answer longer than assumed overruns it, and the account then goes
 * negative once, by an amount in proportion to what it set aside.
 */
export function textAttemptCost(
    definition: ModelDefinition | undefined,
    body: object,
    storedInputs?: ReadonlyMap<string, StoredInput>,
): AttemptCost {
    const request = body as SizedRequest;
    if (!definition || !SIZED_CATEGORIES.has(definition.category))
        return undefined;

    // Images count by number: a base64 image is megabytes for a few tokens.
    // Only the conversation holds attachments; tool schemas and every other
    // field count by their bytes, whatever they are labelled.
    let images = 0;
    let media = false;
    let linked = false;
    let storedBytes = 0;
    const { messages, input, ...rest } = body as Record<string, unknown>;
    const conversation = JSON.stringify({ messages, input }, (_key, value) => {
        const type = (value as { type?: unknown } | null)?.type;
        if (typeof type !== "string") return value;
        if (IMAGE_PARTS.has(type)) {
            images++;
            return undefined;
        }
        if (MEDIA_PARTS.has(type)) {
            media = true;
            // Only our own uploads have a known size. Count each occurrence
            // as its original base64 payload, including repeated URLs.
            const url =
                type === "input_file"
                    ? value.file_url
                    : type === "input_video"
                      ? value.video_url
                      : undefined;
            const size = storedInputs?.get(url)?.byteLength;
            if (size && value.file_id == null && value.file_data == null) {
                storedBytes += 4 * Math.ceil(size / 3);
            } else {
                linked ||= LINKED.test(JSON.stringify(value));
            }
        }
        return value;
    });
    const text = conversation + JSON.stringify(rest);
    let inputRate = 0;
    let outputRate = 0;
    let extras = billsExtras(request) || hasAdditionalBilling(definition);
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
            if (
                INPUT_UNITS.has(unit) ||
                (images && unit === IMAGE_UNIT) ||
                (media && MEDIA_INPUT_UNITS.has(unit))
            )
                inputRate = Math.max(inputRate, rate);
            else if (OUTPUT_UNITS.has(unit))
                outputRate = Math.max(outputRate, rate);
            else if (unit !== IMAGE_UNIT && !MEDIA_INPUT_UNITS.has(unit))
                extras = true;
        }
    }
    // Priced only by the provider's receipt.
    if (!inputRate && !outputRate) return undefined;

    const context = positiveInteger(definition.contextLength);
    if (linked && !context) return undefined;
    const window = context ?? Number.POSITIVE_INFINITY;
    const capsOutput = definition.supportedParameters?.some((parameter) =>
        (OUTPUT_CAP_PARAMETERS as readonly string[]).includes(parameter),
    );
    const requested = capsOutput
        ? Math.max(
              0,
              ...OUTPUT_LIMITS.map((key) => positiveInteger(request[key]) ?? 0),
          )
        : 0;
    const outputTokens = Math.min(
        requested
            ? Math.max(requested, definition.outputTokenFloor ?? 0) *
                  HELD_SHARE_OF_OUTPUT_LIMIT
            : ASSUMED_OUTPUT_TOKENS,
        positiveInteger(definition.maxCompletionTokens) ??
            Number.POSITIVE_INFINITY,
        window,
    );
    // A provider rejects input beyond the context window instead of billing it.
    const inputTokens = linked
        ? window
        : Math.min(
              (Buffer.byteLength(text) + storedBytes) / BYTES_PER_TOKEN +
                  images * IMAGE_TOKENS,
              window,
          );
    const choices = positiveInteger(request.n) ?? 1;
    const cost = inputTokens * inputRate + outputTokens * choices * outputRate;
    return extras ? { atLeast: cost } : cost;
}

const roundUp = (amount: number) => {
    const units = 10 ** POLLEN_BILLING_PRECISION;
    return Math.ceil(Math.round(amount * units * 100) / 100) / units;
};

/**
 * Sets `cost` aside from the first wallet that can pay it, Quest first, by
 * the same rule for both. A request whose cost is not known before it runs
 * sets aside its target (default UNSIZED_HOLD) or its minimum, whichever is more, or what is
 * left of a smaller balance that still covers its least cost. A key with a
 * budget sets aside the same amount, or for an unsized cost what it has left
 * down to the least cost: the key budget limits the user's spending, the
 * hold limits ours. Returns undefined only when the cost is zero.
 * `balances` is for routes without the balance middleware.
 */
export async function reserveFunds(
    c: Context<Env>,
    paidOnly: boolean,
    cost: AttemptCost,
    balances?: UserBalance,
    applyMarkup = Boolean(c.var.auth?.apiKey?.byopMarkupApplies),
): Promise<WalletHold | undefined> {
    const userId = c.var.auth?.user?.id;
    if (!userId || (typeof cost === "number" && cost <= 0)) return;
    const apiKey = c.var.auth.apiKey;
    const buckets: HoldBucket[] = [];
    if (!paidOnly) buckets.push("tier");
    if (!apiKey?.questPollenOnly) buckets.push("pack");

    // Balances admission already read, so skipping a bucket costs no D1 call.
    // Only a top-up during the request makes them stale, which refuses early.
    // Sandbox and MCP routes have no balance middleware and pass `balances`.
    const admitted = (c.var.balance as typeof c.var.balance | undefined)
        ?.balanceCheckResult?.balances;
    const balance = (bucket: HoldBucket) =>
        admitted?.[`v1:meter:${bucket}`] ??
        (bucket === "tier" ? balances?.tierBalance : balances?.packBalance);
    const priced = (amount: number) =>
        roundUp(withByopMarkup(amount, applyMarkup));
    const least = typeof cost === "number" ? 0 : priced(cost?.atLeast ?? 0);
    const amount =
        typeof cost === "number"
            ? priced(cost)
            : Math.max(
                  cost?.target === undefined
                      ? UNSIZED_HOLD
                      : priced(cost.target),
                  least,
              );
    const holds = buckets.map((bucket) => ({ bucket, amount }));
    // An unsized request can also take all that is left of a smaller balance.
    if (typeof cost !== "number")
        for (const bucket of buckets) {
            const left = balance(bucket) ?? 0;
            if (left > 0 && left >= least && left < amount)
                holds.push({ bucket, amount: left });
        }
    const db = drizzle(c.env.DB);
    let tried = false;
    for (const hold of holds) {
        if ((balance(hold.bucket) ?? hold.amount) < hold.amount) continue;
        const id = crypto.randomUUID();
        tried = true;
        if (!(await reserveWalletHold(db, { id, userId, ...hold }))) continue;
        const held: WalletHold = { id, ...hold };
        if (typeof cost !== "number") held.minimum = least;
        try {
            await reserveKeyBudget(
                c,
                held,
                held.amount,
                typeof cost === "number" ? held.amount : least,
            );
        } catch (error) {
            await releaseFunds(c, held);
            throw error;
        }
        return held;
    }
    // Only a refusal asks why, so an admitted request costs no extra D1 call.
    if (tried && (await atRequestLimit(db, userId))) {
        recordRateLimitRefusal(c, "WALLET_CONCURRENCY");
        throw requestLimitReached(c);
    }
    throw walletHoldRefused(c, {
        needed:
            typeof cost === "object" && cost.target !== undefined
                ? least
                : amount,
        paidOnly,
        balance: {
            tierBalance: balance("tier") ?? 0,
            packBalance: balance("pack") ?? 0,
        },
    });
}

/**
 * Raises what `hold` sets aside from the key's budget to `target`, or to what
 * the key has left if less but at least `atLeast`, atomically, so requests
 * running at once cannot spend more than the key has. Refuses when the key
 * cannot cover `atLeast`. A key without a budget sets nothing aside.
 */
export async function reserveKeyBudget(
    c: Context<Env>,
    hold: WalletHold,
    target: number,
    atLeast = target,
): Promise<void> {
    const apiKey = c.var.auth.apiKey;
    if (typeof apiKey?.pollenBalance !== "number") return;
    // D1 stores eight decimals; keep the reservation at that precision.
    const amount = roundPollenLedgerAmount(target);
    const least = roundPollenLedgerAmount(atLeast);
    if (least <= (hold.keyReserved ?? 0) && amount <= (hold.keyReserved ?? 0))
        return;
    // A safety fee earlier in the request may have spent the rest.
    if (apiKey.pollenBalance <= 0)
        throw keyReservationFailed(c, least, undefined);
    const db = drizzle(c.env.DB);
    const reserved = await reserveKeyHold(db, {
        id: hold.id,
        apiKeyId: apiKey.id,
        amount,
        atLeast: least,
    });
    if (reserved === undefined)
        throw keyReservationFailed(
            c,
            least,
            await keyBudgetLeft(db, apiKey.id),
        );
    hold.keyReserved = reserved;
}

/**
 * Gives back what settlement did not take: the hold and the key budget it set
 * aside. Failures are logged; an unreleased hold stops counting after its TTL.
 */
export async function releaseFunds(
    c: { env: CloudflareBindings; var: AuthVariables & LoggerVariables },
    hold: WalletHold | undefined,
): Promise<void> {
    const userId = c.var.auth?.user?.id;
    if (!userId || !hold) return;
    try {
        const db = drizzle(c.env.DB);
        const reserved = hold.questBackup;
        hold.questBackup = undefined;
        await releaseWalletHold(db, userId, hold.id);
        // Unbilled, so the backup's estimate goes back to its day's budget.
        if (reserved)
            await recordQuestBackupSpend(db, -reserved.amount, reserved.day);
    } catch (error) {
        c.var.log.error("Wallet hold {holdId} not released: {error}", {
            holdId: hold.id,
            error: error instanceof Error ? error.message : String(error),
        });
    }
}

/**
 * Keeps a route that sets funds aside running when its caller disconnects,
 * so the hold and key reservation are settled or released, not cancelled
 * midway.
 */
export const settleAfterDisconnect = createMiddleware<Env>(async (c, next) => {
    const done = next();
    c.executionCtx.waitUntil(done.catch(() => {}));
    await done;
});

/** Runs before every provider attempt, on every route that tries models. */
export async function reserveAttemptFunds(
    c: Context<Env>,
    quote: FallbackCandidate,
): Promise<void> {
    if (!c.var.auth?.user?.id) return;
    await releaseRequestHold(c);
    if (quote.definition && isFreeModel(quote.definition)) return;
    // A legacy API request may overdraw, so a hold would set nothing aside.
    // It settles with the direct debit, as a request without a hold does,
    // and saves the hold's insert and delete: about 6 D1 rows written each.
    if (mayOverdraw(c.var.auth.user.id, c.var.auth.apiKey?.id, quote.id))
        return;
    const hold = await reserveFunds(
        c,
        Boolean(quote.definition?.paidOnly),
        c.var.attemptCost?.(quote),
    );
    if (hold) c.set("walletHold", hold);
}

/** Release the previous caller-listed attempt's hold, or finish the request. */
export async function releaseRequestHold(c: {
    env: CloudflareBindings;
    var: AuthVariables & BalanceVariables & LoggerVariables;
    set(key: "walletHold", value: undefined): void;
}): Promise<void> {
    await releaseFunds(c, c.var.walletHold);
    c.set("walletHold", undefined);
}

/** Output seconds a music plan asks for, or undefined when it has no lengths. */
function planSeconds(plan: unknown): number | undefined {
    const chunks = (plan as { chunks?: { duration_ms?: unknown }[] } | null)
        ?.chunks;
    if (!Array.isArray(chunks)) return undefined;
    const total = chunks.reduce(
        (sum, chunk) => sum + (positiveInteger(chunk?.duration_ms) ?? 0),
        0,
    );
    return total ? total / 1000 : undefined;
}

/**
 * The most a speech, music or sound request can bill: characters or bytes of
 * its text, or seconds of output. Undefined when token-metered or shaped by
 * reference audio, which only the provider's receipt prices, or by a
 * reference video whose length could not be read.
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
    referenceVideoSeconds?: number,
): number | undefined {
    const { input } = request;
    const followed = request.composition_plan
        ? planSeconds(request.composition_plan)
        : request.reference_video
          ? referenceVideoSeconds
          : undefined;
    if (
        definition?.category !== "audio" ||
        definition.billing ||
        typeof input !== "string" ||
        ((request.composition_plan || request.reference_video) && !followed) ||
        request.reference_audio ||
        request.conditioning_ref
    )
        return undefined;
    const seconds =
        followed ??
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
                            : billedCharacters(definition, input));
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
