import { UpstreamError } from "@shared/error.ts";
import { MEDIA_INPUTS } from "@shared/registry/media-inputs.ts";
/**
 * Alibaba Wan video generation via Replicate.
 *
 * Moved off Alibaba DashScope (provider consolidation onto Replicate, which we
 * already use for Seedance). Replicate splits text-to-video and image-to-video
 * into separate models, so each variant routes by whether a first frame is
 * supplied:
 *   - wan-fast → wan-2.2-t2v-fast / wan-2.2-i2v-fast  (480p, ~5s, silent)
 *   - wan      → wan-2.6-t2v      / wan-2.6-i2v       (720p, native audio)
 *   - wan-pro  → wan-2.7-t2v / wan-2.7-i2v / wan-2.7-r2v (720p or 1080p)
 *
 * Replicate prices Wan video per-second by mode and resolution. wan-pro exposes
 * T2V, I2V, and R2V through one public model ID. Billing selects the matching
 * rate from the request resolution and whether an input frame routed to I2V.
 * R2V (reference_images / reference_videos) is $0.10/s, same as T2V.
 *
 * wan-pro also serves task_type=edit (wan-2.7-videoedit, $0.10/s at both
 * resolutions, keeps the source length) and task_type=extend (wan-2.7-i2v
 * with first_clip at the I2V rate; `duration` is the total length including
 * the source clip, which the output also contains). For an edit, Replicate's
 * billed seconds include the source: a 3 s edit reported 6 (2026-12-18).
 */

import debug from "debug";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import { videoBody } from "../utils/videoBody.ts";

const logOps = debug("pollinations:wan:ops");
const logError = debug("pollinations:wan:error");

interface WanVariantConfig {
    t2vModel: string;
    i2vModel: string;
    r2vModel?: string;
    /** task_type=edit: restyle reference_videos[0] at its own length. */
    editModel?: string;
    /** task_type=extend: continue reference_videos[0] (I2V `first_clip`). */
    extendModel?: string;
    trackingName: string;
    displayName: string;
    predictionDeadlineMinutes?: number;
    /**
     * Build the Replicate input for the chosen mode. `frames` holds the
     * already-downloaded data URIs: frames[0] = first frame, frames[1] = last.
     */
    buildInput(
        mode: "t2v" | "i2v",
        prompt: string,
        safeParams: ImageParams,
        frames: string[],
    ): Record<string, unknown>;
}

// wan-2.2-fast: aspect_ratio enum is landscape/portrait only.
const WAN_FAST_RATIOS = ["16:9", "9:16"] as const;
// wan-2.7-t2v aspect_ratio enum.
const WAN_PRO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
const WAN_PRO_R2V_MAX_DURATION =
    MEDIA_INPUTS["alibaba/wan-2.7"].maxReferenceSeconds;
const WAN_PRO_PREDICTION_DEADLINE_MINUTES = 15;

/** Pick the supported aspect ratio closest to the request. */
function pickAspect<T extends string>(
    safeParams: ImageParams,
    ratios: readonly T[],
): T {
    const requested = safeParams.aspectRatio;
    if (requested && (ratios as readonly string[]).includes(requested)) {
        return requested as T;
    }
    if (safeParams.width && safeParams.height) {
        return closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            ratios,
        );
    }
    return ratios[0];
}

function withSeed(
    input: Record<string, unknown>,
    safeParams: ImageParams,
): Record<string, unknown> {
    if (safeParams.seed !== undefined) {
        input.seed = safeParams.seed;
    }
    return input;
}

const WAN_FAST_CONFIG: WanVariantConfig = {
    t2vModel: "wan-video/wan-2.2-t2v-fast",
    i2vModel: "wan-video/wan-2.2-i2v-fast",
    trackingName: "alibaba/wan-2.2-fast",
    displayName: "Wan 2.2",
    buildInput(mode, prompt, safeParams, frames) {
        if (mode === "i2v") {
            return withSeed(
                {
                    prompt,
                    image: frames[0],
                    resolution: "480p",
                    ...(frames[1] ? { last_image: frames[1] } : {}),
                },
                safeParams,
            );
        }
        return withSeed(
            {
                prompt,
                resolution: "480p",
                aspect_ratio: pickAspect(safeParams, WAN_FAST_RATIOS),
            },
            safeParams,
        );
    },
};

const WAN_26_CONFIG: WanVariantConfig = {
    t2vModel: "wan-video/wan-2.6-t2v",
    i2vModel: "wan-video/wan-2.6-i2v",
    trackingName: "alibaba/wan-2.6",
    displayName: "Wan 2.6",
    buildInput(mode, prompt, safeParams, frames) {
        const duration = safeParams.duration ?? 5;
        if (mode === "i2v") {
            return withSeed(
                { prompt, image: frames[0], resolution: "720p", duration },
                safeParams,
            );
        }
        // t2v uses an explicit size; lock to the 720p landscape/portrait pair.
        const size =
            pickAspect(safeParams, WAN_FAST_RATIOS) === "9:16"
                ? "720*1280"
                : "1280*720";
        return withSeed({ prompt, size, duration }, safeParams);
    },
};

// Wan 2.7 uses one public model for both supported resolutions. The upstream
// still has separate T2V and I2V routes, selected from the input frames.
function makeWan27Config(
    resolution: "720p" | "1080p",
    trackingName: string,
): WanVariantConfig {
    return {
        t2vModel: "wan-video/wan-2.7-t2v",
        i2vModel: "wan-video/wan-2.7-i2v",
        r2vModel: "wan-video/wan-2.7-r2v",
        editModel: "wan-video/wan-2.7-videoedit",
        extendModel: "wan-video/wan-2.7-i2v",
        trackingName,
        displayName: `Wan 2.7${resolution === "1080p" ? " 1080p" : ""}`,
        predictionDeadlineMinutes: WAN_PRO_PREDICTION_DEADLINE_MINUTES,
        buildInput(mode, prompt, safeParams, frames) {
            const duration = safeParams.duration ?? 5;
            if (mode === "i2v") {
                return withSeed(
                    {
                        prompt,
                        first_frame: frames[0],
                        resolution,
                        duration,
                        ...(frames[1] ? { last_frame: frames[1] } : {}),
                    },
                    safeParams,
                );
            }
            return withSeed(
                {
                    prompt,
                    resolution,
                    aspect_ratio: pickAspect(safeParams, WAN_PRO_RATIOS),
                    duration,
                },
                safeParams,
            );
        },
    };
}

const WAN_27_CONFIG = makeWan27Config("720p", "alibaba/wan-2.7");
const WAN_27_1080P_CONFIG = makeWan27Config("1080p", "alibaba/wan-2.7");

async function generateWanVideo(
    config: WanVariantConfig,
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const images = safeParams.image ?? [];
    const hasFrames = images.length > 0;
    const hasReference =
        (safeParams.reference_images?.length ?? 0) > 0 ||
        (safeParams.reference_videos?.length ?? 0) > 0;

    if (hasFrames && hasReference) {
        throw UpstreamError.fromProvider(400, {
            message:
                "Frame inputs (image[]) and reference media (reference_images, reference_videos) cannot be combined.",
        });
    }

    let model: string;
    let input: Record<string, unknown>;
    const requestedDuration = safeParams.duration ?? 5;
    let mode: string;
    const task = safeParams.task_type;
    const sourceTask = task === "edit" || task === "extend" ? task : undefined;

    if (sourceTask) {
        const sourceModel =
            sourceTask === "edit" ? config.editModel : config.extendModel;
        if (!sourceModel) {
            throw UpstreamError.fromProvider(400, {
                message: `${config.displayName} on this route does not support task_type=${sourceTask}.`,
            });
        }
        const [source, ...otherVideos] = safeParams.reference_videos ?? [];
        const images = safeParams.reference_images ?? [];
        // Edit takes one source video and at most one reference image;
        // extend takes the source video only.
        if (
            !source ||
            otherVideos.length > 0 ||
            images.length > (sourceTask === "edit" ? 1 : 0)
        ) {
            throw UpstreamError.fromProvider(400, {
                message:
                    sourceTask === "edit"
                        ? `${config.displayName} edit takes one reference_videos source and at most one reference image.`
                        : `${config.displayName} extend takes only one reference_videos source.`,
            });
        }
        model = sourceModel;
        mode = sourceTask;
        const resolution = safeParams.resolution ?? "720p";
        input = withSeed(
            sourceTask === "edit"
                ? {
                      prompt,
                      video: source,
                      resolution,
                      ...(images[0] ? { reference_image: images[0] } : {}),
                  }
                : {
                      prompt,
                      first_clip: source,
                      resolution,
                      duration: requestedDuration,
                  },
            safeParams,
        );
    } else if (hasReference) {
        if (!config.r2vModel) {
            throw UpstreamError.fromProvider(400, {
                message: `${config.displayName} does not support reference-to-video.`,
            });
        }
        model = config.r2vModel;
        mode = "r2v";
        if (requestedDuration > WAN_PRO_R2V_MAX_DURATION) {
            throw UpstreamError.fromProvider(400, {
                message: `${config.displayName} reference-to-video supports at most ${WAN_PRO_R2V_MAX_DURATION} seconds.`,
            });
        }
        input = withSeed(
            {
                prompt,
                resolution: safeParams.resolution ?? "720p",
                aspect_ratio: pickAspect(safeParams, WAN_PRO_RATIOS),
                duration: requestedDuration,
                ...(safeParams.reference_images?.length
                    ? { reference_images: safeParams.reference_images }
                    : {}),
                ...(safeParams.reference_videos?.length
                    ? { reference_videos: safeParams.reference_videos }
                    : {}),
            },
            safeParams,
        );
    } else {
        const frameMode: "t2v" | "i2v" = hasFrames ? "i2v" : "t2v";
        model = frameMode === "i2v" ? config.i2vModel : config.t2vModel;
        mode = frameMode;
        const frames = hasFrames
            ? await Promise.all(images.map(toDataUri))
            : [];
        input = config.buildInput(frameMode, prompt, safeParams, frames);
    }

    logOps(`${config.displayName} (${mode}) request`);

    let videoUrl: string;
    let actualDurationSeconds: number | undefined;
    try {
        const result = await runReplicatePrediction<typeof input, string>({
            model,
            input,
            predictionDeadlineMinutes: config.predictionDeadlineMinutes,
        });
        videoUrl = result.output;
        actualDurationSeconds = result.videoOutputDurationSeconds;
        logOps(`${config.displayName} prediction succeeded:`, {
            predict_time: result.predictTimeSeconds,
            video_output_duration: actualDurationSeconds,
        });
    } catch (err) {
        logError(`${config.displayName} prediction call failed`);
        throw toReplicateUpstreamError(
            err,
            `${config.displayName} generation failed`,
        );
    }

    const videoResponse = await fetchUpstream(videoUrl, {
        errorLabel: `Failed to download ${config.displayName} output video`,
    });

    // Bill on Replicate's reported output length when available, else the
    // requested duration. Audio is bundled into the per-second video rate (or
    // absent on wan-fast), so there is no separate audio line.
    // Edit and extend lengths follow the source, so only the receipt knows.
    if (
        sourceTask &&
        !(
            typeof actualDurationSeconds === "number" &&
            actualDurationSeconds > 0
        )
    ) {
        throw UpstreamError.fromProvider(502, {
            message: `${config.displayName} ${sourceTask} returned no output length to bill`,
        });
    }
    const billedDuration = actualDurationSeconds ?? requestedDuration;

    return {
        ...videoBody(videoResponse),
        durationSeconds: billedDuration,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                completionVideoSeconds: billedDuration,
            },
            // Extend runs on the I2V route, which costs more at 1080p.
            ...(sourceTask === "extend"
                ? { pricingInput: { hasImage: true } }
                : {}),
        },
    };
}

/** Wan 2.6 via Replicate — T2V / I2V at 720p with native audio. */
export function callWanAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    return generateWanVideo(WAN_26_CONFIG, prompt, safeParams);
}

/** Wan 2.2 fast via Replicate — T2V / I2V at 480p, silent, ~5s. */
export function callWanFastAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    return generateWanVideo(WAN_FAST_CONFIG, prompt, safeParams);
}

/** Wan 2.7 via Replicate — T2V / I2V with native audio + keyframes. */
export function callWanProAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const config =
        safeParams.resolution === "1080p" ? WAN_27_1080P_CONFIG : WAN_27_CONFIG;
    return generateWanVideo(config, prompt, safeParams);
}
