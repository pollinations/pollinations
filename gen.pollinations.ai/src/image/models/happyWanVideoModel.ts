/**
 * HappyWan (Alibaba) video generation via Replicate.
 *
 * One Replicate model covers text-to-video, first/last frames, and reference
 * inputs, so there is no per-mode model split. Replicate bills per second of
 * output video at the selected resolution. Standard and Prime are separate
 * Replicate models.
 */

import { UpstreamError } from "@shared/error.ts";
import debug from "debug";
import type { VideoGenerationResult } from "../createAndReturnVideos.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";

const logOps = debug("pollinations:happywan:ops");
const logError = debug("pollinations:happywan:error");

const HAPPYWAN_MODELS = {
    standard: "alibaba/happywan",
    prime: "alibaba/happywan-prime",
} as const;

export type HappyWanVariant = keyof typeof HAPPYWAN_MODELS;

const HAPPYWAN_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const PREDICTION_DEADLINE_MINUTES = 15;

/** Requested aspect ratio if Replicate supports it, else the closest match. */
function happyWanAspect(safeParams: ImageParams): string | undefined {
    const requested = safeParams.aspectRatio;
    if (requested === "adaptive") return requested;
    if (
        requested &&
        (HAPPYWAN_RATIOS as readonly string[]).includes(requested)
    ) {
        return requested;
    }
    if (safeParams.width && safeParams.height) {
        return closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            HAPPYWAN_RATIOS,
        );
    }
    return undefined;
}

export async function callHappyWanAPI(
    prompt: string,
    safeParams: ImageParams,
    variant: HappyWanVariant,
): Promise<VideoGenerationResult> {
    const images = safeParams.image ?? [];
    const hasReference =
        (safeParams.reference_images?.length ?? 0) > 0 ||
        (safeParams.reference_videos?.length ?? 0) > 0 ||
        (safeParams.reference_audios?.length ?? 0) > 0;

    if (images.length > 0 && hasReference) {
        throw UpstreamError.fromProvider(400, {
            message:
                "Frame inputs (image[]) and reference media (reference_images, reference_videos, reference_audios) cannot be combined for HappyWan.",
        });
    }

    const frames =
        images.length > 0 ? await Promise.all(images.map(toDataUri)) : [];
    const requestedDuration = safeParams.duration ?? 5;
    const aspect = happyWanAspect(safeParams);

    const input = {
        prompt,
        duration: requestedDuration,
        // 480p is the cheapest tier and the registry's base rate.
        resolution: safeParams.resolution ?? "480p",
        generate_audio: safeParams.audio ?? true,
        ...(aspect ? { aspect_ratio: aspect } : {}),
        ...(frames[0] ? { first_frame_image: frames[0] } : {}),
        ...(frames[1] ? { last_frame_image: frames[1] } : {}),
        ...(safeParams.reference_images?.length
            ? { reference_images: safeParams.reference_images }
            : {}),
        ...(safeParams.reference_videos?.length
            ? { reference_videos: safeParams.reference_videos }
            : {}),
        ...(safeParams.reference_audios?.length
            ? { reference_audios: safeParams.reference_audios }
            : {}),
    };

    logOps(`HappyWan ${variant} input:`, {
        ...input,
        prompt: prompt.slice(0, 80),
        first_frame_image: input.first_frame_image ? "[data uri]" : undefined,
        last_frame_image: input.last_frame_image ? "[data uri]" : undefined,
    });

    let videoUrl: string;
    let actualDurationSeconds: number | undefined;
    try {
        const result = await runReplicatePrediction<typeof input, string>({
            model: HAPPYWAN_MODELS[variant],
            input,
            predictionDeadlineMinutes: PREDICTION_DEADLINE_MINUTES,
        });
        videoUrl = result.output;
        actualDurationSeconds = result.videoOutputDurationSeconds;
        logOps("HappyWan prediction succeeded:", {
            id: result.id,
            predict_time: result.predictTimeSeconds,
            video_output_duration: actualDurationSeconds,
        });
    } catch (err) {
        logError("HappyWan prediction call failed:", err);
        throw toReplicateUpstreamError(err, "HappyWan generation failed");
    }

    const videoResponse = await fetchUpstream(videoUrl, {
        errorLabel: "Failed to download HappyWan output video",
    });
    const buffer = Buffer.from(await videoResponse.arrayBuffer());

    return {
        buffer,
        mimeType: "video/mp4",
        durationSeconds: requestedDuration,
        trackingData: {
            actualModel: safeParams.model,
            // Bill on Replicate's reported output length, else the requested one.
            usage: {
                completionVideoSeconds:
                    actualDurationSeconds ?? requestedDuration,
            },
        },
    };
}
