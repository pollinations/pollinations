import type { BillingAdjustmentRule, BillingRules } from "./registry";

const PER_MILLION = 1_000_000;

type RealtimeBillingOutput = {
    realtimeCache?: {
        audioTokens?: unknown;
        imageTokens?: unknown;
    };
};

function countCachedTokens(
    output: unknown,
    modality: "audio" | "image",
): number {
    const value = output as RealtimeBillingOutput | undefined;
    const tokens = value?.realtimeCache?.[`${modality}Tokens`];
    return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
        ? tokens
        : 0;
}

function cachedTokenAdjustment(
    modality: "audio" | "image",
    rate: number,
    cachedTextRate: number,
): BillingAdjustmentRule {
    return {
        id: `openai.realtime.cached_${modality}_delta.v1`,
        description: `Cached ${modality} input costs $${rate.toFixed(2)}/M instead of the $${cachedTextRate.toFixed(2)}/M cached-text base rate.`,
        kind: `cached_${modality}_input`,
        unit: "token",
        unitCost: (rate - cachedTextRate) / PER_MILLION,
        publicPricing: {
            label: `Cached ${modality} input`,
            quantity: PER_MILLION,
            unit: "tokens",
        },
        countUnits: (output) => countCachedTokens(output, modality),
    };
}

/** What an ElevenLabs Realtime session cost, from ElevenLabs' own record. */
export type ElevenRealtimeCharge = {
    /** Unset until the record arrives; published rates apply without it. */
    totalCost?: number;
    textReplies: number;
    burstMinutes: number;
};

const elevenRealtimeCharge = (output: unknown) =>
    (output as { elevenRealtime?: ElevenRealtimeCharge } | undefined)
        ?.elevenRealtime;

// https://elevenlabs.io/pricing/api. The session record's total already
// contains both adjustments, so they add to the cost only when it is missing.
export const ELEVEN_REALTIME_BILLING: BillingRules = {
    resolveTotalCost: (output) => elevenRealtimeCharge(output)?.totalCost,
    adjustments: [
        {
            id: "elevenlabs.realtime.burst.v1",
            description:
                "Connected time costs twice the base rate while ElevenLabs is above its concurrency limit.",
            kind: "burst",
            unit: "minute",
            unitCost: 0.08,
            publicPricing: {
                label: "Peak surcharge",
                quantity: 1,
                unit: "minute",
            },
            countUnits: (output) =>
                elevenRealtimeCharge(output)?.burstMinutes ?? 0,
        },
        {
            id: "elevenlabs.realtime.text_reply.v1",
            description:
                "Text-only sessions cost $0.003 per reply instead of connected time.",
            kind: "text_reply",
            unit: "reply",
            unitCost: 0.003,
            publicPricing: {
                label: "Text-only reply",
                quantity: 1,
                unit: "reply",
            },
            countUnits: (output) =>
                elevenRealtimeCharge(output)?.textReplies ?? 0,
        },
    ],
};

// Generic cached input is billed at the cached-text rate. The provider reports
// cached audio and image tokens separately, so these rules add only the
// modality-specific difference and keep both usage and totals exact.
export const OPENAI_REALTIME_CACHE_BILLING: BillingRules = {
    adjustments: [cachedTokenAdjustment("image", 0.5, 0.4)],
};

export const OPENAI_REALTIME_2_1_MINI_CACHE_BILLING: BillingRules = {
    adjustments: [
        cachedTokenAdjustment("audio", 0.3, 0.06),
        cachedTokenAdjustment("image", 0.08, 0.06),
    ],
};
