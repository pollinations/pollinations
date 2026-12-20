import { UpstreamError } from "@shared/error.ts";
import {
    IMAGE_SERVICES,
    KLING_ASPECT_RATIOS,
    KLING_FLASH_ASPECT_RATIOS,
} from "@shared/registry/image.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import debug from "debug";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchFalVideo, runAzureFalVideo } from "../utils/azureFalVideo.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { videoBody } from "../utils/videoBody.ts";

const logOps = debug("pollinations:kling:ops");

const KLING_MODELS = {
    "kwaivgi/kling-v3.0-std": "v3/standard",
    "kwaivgi/kling-v3.0-pro:fal": "v3/pro",
    "kwaivgi/kling-v4.0-flash": "v4/flash",
} as const;
type KlingModel = keyof typeof KLING_MODELS;
const KLING_UNIT_PRICES = {
    "kwaivgi/kling-v3.0-std": 0.14,
    "kwaivgi/kling-v3.0-pro:fal": 0.14,
    "kwaivgi/kling-v4.0-flash": 0.094,
} as const;
const KLING_POLL_INTERVAL_MS = 3_000;

interface FalQueueSubmission {
    status_url?: string;
    response_url?: string;
}

interface FalQueueStatus {
    status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
    error?: string;
}

interface KlingResult {
    video?: {
        url?: string;
        content_type?: string;
        duration?: number;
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
async function fetchKlingRead(
    url: string,
    options: Parameters<typeof fetchUpstream>[1],
) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fetchUpstream(url, options);
        } catch (error) {
            if (
                !(error instanceof UpstreamError) ||
                error.status < 500 ||
                attempt >= 2
            )
                throw error;
            await sleep(KLING_POLL_INTERVAL_MS);
        }
    }
}

function requireFalKey(): string {
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY environment variable is required",
        });
    }
    return apiKey;
}

async function generateFalKling(
    endpointId: string,
    requestBody: Record<string, unknown>,
) {
    const apiKey = requireFalKey();
    const endpoint = `https://queue.fal.run/${endpointId}`;
    const authorization = { Authorization: `Key ${apiKey}` };

    const submissionResponse = await fetchUpstream(endpoint, {
        method: "POST",
        headers: { ...authorization, "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        errorLabel: "Kling submission failed",
    });
    const submission = await readJson<FalQueueSubmission>(
        submissionResponse,
        "Kling returned an invalid submission",
    );
    if (!submission.status_url || !submission.response_url) {
        throw UpstreamError.fromProvider(502, {
            message: "Kling returned an invalid submission",
        });
    }

    while (true) {
        const statusResponse = await fetchKlingRead(submission.status_url, {
            headers: authorization,
            errorLabel: "Kling status check failed",
        });
        const status = await readJson<FalQueueStatus>(
            statusResponse,
            "Kling returned an invalid status",
        );
        if (status.status === "COMPLETED") break;
        if (status.status === "FAILED") {
            throw UpstreamError.fromProvider(502, {
                message: status.error || "Kling generation failed",
            });
        }
        if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
            throw UpstreamError.fromProvider(502, {
                message: "Kling returned an invalid status",
            });
        }
        await sleep(KLING_POLL_INTERVAL_MS);
    }

    const resultResponse = await fetchKlingRead(submission.response_url, {
        headers: authorization,
        errorLabel: "Kling result fetch failed",
    });
    return resultResponse;
}

function klingAspectRatio(
    params: ImageParams,
    aspectRatios: readonly string[],
): string {
    if (
        params.aspectRatio !== undefined &&
        !aspectRatios.includes(params.aspectRatio)
    ) {
        throw new UpstreamError(400, {
            message: `Kling supports aspectRatio ${aspectRatios.slice(0, -1).join(", ")}, or ${aspectRatios.at(-1)}`,
        });
    }
    return (
        params.aspectRatio ??
        closestRatioLogSpace(params.width, params.height, aspectRatios)
    );
}

// Kling 4.0 Flash edits a source video, and follows reference media, on its
// own fal endpoints. The first reference video is the edit source.
function flashMediaRequest(prompt: string, params: ImageParams) {
    const videos = params.reference_videos ?? [];
    const images = params.reference_images ?? [];
    const imageUrls = images.length ? { image_urls: images } : {};
    if (params.task_type === "edit") {
        if (params.image.length) {
            throw UpstreamError.fromProvider(400, {
                message:
                    "Kling 4.0 Flash edit takes no image frames; pass images as reference_images.",
            });
        }
        const [source, ...others] = videos;
        return {
            endpointId: "kling/v4/flash/video-to-video",
            body: {
                prompt,
                video_url: source,
                ...(others.length ? { video_urls: others } : {}),
                ...imageUrls,
                // Without a duration the edit keeps the source's length.
                ...(params.duration !== undefined
                    ? { duration: params.duration }
                    : {}),
            },
        };
    }
    if (!videos.length && !images.length) return undefined;
    // fal counts the start frame toward the 10-image limit.
    if (params.image[0] && images.length >= 10) {
        throw UpstreamError.fromProvider(400, {
            message:
                "Kling 4.0 Flash takes at most 10 images, start frame included.",
        });
    }
    return {
        endpointId: "kling/v4/flash/reference-to-video",
        body: {
            prompt,
            duration: params.duration ?? 5,
            aspect_ratio: klingAspectRatio(params, KLING_FLASH_ASPECT_RATIOS),
            ...(videos.length ? { video_urls: videos } : {}),
            ...imageUrls,
            ...(params.image[0] ? { start_image_url: params.image[0] } : {}),
        },
    };
}

export async function callKlingVideoAPI(
    prompt: string,
    safeParams: ImageParams,
    model: KlingModel | "kwaivgi/kling-v3.0-pro" = "kwaivgi/kling-v3.0-std",
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const isFlash = model === "kwaivgi/kling-v4.0-flash";
    const generateAudio = !isFlash && safeParams.audio === true;
    const [startImage, endImage] = safeParams.image ?? [];
    const isImageToVideo = Boolean(startImage);
    const flashMedia = isFlash
        ? flashMediaRequest(prompt, safeParams)
        : undefined;

    const requestBody: Record<string, unknown> = {
        prompt,
        duration: isFlash ? duration : String(duration),
        ...(isFlash
            ? {}
            : { generate_audio: generateAudio, seed: safeParams.seed }),
    };
    if (isImageToVideo) {
        requestBody.start_image_url = startImage;
        if (endImage && !isFlash) {
            requestBody.end_image_url = endImage;
        }
    } else if (!flashMedia) {
        requestBody.aspect_ratio = klingAspectRatio(
            safeParams,
            isFlash ? KLING_FLASH_ASPECT_RATIOS : KLING_ASPECT_RATIOS,
        );
    }

    const operation = isImageToVideo ? "image-to-video" : "text-to-video";
    const azure = model === "kwaivgi/kling-v3.0-pro";
    // These endpoints price differently from text and image-to-video.
    const mediaUnitPrice = flashMedia
        ? await falUnitPrice(flashMedia.endpointId, requireFalKey())
        : undefined;
    const { response: resultResponse, requestId } = azure
        ? await runAzureFalVideo(
              "Fal-Kling-V3-Pro",
              "kling/v3/pro",
              operation,
              requestBody,
          )
        : {
              response: await generateFalKling(
                  flashMedia?.endpointId ??
                      `fal-ai/kling-video/${KLING_MODELS[model]}/${operation}`,
                  flashMedia?.body ?? requestBody,
              ),
              requestId: undefined,
          };
    const result = await readJson<KlingResult>(
        resultResponse,
        "Kling returned an invalid result",
    );
    if (!result.video?.url)
        throw UpstreamError.fromProvider(502, {
            message: "Kling returned no video",
        });
    // Azure's queue can omit usage. Prefer reported duration when available.
    let billedSeconds = result.video.duration ?? duration;
    if (!azure || resultResponse.headers.has("x-fal-billable-units")) {
        const falModel = azure ? "kwaivgi/kling-v3.0-pro:fal" : model;
        const definition: ModelDefinition = IMAGE_SERVICES[falModel];
        // With a video input fal bills output plus input-or-output seconds
        // at a lower per-second rate; bill those seconds on that sheet.
        const rates =
            (safeParams.reference_videos?.length
                ? definition.costVariants?.video_in
                : undefined) ?? definition.cost;
        const audioRate =
            generateAudio && "completionAudioSeconds" in rates
                ? Number(rates.completionAudioSeconds ?? 0)
                : 0;
        const videoRate = rates.completionVideoSeconds;
        if (!videoRate) throw new Error("Missing Kling video rate");
        const rate = videoRate + audioRate;
        const unitPrice = mediaUnitPrice ?? KLING_UNIT_PRICES[falModel];
        billedSeconds = Number(
            ((falBillableUnits(resultResponse) * unitPrice) / rate).toFixed(9),
        );
    }
    const videoResponse = azure
        ? await fetchFalVideo(
              result.video.url,
              "Failed to download Kling output",
          )
        : await fetchKlingRead(result.video.url, {
              errorLabel: "Failed to download Kling output",
          });
    logOps("Kling generation complete", {
        duration,
        generateAudio: isFlash || generateAudio,
        isImageToVideo,
    });

    return {
        ...videoBody(videoResponse),
        mimeType:
            result.video.content_type ||
            videoResponse.headers.get("content-type") ||
            "video/mp4",
        durationSeconds: duration,
        trackingData: {
            actualModel: model,
            usage: {
                completionVideoSeconds: billedSeconds,
                ...(generateAudio
                    ? { completionAudioSeconds: billedSeconds }
                    : {}),
            },
            upstreamRequestId: requestId,
        },
    };
}
