// Usage estimates that size reservations. They state units, never dollars, and
// never settle a charge: billing rates the usage the provider reports.
// Token counts are the 95th percentile of production requests (2026-11-28 to
// 2027-01-02) unless a comment says otherwise.

import type { HoldRequest, HoldUsage } from "./registry";

const MEGAPIXEL = 2 ** 20;
const PROMPT_TOKENS = 1_200;

/** Whole megapixels for the output and for each input image. */
export const megapixelHold =
    (perInputImage: number) =>
    ({ pixels, images }: HoldRequest): HoldUsage => ({
        usage: {
            completionImageTokens: Math.ceil(pixels / MEGAPIXEL),
            promptImageTokens: images * perInputImage,
        },
    });

// fal bills BFL's tiers, up to 4 units at 4K, in millionths.
export const fluxKleinHold = ({ pixels }: HoldRequest): HoldUsage => ({
    usage: {
        completionImageTokens:
            Math.min(4, Math.ceil(pixels / MEGAPIXEL)) * 1_000_000,
    },
});

// fal adds half a megapixel per reference and doubles edits, in millionths.
export const qwenImageHold = ({ pixels, images }: HoldRequest): HoldUsage => {
    const output = Math.ceil(pixels / MEGAPIXEL);
    return {
        usage: {
            completionImageTokens:
                (images ? 2 * (output + images / 2) : output) * 1_000_000,
        },
    };
};

// MAI bills one output token per 1,024 pixels.
export const maiImageHold = ({ pixels, images }: HoldRequest): HoldUsage => ({
    usage: {
        promptTextTokens: PROMPT_TOKENS,
        completionImageTokens: Math.ceil(pixels / 1024),
        promptImageTokens: images * 4_000,
    },
});

/**
 * GPT Image output tokens at medium quality. Low bills about a quarter and
 * high about four times as much. 4K, the largest size, bills 3.4 times the
 * tokens of a square 1K image.
 */
export const gptImageHold =
    (mediumTokens: number, fixedSizes = false) =>
    ({ quality, pixels, images }: HoldRequest): HoldUsage => ({
        usage: {
            promptTextTokens: PROMPT_TOKENS,
            completionImageTokens:
                mediumTokens *
                (quality === "low" ? 0.25 : quality === "medium" ? 1 : 4) *
                (fixedSizes
                    ? 1
                    : Math.min(3.4, Math.max(1, pixels / MEGAPIXEL))),
            promptImageTokens: images * 1_536,
        },
    });

/** Gemini output tokens for a 1K, 2K and 4K image, plus its text and reasoning. */
export const geminiImageHold =
    ([at1k, at2k, at4k]: [number, number, number], textTokens: number) =>
    ({ pixels, images }: HoldRequest): HoldUsage => ({
        usage: {
            promptTextTokens: PROMPT_TOKENS,
            // The adapter picks the tier nearest in pixels to 1024x1024,
            // 1920x1080 and 3840x2160.
            completionImageTokens:
                pixels <= (1024 * 1024 + 1920 * 1080) / 2
                    ? at1k
                    : pixels <= (1920 * 1080 + 3840 * 2160) / 2
                      ? at2k
                      : at4k,
            promptImageTokens: images * 1_120,
            ...(textTokens ? { completionTextTokens: textTokens } : {}),
        },
    });

export const minimaxH3ImageHold = ({
    resolution,
    images,
}: HoldRequest): HoldUsage => ({
    usage: {
        promptTextTokens: 6_700,
        promptImageTokens: images * 6_200,
        completionImageTokens: resolution === "4k" ? 16_500 : 4_150,
    },
});

/** The same usage for every request, priced at the registry's rates. */
export const unitsHold =
    (usage: HoldUsage["usage"], minimum?: HoldUsage["usage"]) =>
    (): HoldUsage => ({
        usage,
        minimum,
    });
/** The same provider receipt for every request, in the provider's units. */
export const receiptHold =
    (units: number, unitCost = 1) =>
    (): HoldUsage => ({
        usage: {},
        input: { providerBilling: { units, unitCost } },
    });

/** Output length when the caller sets none and the source decides it. */
const sourceOr = ({ task, sourceSeconds, seconds }: HoldRequest) =>
    task === "edit" ? sourceSeconds : seconds;

// Seedance meters source and output together. Rates round up the highest
// observed: 9,966, 21,888 and 48,802 tokens per second.
const SEEDANCE_TOKENS_PER_SECOND: Record<string, number> = {
    "480p": 10_000,
    "720p": 22_500,
    "1080p": 50_000,
};
export const seedanceTokenHold = (
    request: HoldRequest,
): HoldUsage | undefined => {
    const { task, followsReference, sourceSeconds, seconds } = request;
    const tokens = SEEDANCE_TOKENS_PER_SECOND[request.resolution ?? ""];
    if (!tokens) return undefined;
    // Edits and unshaped references keep the source length. An extension
    // returns the source with the new part. The output ends at 30 seconds.
    const output =
        task === "extend"
            ? sourceSeconds + seconds
            : task === "edit" || followsReference
              ? Math.max(sourceSeconds, 4)
              : seconds;
    return {
        usage: {
            completionVideoTokens:
                (sourceSeconds + Math.min(output, 30)) * tokens,
        },
    };
};

// An extension returns the source with the new part. Vertex reads input video
// at up to 5,792 tokens per second.
export const geminiOmniHold =
    (tokensPerSecond: Record<string, number>) =>
    (request: HoldRequest): HoldUsage | undefined => {
        const tokens = tokensPerSecond[request.resolution ?? ""];
        if (!tokens) return undefined;
        const output =
            sourceOr(request) +
            (request.task === "extend" ? request.sourceSeconds : 0);
        return {
            usage: {
                completionVideoTokens: output * tokens,
                promptVideoTokens: request.sourceSeconds * 5_792,
                promptImageTokens: request.images * 1_120,
            },
        };
    };

/** HappyWan adds reference seconds to the output at `sourceWeight`. */
export const happyWanHold =
    (sourceWeight: number) =>
    (request: HoldRequest): HoldUsage => ({
        usage: {
            completionVideoSeconds:
                sourceOr(request) + sourceWeight * request.sourceSeconds,
        },
    });

// With video input fal bills the output plus the longer of input and output.
// An edit without a duration keeps the source length.
export const klingFlashHold = (request: HoldRequest): HoldUsage => {
    const output =
        request.requestedSeconds === undefined
            ? sourceOr(request)
            : request.seconds;
    return {
        usage: {
            completionVideoSeconds:
                output +
                (request.sourceSeconds
                    ? Math.max(request.sourceSeconds, output)
                    : 0),
        },
    };
};

// An edit's billed seconds include the source clip. An extension bills the
// image-to-video rate for the whole returned clip, which `duration` states.
export const wan27Hold = ({
    task,
    sourceSeconds,
    seconds,
}: HoldRequest): HoldUsage => ({
    usage: {
        completionVideoSeconds: task === "edit" ? 2 * sourceSeconds : seconds,
    },
    ...(task === "extend" ? { input: { hasImage: true } } : {}),
});

// fal units per output second, and reference tokens per source second. The
// 1080p token rate scales 768p by pixels; no 1080p reference has run yet.
const MINIMAX_H3_MAX: Record<string, { units: number; tokens: number }> = {
    "480p": { units: 1, tokens: 2_750 },
    "768p": { units: 1.6, tokens: 7_500 },
    "1080p": { units: 3.2, tokens: 15_000 },
};
/** Use the endpoint quote when available. Offline estimates use the registry rate. */
export const minimaxH3MaxHold =
    (fallbackRate: number, perThousand: number) =>
    ({
        providerUnitCost: unitCost = fallbackRate,
        resolution,
        seconds,
        sourceSeconds,
        referenceImages,
    }: HoldRequest): HoldUsage | undefined => {
        const rate = MINIMAX_H3_MAX[resolution ?? ""];
        if (!rate) return undefined;
        const tokens = sourceSeconds * rate.tokens + referenceImages * 1_024;
        return {
            usage: { completionVideoSeconds: seconds },
            input: {
                providerBilling: {
                    units:
                        seconds * rate.units +
                        ((Math.max(0, tokens - 4_096) / 1000) * perThousand) /
                            unitCost,
                    unitCost,
                },
            },
        };
    };

// The avatar speaks for as long as the audio. Unreadable audio holds the 99th
// percentile of production clips.
export const heygenAvatarHold = ({
    speechSeconds = 40,
}: HoldRequest): HoldUsage => ({
    usage: { completionVideoSeconds: speechSeconds },
});
