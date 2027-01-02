/**
 * Converts dollars per million units to dollars per unit.
 *
 * @param dollarsPerMillion - The price in dollars per million units (tokens/images)
 * @returns The price in dollars per unit
 *
 * @example
 * ```ts
 * // Convert $50 per million tokens to dollars per token
 * const pricePerToken = perMillion(50); // 0.00005
 *
 * // Use in cost definitions
 * const cost = {
 *   promptTextTokens: perMillion(50),    // $50 per 1M tokens
 *   completionTextTokens: perMillion(200) // $200 per 1M tokens
 * };
 * ```
 */
export function perMillion(dollarsPerMillion: number): number {
    return dollarsPerMillion / 1_000_000;
}

// TypeSafe's Jev 1.16 launch price runs through December 31, 2026 UTC.
const JEV_116_PROMOTION_END = Date.parse("2027-01-01T00:00:00Z");
export function jev116InputTokenCost(): number {
    return perMillion(Date.now() < JEV_116_PROMOTION_END ? 0.021 : 0.042);
}

// FLUX 3.1 Video is 25% off list on fal and OpenRouter until then.
const FLUX31_VIDEO_PROMO_END = Date.parse("2027-01-06T08:00:00Z");
export const flux31VideoCost = (listPrice: number) => ({
    get completionVideoSeconds() {
        return listPrice * (Date.now() < FLUX31_VIDEO_PROMO_END ? 0.75 : 1);
    },
});

// FLUX 3.1 Image Fast is 25% off list on Vercel and fal until then:
// https://bfl.ai/pricing
const FLUX31_IMAGE_PROMO_END = Date.parse("2027-01-01T00:00:00Z");
export const flux31ImageCost = (listPrice: number) => ({
    get completionImageTokens() {
        return listPrice * (Date.now() < FLUX31_IMAGE_PROMO_END ? 0.75 : 1);
    },
});

// Google's video tokens per output second (with audio). OpenRouter reports
// only the charge, which equals these tokens at $12/M (verified 2026-12-18).
export const GEMINI_OMNI_VIDEO_TOKENS_PER_SECOND = {
    "360p": 1931,
    "720p": 5792,
    "1080p": 8688,
    "4k": 17376,
} as const;
