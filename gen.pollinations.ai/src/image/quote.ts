import {
    calculateUsageBilling,
    isFlatRateModel,
    isFreeModel,
    type ModelDefinition,
    type PricingInput,
    type Usage,
    type UsageType,
} from "@shared/registry/registry.ts";
import type { AttemptCost } from "../utils/wallet-hold.ts";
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
    "alibaba/wan-3.0": (params) => params.duration === undefined,
};

/** Server-only measurements persisted with the admitted job for replay. */
export type MediaMeasurements = {
    video?: number;
    speech?: number;
    falPrice?: import("./models/minimaxH3Model.ts").MaxPrice;
};

// An upscaler bills the resolution it returns, and a source larger than the
// requested resolution raises it, so quote the largest it can return.
const LARGEST_RESOLUTION: Record<string, string> = {
    "prunaai/p-video-upscale": "4k",
};

/**
 * Price to set aside for one image, video or 3D request with these options,
 * or undefined when nothing in the registry sizes it. Never the charge:
 * billing rates the usage the provider reports. Rates, rate-sheet selection,
 * fees and rounding all come from `calculateUsageBilling`; this only states
 * the usage the options and source clips ask for.
 */
export function quoteMediaRequest(
    model: string,
    definition: ModelDefinition,
    params: MediaQuoteParams,
    measured: MediaMeasurements = {},
): AttemptCost {
    const input = pricingInputFromParams(params);
    input.resolution = LARGEST_RESOLUTION[model] ?? input.resolution;
    const bill = (usage: Usage, facts?: Partial<PricingInput>) =>
        calculateUsageBilling({
            model,
            usage,
            servedBy: definition,
            input: { ...input, ...facts },
        });

    if (definition.holdUsage) {
        const referenceImages = params.reference_images?.length ?? 0;
        const estimate = definition.holdUsage({
            resolution: input.resolution ?? definition.resolutions?.[0],
            quality: params.quality,
            task: params.task_type,
            pixels: (params.width ?? 0) * (params.height ?? 0),
            images: (params.image?.length ?? 0) + referenceImages,
            referenceImages,
            seconds: params.duration ?? definition.defaultDuration ?? 0,
            requestedSeconds: params.duration,
            sourceSeconds: input.hasReferenceVideo
                ? (measured.video ?? definition.maxReferenceVideoSeconds ?? 0)
                : 0,
            speechSeconds: measured.speech,
            providerUnitCost: measured.falPrice?.unitCost,
            followsReference: seedanceAdaptiveReference(params),
        });
        if (!estimate) return undefined;
        const target = bill(estimate.usage, estimate.input).price.totalPrice;
        return estimate.minimum
            ? { target, atLeast: bill(estimate.minimum).price.totalPrice }
            : target;
    }

    // When the provider picks the billed length from a reference video, quote
    // that video's length up to the longest it can pick, or that maximum when
    // the video could not be read. Otherwise the request fixes the length.
    const picksLength =
        input.hasReferenceVideo &&
        definition.billedSecondsFollowReference &&
        (PICKS_LENGTH[model]?.(params) ?? true);
    const longest =
        definition.maxPickedSeconds ??
        params.duration ??
        definition.maxDuration;
    const requested = picksLength
        ? longest && measured.video
            ? Math.min(
                  longest,
                  Math.max(measured.video, definition.minDuration ?? 0),
              )
            : longest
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
                usage.promptVideoSeconds =
                    measured.video ?? definition.maxReferenceVideoSeconds;
                if (!usage.promptVideoSeconds) return undefined;
                break;
            default:
                return undefined;
        }
    }
    const price = bill(usage).price.totalPrice;
    // No listed rate on a paid model: the provider's own units set the charge.
    return price === 0 && !isFreeModel(definition) ? undefined : price;
}
