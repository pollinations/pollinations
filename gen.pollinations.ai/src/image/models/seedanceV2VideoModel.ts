/**
 * ByteDance Seedance 2.0 family video generation via Replicate.
 *
 * The full model remains 720p locked. All three use the existing
 * safeParams.image convention for T2V/I2V/frame modes. Reference media uses
 * Replicate's native multimodal input fields and remains URL-based.
 */

import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import debug from "debug";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import type { ImageParams, MediaQuoteParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import { videoBody } from "../utils/videoBody.ts";

const logOps = debug("pollinations:seedance2:ops");
const logError = debug("pollinations:seedance2:error");
// A reference video can set the output length (up to 15 s), which can take
// longer than the default 6 minutes. Stay under the 15-minute Durable Object
// alarm limit so the result gets cached.
const REFERENCE_VIDEO_DEADLINE_MINUTES = 14;

interface SeedanceV2Input {
    prompt: string;
    duration: number;
    resolution: "480p" | "720p";
    aspect_ratio: string;
    generate_audio: boolean;
    seed?: number;
    image?: string;
    last_frame_image?: string;
    reference_images?: string[];
    reference_videos?: string[];
    reference_audios?: string[];
}

/** Whether Replicate picks the output length: an adaptive edit of a
 * reference video with no requested duration. The price quote uses it too. */
export const seedanceV2PicksLength = (
    params: Pick<
        MediaQuoteParams,
        "duration" | "reference_videos" | "aspectRatio" | "dimensionsExplicit"
    >,
) =>
    params.duration === undefined &&
    !!params.reference_videos?.length &&
    (params.aspectRatio
        ? params.aspectRatio === "adaptive"
        : !params.dimensionsExplicit);

function resolveAspectRatio(params: ImageParams): string {
    if (seedanceV2PicksLength(params)) return "adaptive";
    if (params.aspectRatio) return params.aspectRatio;
    if (params.dimensionsExplicit) {
        return closestRatioLogSpace(params.width, params.height, [
            "16:9",
            "4:3",
            "1:1",
            "3:4",
            "9:16",
            "21:9",
        ]);
    }
    return "16:9";
}

export async function callSeedanceV2API(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const modelName = safeParams.model;
    const definition = IMAGE_SERVICES[modelName] as ModelDefinition;
    const resolution = (safeParams.resolution ??
        definition.resolutions?.[0] ??
        "720p") as SeedanceV2Input["resolution"];

    const aspectRatio = resolveAspectRatio(safeParams);
    // Replicate uses -1 to choose the output duration.
    const autoDuration = seedanceV2PicksLength(safeParams);
    const duration = autoDuration ? -1 : (safeParams.duration ?? 5);

    const images = safeParams.image ?? [];

    const input: SeedanceV2Input = {
        prompt,
        duration,
        resolution,
        aspect_ratio: aspectRatio,
        generate_audio: safeParams.audio ?? true,
    };
    if (safeParams.seed !== undefined) {
        input.seed = safeParams.seed;
    }
    if (images.length >= 1) input.image = await toDataUri(images[0]);
    if (images.length >= 2) input.last_frame_image = await toDataUri(images[1]);
    if (safeParams.reference_images?.length) {
        input.reference_images = safeParams.reference_images;
    }
    if (safeParams.reference_videos?.length) {
        input.reference_videos = safeParams.reference_videos;
    }
    if (safeParams.reference_audios?.length) {
        input.reference_audios = safeParams.reference_audios;
    }

    let videoUrl: string;
    let actualDurationSeconds: number | undefined;
    try {
        const result = await runReplicatePrediction<SeedanceV2Input, string>({
            model: modelName,
            input,
            predictionDeadlineMinutes: input.reference_videos
                ? REFERENCE_VIDEO_DEADLINE_MINUTES
                : undefined,
        });
        videoUrl = result.output;
        actualDurationSeconds = result.videoOutputDurationSeconds;
        if (autoDuration && actualDurationSeconds === undefined) {
            throw UpstreamError.fromProvider(502, {
                message: `${definition.title} response is missing output video duration`,
            });
        }
        logOps(`${definition.title} prediction succeeded:`, {
            predict_time: result.predictTimeSeconds,
            video_output_duration: actualDurationSeconds,
        });
    } catch (err) {
        logError(`${definition.title} prediction call failed`);
        throw toReplicateUpstreamError(
            err,
            `${definition.title} generation failed`,
        );
    }

    const videoResponse = await fetchUpstream(videoUrl, {
        errorLabel: `Failed to download ${definition.title} output video`,
    });

    // Bill on the actual output length Replicate reports; fall back to the
    // requested duration if the metric is missing.
    const billedDuration = actualDurationSeconds ?? duration;

    return {
        ...videoBody(videoResponse),
        durationSeconds: billedDuration,
        trackingData: {
            actualModel: modelName,
            usage: {
                completionVideoSeconds: billedDuration,
            },
        },
    };
}
