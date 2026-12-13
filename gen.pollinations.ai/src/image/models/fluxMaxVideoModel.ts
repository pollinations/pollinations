import { UpstreamError } from "@shared/error.ts";
import { FLUX31_VIDEO_ASPECT_RATIOS } from "@shared/registry/image.ts";
import type { VideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { assertFalQueueUrl } from "../utils/falQueueUrl.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";

const FLUX_MAX_MODEL = "black-forest-labs/flux-3-max";
const FLUX_MAX_TEXT_ENDPOINT_ID = "blackforestlabs/flux-3-max/text-to-video";
const FLUX_MAX_IMAGE_ENDPOINT_ID = "blackforestlabs/flux-3-max/image-to-video";
const FLUX_MAX_POLL_INTERVAL_MS = 3_000;
const FAL_QUEUE_FETCH_TIMEOUT_MS = 30_000;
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

interface FalQueueSubmission {
    status_url?: string;
    response_url?: string;
}

interface FalQueueStatus {
    status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
    error?: string;
}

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

// Retrying a status/result GET is safe; never retry the paid submission.
// fal can keep running and billing the job after a polling connection drops.
// Credentialed queue-API reads never follow redirects and are bounded per
// attempt; plain output downloads keep fetch's default behavior.
async function fetchFluxMaxRead(
    url: string,
    options: Parameters<typeof fetchUpstream>[1],
    credentialed = false,
) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fetchUpstream(url, {
                ...options,
                ...(credentialed && {
                    redirect: "manual" as const,
                    signal: AbortSignal.timeout(FAL_QUEUE_FETCH_TIMEOUT_MS),
                }),
            });
        } catch (error) {
            if (
                !(error instanceof UpstreamError) ||
                error.status < 500 ||
                attempt >= 2
            )
                throw error;
            await sleep(FLUX_MAX_POLL_INTERVAL_MS);
        }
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
): Promise<{
    buffer: Buffer;
    mimeType: string;
    providerBilling: { units: number; unitCost: number };
}> {
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY environment variable is required",
        });
    }
    const authorization = { Authorization: `Key ${apiKey}` };
    // fal's units are resolution-weighted, not seconds: charge them at fal's
    // live unit price, fetched before the paid submission.
    const unitCost = await falUnitPrice(endpointId, apiKey);

    const submissionResponse = await fetchUpstream(
        `https://queue.fal.run/${endpointId}`,
        {
            method: "POST",
            headers: { ...authorization, "Content-Type": "application/json" },
            body: JSON.stringify(requestBody),
            errorLabel: `${label} submission failed`,
            redirect: "manual",
            signal: AbortSignal.timeout(FAL_QUEUE_FETCH_TIMEOUT_MS),
        },
    );
    const submission = await readJson<FalQueueSubmission>(
        submissionResponse,
        `${label} returned an invalid submission`,
    );
    if (!submission.status_url || !submission.response_url) {
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned an invalid submission`,
        });
    }
    // The queue URLs come from the upstream response; pin them to fal's
    // queue origin before any credentialed fetch uses them.
    const statusUrl = assertFalQueueUrl(submission.status_url, label);
    const responseUrl = assertFalQueueUrl(submission.response_url, label);

    while (true) {
        const statusResponse = await fetchFluxMaxRead(
            statusUrl,
            {
                headers: authorization,
                errorLabel: `${label} status check failed`,
            },
            true,
        );
        const status = await readJson<FalQueueStatus>(
            statusResponse,
            `${label} returned an invalid status`,
        );
        if (status.status === "COMPLETED") break;
        if (status.status === "FAILED") {
            throw UpstreamError.fromProvider(502, {
                message: status.error || `${label} generation failed`,
            });
        }
        if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
            throw UpstreamError.fromProvider(502, {
                message: `${label} returned an invalid status`,
            });
        }
        await sleep(FLUX_MAX_POLL_INTERVAL_MS);
    }

    const resultResponse = await fetchFluxMaxRead(
        responseUrl,
        {
            headers: authorization,
            errorLabel: `${label} result fetch failed`,
        },
        true,
    );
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

    const videoResponse = await fetchFluxMaxRead(result.video.url, {
        errorLabel: `Failed to download ${label} output`,
    });

    return {
        buffer: Buffer.from(await videoResponse.arrayBuffer()),
        mimeType:
            result.video.content_type ||
            videoResponse.headers.get("content-type") ||
            "video/mp4",
        providerBilling: { units, unitCost },
    };
}

export async function callFluxMaxVideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> {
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
    const { buffer, mimeType, providerBilling } = await runFluxVideoJob(
        isImageToVideo ? FLUX_MAX_IMAGE_ENDPOINT_ID : FLUX_MAX_TEXT_ENDPOINT_ID,
        requestBody,
        "FLUX 3 Max",
    );

    return {
        buffer,
        mimeType,
        durationSeconds: duration,
        trackingData: {
            actualModel: FLUX_MAX_MODEL,
            usage: { completionVideoSeconds: duration },
            providerBilling,
        },
    };
}

/**
 * FLUX 3.1 Video on fal. A start frame selects image-to-video; reference
 * images, videos or audio select reference-to-video. The model always
 * generates sound and takes no seed.
 */
export async function callFlux31VideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> {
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
    const { buffer, mimeType, providerBilling } = await runFluxVideoJob(
        `blackforestlabs/flux-3.1/${operation}`,
        requestBody,
        "FLUX 3.1 Video",
    );

    return {
        buffer,
        mimeType,
        durationSeconds: duration,
        trackingData: {
            actualModel: FLUX31_MODEL,
            usage: { completionVideoSeconds: duration },
            providerBilling,
        },
    };
}
