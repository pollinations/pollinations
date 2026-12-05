import { Buffer } from "node:buffer";
import type { UserBalance } from "@shared/billing/balance.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import {
    atRequestLimit,
    type HoldBucket,
    releaseWalletHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { recordRateLimitRefusal } from "@shared/rate-limit.ts";
import {
    getPriceDefinitionForModel,
    hasAdditionalBilling,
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
import { requestLimitReached, walletHoldRefused } from "./refusals.ts";

export type WalletHold = { id: string; bucket: HoldBucket; amount: number };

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
const SIZED_CATEGORIES = new Set(["text", "decision"]);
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

// A refused hold is remembered this long at one location, so a client that
// keeps retrying at its request limit or past its funds is refused without
// D1. A request ending or a top-up is seen this much later.
const HOLD_REFUSAL_SECONDS = 5;

type HoldRefusal = { atLimit: boolean; needed: number };

/** A cost known before the request runs, or the least it will bill. */
export type AttemptCost = number | { atLeast: number } | undefined;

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
 * What a text or decision attempt is expected to bill, sized from
 * the request alone, at the customer price. Charges its size cannot show
 * make it `{ atLeast }`. Undefined only when the model bills nothing by the
 * token. An estimate that stops abuse, not a ceiling: unusually dense input
 * or an answer longer than assumed overruns it, and the account then goes
 * negative once, by an amount in proportion to what it set aside.
 */
export function textAttemptCost(
    definition: ModelDefinition | undefined,
    body: object,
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
            linked ||= LINKED.test(JSON.stringify(value));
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
        requested || ASSUMED_OUTPUT_TOKENS,
        positiveInteger(definition.maxCompletionTokens) ??
            Number.POSITIVE_INFINITY,
        window,
    );
    // A provider rejects input beyond the context window instead of billing it.
    const inputTokens = linked
        ? window
        : Math.min(
              Buffer.byteLength(text) / BYTES_PER_TOKEN + images * IMAGE_TOKENS,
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
 * sets aside its least cost or UNSIZED_HOLD, whichever is more, or what is
 * left of a smaller balance that still covers its least cost. Returns
 * undefined only when the cost is zero. `balances` is for routes without the
 * balance middleware.
 */
export async function reserveFunds(
    c: Context<Env>,
    paidOnly: boolean,
    cost: AttemptCost,
    balances?: UserBalance,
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
        roundUp(withByopMarkup(amount, Boolean(apiKey?.byopMarkupApplies)));
    const least = typeof cost === "number" ? 0 : priced(cost?.atLeast ?? 0);
    const amount =
        typeof cost === "number" ? priced(cost) : Math.max(UNSIZED_HOLD, least);
    const holds = buckets.map((bucket) => ({ bucket, amount }));
    // An unsized request can also take all that is left of a smaller balance.
    if (typeof cost !== "number")
        for (const bucket of buckets) {
            const left = balance(bucket) ?? 0;
            if (left > 0 && left >= least && left < amount)
                holds.push({ bucket, amount: left });
        }
    const refuse = (atLimit: boolean) => {
        if (atLimit) {
            recordRateLimitRefusal(c, "WALLET_CONCURRENCY");
            return requestLimitReached(c);
        }
        return walletHoldRefused(c, {
            needed: amount,
            paidOnly,
            balance: {
                tierBalance: balance("tier") ?? 0,
                packBalance: balance("pack") ?? 0,
            },
        });
    };
    const refusalKey = new Request(
        new URL(
            `/__hold-refused/${encodeURIComponent(userId)}/${buckets.join("+")}`,
            c.req.url,
        ),
    );
    // Best effort: without the Cache API every attempt asks D1.
    const refusals = await caches.open("hold-refusals").catch(() => undefined);
    const remembered = await refusals
        ?.match(refusalKey)
        .then((response) => response?.json<HoldRefusal>())
        .catch(() => undefined);
    if (remembered?.atLimit) throw refuse(true);
    if (remembered && amount >= remembered.needed) throw refuse(false);

    const db = drizzle(c.env.DB);
    let tried = false;
    for (const hold of holds) {
        if ((balance(hold.bucket) ?? hold.amount) < hold.amount) continue;
        const id = crypto.randomUUID();
        tried = true;
        if (await reserveWalletHold(db, { id, userId, ...hold }))
            return { id, ...hold };
    }
    if (!tried) throw refuse(false);
    // Only a refusal asks why, so an admitted request costs no extra D1 call.
    const atLimit = await atRequestLimit(db, userId);
    const refusal: HoldRefusal = { atLimit, needed: amount };
    await refusals
        ?.put(
            refusalKey,
            Response.json(refusal, {
                headers: { "Cache-Control": `max-age=${HOLD_REFUSAL_SECONDS}` },
            }),
        )
        .catch(() => undefined);
    throw refuse(atLimit);
}

/** Runs before every provider attempt, on every route that tries models. */
export async function reserveAttemptFunds(
    c: Context<Env>,
    quote: FallbackCandidate,
): Promise<void> {
    if (!c.var.auth?.user?.id) return;
    await releaseRequestHold(c);
    if (quote.definition && isFreeModel(quote.definition)) return;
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
    const userId = c.var.auth?.user?.id;
    const hold = c.var.walletHold;
    if (!userId || !hold) return;
    try {
        await releaseWalletHold(drizzle(c.env.DB), userId, hold.id);
    } catch (error) {
        c.var.log.error("Wallet hold {holdId} not released: {error}", {
            holdId: hold.id,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    c.set("walletHold", undefined);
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
