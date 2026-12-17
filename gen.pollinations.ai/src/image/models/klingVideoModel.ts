import { UpstreamError } from "@shared/error.ts";
import {
    IMAGE_SERVICES,
    KLING_ASPECT_RATIOS,
    KLING_FLASH_ASPECT_RATIOS,
} from "@shared/registry/image.ts";
import debug from "debug";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchFalVideo, runAzureFalVideo } from "../utils/azureFalVideo.ts";
import { falBillableUnits } from "../utils/falBillableUnits.ts";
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
    deadline = Date.now() + 10 * 60 * 1_000,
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
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw UpstreamError.fromProvider(504, {
                    message: "Kling generation timed out",
                });
            }
            await sleep(Math.min(KLING_POLL_INTERVAL_MS, remaining));
        }
    }
}

async function generateFalKling(
    model: KlingModel,
    operation: "text-to-video" | "image-to-video",
    requestBody: Record<string, unknown>,
) {
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY environment variable is required",
        });
    }

    const endpoint = `https://queue.fal.run/fal-ai/kling-video/${KLING_MODELS[model]}/${operation}`;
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

    const deadline = Date.now() + 10 * 60 * 1_000;
    while (true) {
        if (Date.now() >= deadline) {
            throw UpstreamError.fromProvider(504, {
                message: "Kling generation timed out",
            });
        }
        const statusResponse = await fetchKlingRead(
            submission.status_url,
            {
                headers: authorization,
                errorLabel: "Kling status check failed",
            },
            deadline,
        );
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

    const resultResponse = await fetchKlingRead(
        submission.response_url,
        {
            headers: authorization,
            errorLabel: "Kling result fetch failed",
        },
        deadline,
    );
    return resultResponse;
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
    } else {
        const aspectRatios = isFlash
            ? KLING_FLASH_ASPECT_RATIOS
            : KLING_ASPECT_RATIOS;
        if (
            safeParams.aspectRatio !== undefined &&
            !aspectRatios.some((ratio) => ratio === safeParams.aspectRatio)
        ) {
            throw new UpstreamError(400, {
                message: `Kling text-to-video supports aspectRatio ${aspectRatios.slice(0, -1).join(", ")}, or ${aspectRatios.at(-1)}`,
            });
        }
        requestBody.aspect_ratio =
            safeParams.aspectRatio ??
            closestRatioLogSpace(
                safeParams.width,
                safeParams.height,
                aspectRatios,
            );
    }

    const operation = isImageToVideo ? "image-to-video" : "text-to-video";
    const azure = model === "kwaivgi/kling-v3.0-pro";
    const { response: resultResponse, requestId } = azure
        ? await runAzureFalVideo(
              "Fal-Kling-V3-Pro",
              "kling/v3/pro",
              operation,
              requestBody,
          )
        : {
              response: await generateFalKling(model, operation, requestBody),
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
    // Azure's queue can omit usage. Prefer positive finite reported duration when available.
    const reportedDuration = Number(result.video.duration);
    let billedSeconds =
        Number.isFinite(reportedDuration) && reportedDuration > 0
            ? reportedDuration
            : duration;
    if (!azure || resultResponse.headers.has("x-fal-billable-units")) {
        const falModel = azure ? "kwaivgi/kling-v3.0-pro:fal" : model;
        const rates = IMAGE_SERVICES[falModel].cost;
        const audioRate =
            generateAudio && "completionAudioSeconds" in rates
                ? Number(rates.completionAudioSeconds ?? 0)
                : 0;
        const videoRate = rates.completionVideoSeconds;
        if (!videoRate) throw new Error("Missing Kling video rate");
        const rate = videoRate + audioRate;
        const unitPrice = KLING_UNIT_PRICES[falModel];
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
