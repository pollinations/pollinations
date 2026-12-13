import { UpstreamError } from "@shared/error.ts";
/**
 * Alibaba Qwen-Image generation via Replicate.
 *
 * Moved off Alibaba DashScope (provider consolidation onto Replicate, which we
 * already use for Seedream/Seedance). Replicate models:
 *   - text-to-image → qwen/qwen-image            ($0.025/img)
 *   - image editing → qwen/qwen-image-edit-plus  ($0.03/img, multi-image)
 *
 * The registry bills the selected route: $0.025 for text-to-image and $0.03
 * for editing.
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

const logOps = debug("pollinations:qwen-image:ops");
const logError = debug("pollinations:qwen-image:error");

const QWEN_T2I_MODEL = "qwen/qwen-image";
const QWEN_EDIT_MODEL = "qwen/qwen-image-edit-plus";

// qwen/qwen-image text-to-image aspect_ratio enum (verified against live
// schema). Editing defaults to match_input_image, so no aspect mapping there.
const QWEN_ASPECT_RATIOS = [
    "1:1",
    "16:9",
    "9:16",
    "4:3",
    "3:4",
    "3:2",
    "2:3",
] as const;
type QwenAspectRatio = (typeof QWEN_ASPECT_RATIOS)[number];

/**
 * Map ImageParams.aspectRatio to Qwen's enum. Supported values pass through;
 * "adaptive"/"21:9"/"9:21"/unset round to the nearest enum by log-space ratio
 * (qwen has no 21:9/9:21), preserving the permissive prior DashScope behavior.
 */
function resolveAspectRatio(safeParams: ImageParams): QwenAspectRatio {
    const requested = safeParams.aspectRatio;
    if (
        requested &&
        requested !== "adaptive" &&
        (QWEN_ASPECT_RATIOS as readonly string[]).includes(requested)
    ) {
        return requested as QwenAspectRatio;
    }
    return closestRatioLogSpace(
        safeParams.width || 1024,
        safeParams.height || 1024,
        QWEN_ASPECT_RATIOS,
    );
}

/**
 * Generates an image using Alibaba Qwen-Image via Replicate. Routes to the edit
 * model when reference images are supplied, otherwise text-to-image.
 */
export async function callQwenImageAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const images = safeParams.image ?? [];
    const hasImage = images.length > 0;
    const modelLabel = hasImage ? "Qwen Image Edit" : "Qwen Image";

    let model: string;
    let input: Record<string, unknown>;

    if (hasImage) {
        const imageInput = await Promise.all(images.map(toDataUri));
        model = QWEN_EDIT_MODEL;
        input = {
            prompt,
            image: imageInput,
            output_format: "png",
            ...(safeParams.seed !== undefined ? { seed: safeParams.seed } : {}),
        };
    } else {
        model = QWEN_T2I_MODEL;
        input = {
            prompt,
            aspect_ratio: resolveAspectRatio(safeParams),
            output_format: "png",
            ...(safeParams.seed !== undefined ? { seed: safeParams.seed } : {}),
        };
    }

    logOps(`${modelLabel} input:`, {
        ...input,
        prompt: prompt.slice(0, 80),
        image: hasImage ? `[${images.length} data uris]` : undefined,
    });

    let outputUrls: string[];
    try {
        const result = await runReplicatePrediction<typeof input, string[]>({
            model,
            input,
        });
        outputUrls = Array.isArray(result.output) ? result.output : [];
        logOps(`${modelLabel} prediction succeeded:`, {
            id: result.id,
            predict_time: result.predictTimeSeconds,
            output_count: outputUrls.length,
        });
    } catch (err) {
        logError(`${modelLabel} prediction call failed:`, err);
        throw toReplicateUpstreamError(err, `${modelLabel} generation failed`);
    }

    if (outputUrls.length === 0) {
        throw UpstreamError.fromProvider(500, {
            message: `${modelLabel} returned no images`,
        });
    }

    const imageResponse = await fetchUpstream(outputUrls[0], {
        errorLabel: `Failed to download ${modelLabel} output image`,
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
        `${modelLabel} image downloaded:`,
        (imageBuffer.length / 1024).toFixed(1),
        "KB",
    );

    return {
        buffer: imageBuffer,
        trackingData: {
            actualModel: "qwen/qwen-image",
            // Flat per-image pricing on Replicate; report 1 image token.
            usage: {
                completionImageTokens: 1,
                totalTokenCount: 1,
            },
        },
    };
}
