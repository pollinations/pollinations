import { UpstreamError } from "@shared/error.ts";
import {
    IMAGE_SERVICES,
    KLING_ASPECT_RATIOS,
    KLING_FLASH_ASPECT_RATIOS,
} from "@shared/registry/image.ts";
import debug from "debug";
import {
    fetchFalQueueRead,
    readFalQueueJson,
    runFalQueueJob,
} from "../../utils/falQueue.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchFalVideo, runAzureFalVideo } from "../utils/azureFalVideo.ts";
import { falBillableUnits } from "../utils/falBillableUnits.ts";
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
interface KlingResult {
    video?: {
        url?: string;
        content_type?: string;
        duration?: number;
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
    let resultResponse: Response;
    let requestId: string | undefined;
    if (azure) {
        ({ response: resultResponse, requestId } = await runAzureFalVideo(
            "Fal-Kling-V3-Pro",
            "kling/v3/pro",
            operation,
            requestBody,
        ));
    } else {
        const apiKey = getImageEnv("FAL_KEY");
        if (!apiKey) {
            throw UpstreamError.fromProvider(500, {
                message: "FAL_KEY environment variable is required",
            });
        }
        resultResponse = await runFalQueueJob({
            endpoint: `https://queue.fal.run/fal-ai/kling-video/${KLING_MODELS[model]}/${operation}`,
            body: requestBody,
            headers: { Authorization: `Key ${apiKey}` },
            label: "Kling",
            retryReads: true,
        });
    }
    const result = await readFalQueueJson<KlingResult>(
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
        : await fetchFalQueueRead(result.video.url, {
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
