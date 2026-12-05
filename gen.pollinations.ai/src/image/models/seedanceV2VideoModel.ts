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
import type { VideoGenerationResult } from "../createAndReturnVideos.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";

const logOps = debug("pollinations:seedance2:ops");
const logError = debug("pollinations:seedance2:error");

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

type LengthParams = Omit<ImageParams, "model">;

const canChooseDuration = (params: LengthParams) =>
    params.duration === undefined && !!params.reference_videos?.length;

function resolveAspectRatio(params: LengthParams): string {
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
    return canChooseDuration(params) ? "adaptive" : "16:9";
}

/** Whether Replicate picks the output length: an adaptive edit of a
 * reference video with no requested duration. */
export const seedanceV2PicksLength = (params: LengthParams) =>
    canChooseDuration(params) && resolveAspectRatio(params) === "adaptive";

export async function callSeedanceV2API(
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> {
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

    logOps(`${definition.title} input:`, {
        prompt: prompt.slice(0, 80),
        duration: input.duration,
        resolution: input.resolution,
        aspect_ratio: input.aspect_ratio,
        generate_audio: input.generate_audio,
        seed: input.seed,
        image: input.image ? "[url]" : undefined,
        last_frame_image: input.last_frame_image ? "[url]" : undefined,
        reference_images: input.reference_images?.map(() => "[url]"),
        reference_videos: input.reference_videos?.map(() => "[url]"),
        reference_audios: input.reference_audios?.map(() => "[url]"),
    });

    let videoUrl: string;
    let actualDurationSeconds: number | undefined;
    try {
        const result = await runReplicatePrediction<SeedanceV2Input, string>({
            model: modelName,
            input,
        });
        videoUrl = result.output;
        actualDurationSeconds = result.videoOutputDurationSeconds;
        if (autoDuration && actualDurationSeconds === undefined) {
            throw UpstreamError.fromProvider(502, {
                message: `${definition.title} response is missing output video duration`,
            });
        }
        logOps(`${definition.title} prediction succeeded:`, {
            id: result.id,
            predict_time: result.predictTimeSeconds,
            video_output_duration: actualDurationSeconds,
        });
    } catch (err) {
        logError(`${definition.title} prediction call failed:`, err);
        throw toReplicateUpstreamError(
            err,
            `${definition.title} generation failed`,
        );
    }

    const videoResponse = await fetchUpstream(videoUrl, {
        errorLabel: `Failed to download ${definition.title} output video`,
    });
    const buffer = Buffer.from(await videoResponse.arrayBuffer());
    logOps(
        `${definition.title} video downloaded:`,
        (buffer.length / 1024 / 1024).toFixed(2),
        "MB",
    );

    // Bill on the actual output length Replicate reports; fall back to the
    // requested duration if the metric is missing.
    const billedDuration = actualDurationSeconds ?? duration;

    return {
        buffer,
        mimeType: "video/mp4",
        durationSeconds: billedDuration,
        trackingData: {
            actualModel: modelName,
            usage: {
                completionVideoSeconds: billedDuration,
            },
        },
    };
}
