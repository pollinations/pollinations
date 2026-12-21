import { UpstreamError } from "@shared/error.ts";
import { FLUX31_VIDEO_ASPECT_RATIOS } from "@shared/registry/image.ts";
import { runFalJobResponse } from "../../model3d/models/falClient.ts";
import { toUpstreamError } from "../../model3d/modelUtils.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { videoBody } from "../utils/videoBody.ts";

const FLUX_MAX_MODEL = "black-forest-labs/flux-3-max";
const FLUX_MAX_TEXT_ENDPOINT_ID = "blackforestlabs/flux-3-max/text-to-video";
const FLUX_MAX_IMAGE_ENDPOINT_ID = "blackforestlabs/flux-3-max/image-to-video";
const FLUX_MAX_ASPECT_RATIOS = [
    "21:9",
    "2:1",
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
] as const;
const FLUX31_MODEL = "black-forest-labs/flux-3.1-video";

interface FluxMaxResult {
    video?: {
        url?: string;
        content_type?: string;
    };
}

async function readJson<T>(response: Response, message: string): Promise<T> {
    try {
        return (await response.json()) as T;
    } catch {
        throw UpstreamError.fromProvider(502, { message });
    }
}

// An explicit aspectRatio wins. Text prompts without one take the shape of
// explicit dimensions. Image or reference input without one lets the model
// follow its inputs.
export function fluxVideoAspectRatio(
    safeParams: ImageParams,
    hasVisualInput: boolean,
    ratios: readonly string[],
    label: string,
): string | undefined {
    const requested = safeParams.aspectRatio;
    if (requested !== undefined) {
        if (!ratios.includes(requested)) {
            throw UpstreamError.fromProvider(400, {
                message: `${label} does not support aspectRatio ${requested}`,
            });
        }
        return requested;
    }
    if (hasVisualInput || !safeParams.dimensionsExplicit) return undefined;
    return closestRatioLogSpace(safeParams.width, safeParams.height, ratios);
}

// Submits one paid fal queue job, waits for it, and returns its video with
// fal's billed units at fal's live unit price.
async function runFluxVideoJob(
    endpointId: string,
    requestBody: Record<string, unknown>,
    label: string,
    actualModel: string,
    duration: number,
): Promise<StreamedVideoGenerationResult> {
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY environment variable is required",
        });
    }
    // fal's units are resolution-weighted, not seconds: charge them at fal's
    // live unit price, fetched before the paid submission.
    const unitCost = await falUnitPrice(endpointId, apiKey);

    const resultResponse = await runFalJobResponse(
        { endpoint: endpointId, input: requestBody },
        apiKey,
    ).catch((error) => {
        throw toUpstreamError(error, `${label} generation failed`);
    });
    const units = falBillableUnits(resultResponse);
    const result = await readJson<FluxMaxResult>(
        resultResponse,
        `${label} returned an invalid result`,
    );
    if (!result.video?.url) {
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned no video`,
        });
    }

    const videoResponse = await fetchUpstream(result.video.url, {
        errorLabel: `Failed to download ${label} output`,
    });

    return {
        ...videoBody(videoResponse),
        mimeType:
            result.video.content_type ||
            videoResponse.headers.get("content-type") ||
            "video/mp4",
        durationSeconds: duration,
        trackingData: {
            actualModel,
            usage: { completionVideoSeconds: duration },
            providerBilling: { units, unitCost },
        },
    };
}

export async function callFluxMaxVideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const [startImage, endImage] = safeParams.image ?? [];
    const isImageToVideo = Boolean(startImage);
    const aspectRatio = fluxVideoAspectRatio(
        safeParams,
        isImageToVideo,
        FLUX_MAX_ASPECT_RATIOS,
        "FLUX 3 Max",
    );

    const requestBody: Record<string, unknown> = {
        prompt,
        resolution: safeParams.resolution ?? "720p",
        duration,
        generate_audio: safeParams.audio ?? true,
        seed: safeParams.seed,
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    };
    if (isImageToVideo) {
        requestBody.image_url = startImage;
        if (endImage) requestBody.end_image_url = endImage;
    }
    return runFluxVideoJob(
        isImageToVideo ? FLUX_MAX_IMAGE_ENDPOINT_ID : FLUX_MAX_TEXT_ENDPOINT_ID,
        requestBody,
        "FLUX 3 Max",
        FLUX_MAX_MODEL,
        duration,
    );
}

/**
 * FLUX 3.1 Video on fal. A start frame selects image-to-video; reference
 * images, videos or audio select reference-to-video. The model always
 * generates sound and takes no seed.
 */
export async function callFlux31VideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const startImage = safeParams.image?.[0];
    const references = Object.entries({
        image_urls: safeParams.reference_images ?? [],
        video_urls: safeParams.reference_videos ?? [],
        audio_urls: safeParams.reference_audios ?? [],
    }).filter(([, urls]) => urls.length > 0);
    const aspectRatio = fluxVideoAspectRatio(
        safeParams,
        Boolean(startImage) || references.length > 0,
        FLUX31_VIDEO_ASPECT_RATIOS,
        "FLUX 3.1 Video",
    );

    const requestBody: Record<string, unknown> = {
        prompt,
        resolution: safeParams.resolution ?? "720p",
        duration,
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    };
    // Params validation rejects a start frame combined with references.
    let operation = "text-to-video";
    if (startImage) {
        operation = "image-to-video";
        requestBody.image_url = startImage;
    } else if (references.length > 0) {
        operation = "reference-to-video";
        Object.assign(requestBody, Object.fromEntries(references));
    }
    return runFluxVideoJob(
        `blackforestlabs/flux-3.1/${operation}`,
        requestBody,
        "FLUX 3.1 Video",
        FLUX31_MODEL,
        duration,
    );
}
