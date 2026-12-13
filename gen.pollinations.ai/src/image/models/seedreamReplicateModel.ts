import { UpstreamError } from "@shared/error.ts";
/**
 * ByteDance Seedream 4.0, 5.0 Lite, and 5.0 Pro image generation via Replicate.
 *
 * Completes the BytePlus → Replicate migration started in PR #11073, which
 * moved seedream5 + seedance variants but left these legacy variants on the
 * BytePlus ARK endpoint. Replicate models:
 *   - seedream     → bytedance/seedream-4      ($0.03/img)
 *   - seedream5    → bytedance/seedream-5-lite (flat per-image)
 *   - seedream5-pro → bytedance/seedream-5-pro ($0.09/img at 2K)
 *
 * Schemas share the `aspect_ratio` enum, `image_input` array, and
 * `sequential_image_generation`; they differ in the per-model `size` enum and
 * whether they accept `output_format` (only seedream5 does) or a `custom` size
 * mode (only seedream 4.0 does).
 */

import debug from "debug";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";

const logOps = debug("pollinations:seedream-legacy:ops");
const logError = debug("pollinations:seedream-legacy:error");
// Replicate's bytedance/seedream-4 custom mode accepts these sides only.
const SEEDREAM4_CUSTOM_MIN = 1024;
const SEEDREAM4_CUSTOM_MAX = 4096;

const SEEDREAM_ASPECT_RATIOS = [
    "match_input_image",
    "1:1",
    "4:3",
    "3:4",
    "16:9",
    "9:16",
    "3:2",
    "2:3",
    "21:9",
] as const;
type SeedreamAspectRatio = (typeof SEEDREAM_ASPECT_RATIOS)[number];

// Numeric presets only — "match_input_image" can't be derived from dimensions.
const SEEDREAM_NUMERIC_RATIOS = SEEDREAM_ASPECT_RATIOS.filter(
    (r) => r !== "match_input_image",
) as readonly Exclude<SeedreamAspectRatio, "match_input_image">[];

type Seedream4Size = "1K" | "2K" | "4K";
type Seedream5Size = "2K" | "3K";
type SeedreamVariantKey = "seedream" | "seedream5" | "seedream5-pro";

// seedream-4 (4.0) supports two payload shapes; 5.0 does NOT support custom.
//   - preset: size: "1K"|"2K"|"4K"|"3K" + aspect_ratio
//   - custom: size: "custom" + width + height (both 1024-4096)
// Replicate's schema explicitly says aspect_ratio is ignored when
// size === "custom", so they're mutually exclusive at the type level.
// `output_format` is only sent for seedream5 variants.
type SeedreamPresetInput = {
    prompt: string;
    size: Seedream4Size | Seedream5Size;
    aspect_ratio: string;
    image_input: string[];
    output_format?: "png" | "jpeg";
    sequential_image_generation: "disabled";
    max_images: 1;
};
type SeedreamCustomInput = {
    prompt: string;
    size: "custom";
    width: number;
    height: number;
    image_input: string[];
    sequential_image_generation: "disabled";
    max_images: 1;
};
type SeedreamReplicateInput = SeedreamPresetInput | SeedreamCustomInput;

interface SeedreamVariantConfig {
    replicateModel: string;
    displayName: string;
    /** Tracking label persisted to billing — matches pre-migration tracking. */
    trackingLabel: string;
    /** Pick the size bucket for a given longer-side pixel value. */
    resolveSize(longerSide: number): Seedream4Size | Seedream5Size;
    /** Whether the upstream accepts size:"custom" + width/height. Only 4.0. */
    supportsCustom: boolean;
    /**
     * Opt-in `output_format` field — only seedream5 accepts it.
     */
    outputFormat?: "png" | "jpeg";
}

const SEEDREAM_VARIANTS: Record<SeedreamVariantKey, SeedreamVariantConfig> = {
    seedream: {
        replicateModel: "bytedance/seedream-4",
        displayName: "Seedream 4.0",
        trackingLabel: "bytedance/seedream-4.0",
        resolveSize(longerSide) {
            if (longerSide > 2048) return "4K";
            if (longerSide > 1024) return "2K";
            return "1K";
        },
        supportsCustom: true,
    },
    seedream5: {
        replicateModel: "bytedance/seedream-5-lite",
        displayName: "Seedream 5.0 Lite",
        trackingLabel: "bytedance/seedream-5.0-lite",
        // 5.0's size enum is ["2K", "3K"] only — no pixel dimensions, no custom.
        resolveSize(longerSide) {
            return longerSide > 2048 ? "3K" : "2K";
        },
        supportsCustom: false,
        outputFormat: "png",
    },
    "seedream5-pro": {
        replicateModel: "bytedance/seedream-5-pro",
        displayName: "Seedream 5.0 Pro",
        trackingLabel: "bytedance/seedream-5.0-pro",
        // Pro's Replicate schema supports ["1K", "2K"]. The registry has one
        // flat per-image price, so always request the 2K tier it prices.
        resolveSize() {
            return "2K";
        },
        supportsCustom: false,
        outputFormat: "png",
    },
};

const SEEDREAM_GATEWAY_RATIOS = [
    "1:1",
    "1:2",
    "2:1",
    "2:3",
    "3:2",
    "3:4",
    "4:3",
    "4:5",
    "5:4",
    "9:16",
    "16:9",
    "9:19.5",
    "19.5:9",
    "9:20",
    "20:9",
    "9:21",
    "21:9",
] as const;

export function resolveSeedreamGatewayRatio(
    params: ImageParams,
    matchReference: boolean,
): string {
    if (params.aspectRatio === "adaptive") return "auto";
    if (params.aspectRatio) return params.aspectRatio;
    if (matchReference && params.image.length && !params.dimensionsExplicit)
        return "auto";
    return closestRatioLogSpace(
        params.width,
        params.height,
        SEEDREAM_GATEWAY_RATIOS,
    );
}

/**
 * Map our ImageParams.aspectRatio to Replicate's enum. A requested ratio goes
 * through as-is (Replicate rejects unsupported ones). "adaptive" maps to
 * "match_input_image" so users get what they intend when passing an image.
 *
 * When no aspectRatio is provided we fall back to width/height (via the OpenAI
 * `size: "1792x1024"` shape this is the only signal of intent) — without that
 * derivation, 1792×1024 / 1920×1080 would silently default to "1:1".
 */
export function resolveSeedreamAspectRatio(
    safeParams: ImageParams,
    hasImage: boolean,
): string {
    const requested = safeParams.aspectRatio;
    if (!requested) {
        if (hasImage) return "match_input_image";
        if (safeParams.width && safeParams.height) {
            return closestRatioLogSpace(
                safeParams.width,
                safeParams.height,
                SEEDREAM_NUMERIC_RATIOS,
            );
        }
        return "1:1";
    }
    if (requested === "adaptive") return "match_input_image";
    return requested;
}

function buildPresetInput(
    prompt: string,
    safeParams: ImageParams,
    imageInput: string[],
    variant: SeedreamVariantConfig,
): SeedreamPresetInput {
    const longerSide = Math.max(safeParams.width ?? 0, safeParams.height ?? 0);
    return {
        prompt,
        size: variant.resolveSize(longerSide),
        aspect_ratio: resolveSeedreamAspectRatio(
            safeParams,
            imageInput.length > 0,
        ),
        image_input: imageInput,
        // Only seedream5 variants carry output_format.
        ...(variant.outputFormat
            ? { output_format: variant.outputFormat }
            : {}),
        sequential_image_generation: "disabled",
        max_images: 1,
    };
}

function buildCustomInput(
    prompt: string,
    safeParams: ImageParams,
    imageInput: string[],
): SeedreamCustomInput {
    const { width, height } = safeParams;
    return {
        prompt,
        size: "custom",
        width,
        height,
        image_input: imageInput,
        sequential_image_generation: "disabled",
        max_images: 1,
    };
}

function canUseCustomSize(safeParams: ImageParams): boolean {
    return (
        safeParams.width >= SEEDREAM4_CUSTOM_MIN &&
        safeParams.width <= SEEDREAM4_CUSTOM_MAX &&
        safeParams.height >= SEEDREAM4_CUSTOM_MIN &&
        safeParams.height <= SEEDREAM4_CUSTOM_MAX
    );
}

async function callSeedreamReplicateAPI(
    variantKey: SeedreamVariantKey,
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const variant = SEEDREAM_VARIANTS[variantKey];

    const images = safeParams.image ?? [];
    const imageInput =
        images.length > 0 ? await Promise.all(images.map(toDataUri)) : [];

    // Replicate's bytedance/seedream-4 schema does not accept a `seed` field.
    //
    // seedream-4 (4.0) supports a "custom" size mode that takes raw width and
    // height instead of a preset+aspect_ratio pair. When the caller actually
    // passed dimensions (OpenAI `size:"1792x1024"`, GET `?width=…&height=…`),
    // use that mode so we produce exact pixels instead of rounding to the
    // nearest preset. Outside Replicate's 1024-4096 range, fall back to the
    // preset path instead of forwarding values that deterministically 422.
    const input: SeedreamReplicateInput =
        variant.supportsCustom &&
        safeParams.dimensionsExplicit &&
        canUseCustomSize(safeParams)
            ? buildCustomInput(prompt, safeParams, imageInput)
            : buildPresetInput(prompt, safeParams, imageInput, variant);

    logOps(`${variant.displayName} input:`, {
        ...input,
        prompt: prompt.slice(0, 80),
        image_input: imageInput.length
            ? `[${imageInput.length} data uris]`
            : [],
    });

    let outputUrls: string[];
    try {
        const result = await runReplicatePrediction<
            SeedreamReplicateInput,
            string[]
        >({
            model: variant.replicateModel,
            input,
        });
        outputUrls = Array.isArray(result.output) ? result.output : [];
        logOps(`${variant.displayName} prediction succeeded:`, {
            id: result.id,
            predict_time: result.predictTimeSeconds,
            output_count: outputUrls.length,
        });
    } catch (err) {
        logError(`${variant.displayName} prediction call failed:`, err);
        throw toReplicateUpstreamError(
            err,
            `${variant.displayName} generation failed`,
        );
    }

    if (outputUrls.length === 0) {
        throw UpstreamError.fromProvider(500, {
            message: `${variant.displayName} returned no images`,
        });
    }

    const imageResponse = await fetchUpstream(outputUrls[0], {
        errorLabel: `Failed to download ${variant.displayName} output image`,
    });
    const imageBuffer = Buffer.from(
        await imageResponse.arrayBuffer().catch((error: unknown) => {
            // The prediction succeeded, so Replicate billed the flat per-image charge; a failed body read still settles it.
            throw Object.assign(error as object, {
                billedUsage: { completionImageTokens: 1 },
            });
        }),
    );
    logOps(
        `${variant.displayName} image downloaded:`,
        (imageBuffer.length / 1024).toFixed(1),
        "KB",
    );

    return {
        buffer: imageBuffer,
        // Seedream has built-in content filtering — preserve the existing
        // contract from the BytePlus path.
        trackingData: {
            actualModel: variant.trackingLabel,
            // Flat per-image pricing on Replicate; report 1 image token to
            // match the prior BytePlus billing convention.
            usage: {
                completionImageTokens: 1,
                totalTokenCount: 1,
            },
        },
    };
}

/** Seedream 4.0 via Replicate (bytedance/seedream-4). */
export function callSeedreamAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callSeedreamReplicateAPI("seedream", prompt, safeParams);
}

/** Seedream 5.0 Lite via Replicate (bytedance/seedream-5-lite). */
export function callSeedream5API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callSeedreamReplicateAPI("seedream5", prompt, safeParams);
}

/** Seedream 5.0 Pro via Replicate (bytedance/seedream-5-pro). */
export async function callSeedream5ProAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const result = await callSeedreamReplicateAPI(
        "seedream5-pro",
        prompt,
        safeParams,
    );
    result.trackingData.actualModel = safeParams.model;
    return result;
}
