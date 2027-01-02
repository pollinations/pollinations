import {
    calculateUsageBilling,
    isFlatRateModel,
    isFreeModel,
    type ModelDefinition,
    type Usage,
    type UsageType,
} from "@shared/registry/registry.ts";
import { seedanceAdaptiveReference } from "./models/openRouterVideoModel.ts";
import { seedance25PicksLength } from "./models/seedance25VideoModel.ts";
import { seedanceV2PicksLength } from "./models/seedanceV2VideoModel.ts";
import { type MediaQuoteParams, pricingInputFromParams } from "./params.ts";

// Seedance picks the length only in its adaptive edit mode; otherwise the
// request fixes it. Other reference-video models follow the source media.
const PICKS_LENGTH: Record<string, (params: MediaQuoteParams) => boolean> = {
    "bytedance/seedance-2.0": seedanceV2PicksLength,
    "bytedance/seedance-2.0-mini": seedanceV2PicksLength,
    "bytedance/seedance-2.0-fast": seedanceV2PicksLength,
    "bytedance/seedance-2.5": seedance25PicksLength,
};

// These also bill the source video's seconds, which no registry limit bounds.
const BILLS_SOURCE_SECONDS = new Set([
    "alibaba/happywan",
    "alibaba/happywan-prime",
    "kwaivgi/kling-v4.0-flash",
]);

// An upscaler bills the resolution it returns, and a source larger than the
// requested resolution raises it, so quote the largest it can return.
const LARGEST_RESOLUTION: Record<string, string> = {
    "prunaai/p-video-upscale": "4k",
};

/**
 * Listed price of one image or video request with these options, or undefined
 * when it is known only after generation (token-priced, provider-metered or
 * set by reference media without a registry ceiling). A quote, never the
 * charge: billing rates the usage the provider reports. Rates, rate-sheet
 * selection, fees and rounding all come from `calculateUsageBilling`; this
 * only states the usage the options ask for.
 */
export function quoteMediaRequest(
    model: string,
    definition: ModelDefinition,
    params: MediaQuoteParams,
): number | undefined {
    const input = pricingInputFromParams(params);
    input.resolution = LARGEST_RESOLUTION[model] ?? input.resolution;
    // Edit and extend output length follows the source video.
    if (params.task_type === "edit" || params.task_type === "extend") {
        return undefined;
    }
    if (input.hasReferenceVideo && BILLS_SOURCE_SECONDS.has(model)) {
        return undefined;
    }

    const bill = (usage: Usage) =>
        calculateUsageBilling({ model, usage, servedBy: definition, input });
    // When the provider picks the billed length from a reference video,
    // quote the longest it can pick; otherwise what the request fixes.
    const picksLength =
        input.hasReferenceVideo &&
        definition.billedSecondsFollowReference &&
        (PICKS_LENGTH[model]?.(params) ?? true);
    const requested = picksLength
        ? (definition.maxPickedSeconds ??
          params.duration ??
          definition.maxDuration)
        : (params.duration ?? definition.defaultDuration);
    const duration =
        requested && Math.max(requested, definition.minBilledSeconds ?? 0);
    const usage: Usage = {};
    for (const [usageType, rate] of Object.entries(bill({}).priceDefinition)) {
        if (!rate) continue;
        const unit = definition.priceUnits?.[usageType as UsageType]?.unit;
        switch (usageType) {
            case "completionImageTokens":
                // Providers round megapixels their own way.
                if (unit === "megapixel") return undefined;
                if (!isFlatRateModel(definition)) return undefined;
                usage.completionImageTokens = 1;
                break;
            case "promptImageTokens":
                if (!input.hasImage) break;
                if (unit === "megapixel") return undefined;
                usage.promptImageTokens = params.image?.length ?? 0;
                break;
            case "completionVideoSeconds":
                if (!duration) return undefined;
                usage.completionVideoSeconds = duration;
                break;
            case "completionAudioSeconds":
                // Models with a separate sound rate bill it only on request.
                if (params.audio === true && duration) {
                    usage.completionAudioSeconds = duration;
                }
                break;
            case "promptVideoSeconds":
                if (!input.hasReferenceVideo) break;
                if (!definition.maxReferenceVideoSeconds) return undefined;
                usage.promptVideoSeconds = definition.maxReferenceVideoSeconds;
                break;
            default:
                return undefined;
        }
    }
    const price = bill(usage).price.totalPrice;
    // No listed rate on a paid model: the provider's own units set the charge.
    return price === 0 && !isFreeModel(definition) ? undefined : price;
}

/** Hold known media prices as-is. For token-priced video, estimate usage
 * before dispatch and let the usual registry rate sheet price it. */
export function mediaRequestHold(
    model: string,
    definition: ModelDefinition,
    params: MediaQuoteParams,
): number | undefined {
    const rates = definition.videoHoldTokensPerSecond;
    if (!rates) return quoteMediaRequest(model, definition, params);

    const input = pricingInputFromParams(params);
    const resolution = input.resolution ?? definition.resolutions?.[0];
    const tokensPerSecond = resolution && rates[resolution];
    // Seedance meters source and output together. Reserve the source limit
    // once, regardless of how many reference clips the request supplies.
    const source = input.hasReferenceVideo
        ? (definition.maxReferenceVideoSeconds ?? 0)
        : 0;
    const adaptive =
        params.task_type === "edit" ||
        (params.task_type === "extend" && (!source || !params.duration)) ||
        (source && seedanceAdaptiveReference(params));
    const duration = adaptive
        ? definition.maxDuration
        : (params.duration ?? definition.defaultDuration);
    if (!tokensPerSecond || !duration) return undefined;
    return calculateUsageBilling({
        model,
        servedBy: definition,
        input,
        usage: { completionVideoTokens: (source + duration) * tokensPerSecond },
    }).price.totalPrice;
}
