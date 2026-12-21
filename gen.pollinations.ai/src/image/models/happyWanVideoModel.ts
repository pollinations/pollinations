import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    type ReplicatePrediction,
    replicateResult,
    runReplicatePrediction,
    submitReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import { videoBody } from "../utils/videoBody.ts";

const HAPPYWAN_MODELS = {
    standard: "alibaba/happywan",
    prime: "alibaba/happywan-prime",
} as const;

type HappyWanVariant = keyof typeof HAPPYWAN_MODELS;

const HAPPYWAN_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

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
    // Default dimensions are not a request: leave the provider's adaptive shape.
    if (safeParams.dimensionsExplicit) {
        return closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            HAPPYWAN_RATIOS,
        );
    }
    return undefined;
}

/**
 * Alibaba: extend "only accepts reference_video. Do not mix in reference_image
 * or reference_audio." Replicate's flat schema doesn't show it; fal's extend
 * endpoint has no field for them.
 */
function rejectExtendReferences(params: ImageParams) {
    if (
        params.task_type === "extend" &&
        (params.reference_images?.length || params.reference_audios?.length)
    ) {
        throw UpstreamError.fromProvider(400, {
            message: "HappyWan extend accepts only reference_videos.",
        });
    }
}

async function happyWanInput(prompt: string, safeParams: ImageParams) {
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
    rejectExtendReferences(safeParams);
    const requestedDuration = safeParams.duration ?? 5;
    const taskType = safeParams.task_type;
    // Edit and extend need "adaptive"; edit also needs -1 to keep the
    // source video's length.
    const followsSource = taskType === "edit" || taskType === "extend";
    const aspect = followsSource ? "adaptive" : happyWanAspect(safeParams);

    return {
        prompt,
        duration: taskType === "edit" ? -1 : requestedDuration,
        // 480p is the cheapest tier and the registry's base rate.
        resolution: safeParams.resolution ?? "480p",
        generate_audio: safeParams.audio ?? true,
        ...(aspect ? { aspect_ratio: aspect } : {}),
        ...(taskType ? { task_type: taskType } : {}),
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
}

export type HappyWanPrediction = ReplicatePrediction<string | string[]>;

export async function submitHappyWan(
    prompt: string,
    params: ImageParams,
    deadlineAt: number,
) {
    const input = await happyWanInput(prompt, params);
    const prediction = await submitReplicatePrediction<string | string[]>(
        {
            model: params.model,
            input,
        },
        deadlineAt,
    ).catch(happyWanError);
    if (!prediction.id) throw new Error("Missing Replicate prediction ID");
    return prediction.id;
}

function happyWanError(error: unknown): never {
    throw toReplicateUpstreamError(error, "HappyWan generation failed");
}

export async function callHappyWanAPI(
    prompt: string,
    safeParams: ImageParams,
    variant: HappyWanVariant,
): Promise<StreamedVideoGenerationResult> {
    const input = await happyWanInput(prompt, safeParams);
    const result = await runReplicatePrediction<
        typeof input,
        string | string[]
    >({
        model: HAPPYWAN_MODELS[variant],
        input,
    }).catch(happyWanError);
    return happyWanVideo(result, safeParams);
}

export async function finishHappyWan(
    prediction: HappyWanPrediction,
    params: ImageParams,
) {
    try {
        return happyWanVideo(replicateResult(prediction), params);
    } catch (error) {
        happyWanError(error);
    }
}

function happyWanVideo(
    result: ReturnType<typeof replicateResult<string | string[]>>,
    safeParams: ImageParams,
) {
    const resolution =
        result.videoBilling?.resolution_target ?? result.videoResolutionTarget;
    const billedSeconds =
        result.videoBilling?.video_output_duration_seconds ??
        result.videoOutputDurationSeconds;
    if (
        (resolution !== "480p" &&
            resolution !== "720p" &&
            resolution !== "1080p") ||
        typeof billedSeconds !== "number" ||
        !Number.isFinite(billedSeconds) ||
        billedSeconds <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "Replicate returned no valid HappyWan billing receipt.",
        });
    }
    // With reference video, this receipt field already includes weighted input seconds.
    const output = Array.isArray(result.output)
        ? result.output[0]
        : result.output;
    if (typeof output !== "string" || !output) {
        throw UpstreamError.fromProvider(502, {
            message: "Replicate returned no HappyWan video URL.",
        });
    }
    return downloadHappyWan(output, safeParams.duration ?? 5, {
        actualModel: safeParams.model,
        usage: { completionVideoSeconds: billedSeconds },
        pricingInput: { resolution },
    });
}

export async function callHappyWanFalAPI(
    prompt: string,
    params: ImageParams,
    variant: HappyWanVariant,
): Promise<StreamedVideoGenerationResult> {
    const key = getImageEnv("FAL_KEY");
    if (!key)
        throw UpstreamError.fromProvider(500, {
            message: "HappyWan fal is not configured",
        });

    const [first, last] = params.image ?? [];
    const hasReferences =
        params.reference_images?.length ||
        params.reference_videos?.length ||
        params.reference_audios?.length;
    if (first && hasReferences) {
        throw UpstreamError.fromProvider(400, {
            message: "HappyWan frames and reference media cannot be combined.",
        });
    }

    // fal serves edit and extend as their own endpoints. The first reference
    // video is the source; any others stay references.
    const taskType = params.task_type;
    const sourceTask =
        taskType === "edit" || taskType === "extend" ? taskType : undefined;
    const [source, ...otherVideos] = params.reference_videos ?? [];
    rejectExtendReferences(params);
    const mode = sourceTask
        ? `${sourceTask}-video`
        : hasReferences
          ? "reference-to-video"
          : first
            ? "image-to-video"
            : "text-to-video";
    const endpoint = `alibaba/happy-wan/${variant === "prime" ? "prime/" : ""}${mode}`;
    const headers = { Authorization: `Key ${key}` };
    const resolution = params.resolution ?? "480p";
    const duration = params.duration ?? 5;
    const audio = params.audio ?? true;
    const body = sourceTask
        ? {
              prompt,
              resolution,
              audio,
              video_url: source,
              reference_video_urls: otherVideos,
              ...(sourceTask === "extend"
                  ? { duration }
                  : {
                        reference_image_urls: params.reference_images,
                        reference_audio_urls: params.reference_audios,
                    }),
          }
        : {
              prompt,
              resolution,
              aspect_ratio: happyWanAspect(params),
              duration,
              audio,
              ...(first ? { start_image_url: first } : {}),
              ...(last ? { end_image_url: last } : {}),
              reference_image_urls: params.reference_images,
              reference_video_urls: params.reference_videos,
              reference_audio_urls: params.reference_audios,
          };
    const unitCost = await falUnitPrice(endpoint, key);
    const submission = await fetchUpstream(
        `https://queue.fal.run/${endpoint}`,
        {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            errorLabel: "HappyWan fal submission failed",
        },
    );
    const { status_url, response_url } = (await submission.json()) as {
        status_url?: string;
        response_url?: string;
    };
    if (!status_url || !response_url) {
        throw UpstreamError.fromProvider(502, {
            message: "HappyWan fal returned no job URLs",
        });
    }
    for (;;) {
        const response = await fetchUpstream(status_url, {
            headers,
            errorLabel: "HappyWan fal status check failed",
        });
        const { status } = (await response.json()) as { status?: string };
        if (status === "COMPLETED") break;
        if (status !== "IN_QUEUE" && status !== "IN_PROGRESS") {
            throw UpstreamError.fromProvider(502, {
                message: "HappyWan fal generation failed",
            });
        }
        await sleep(2000);
    }
    const response = await fetchUpstream(response_url, {
        headers,
        errorLabel: "HappyWan fal result fetch failed",
    });
    const units = falBillableUnits(response);
    const result = (await response.json()) as {
        duration?: number;
        video?: { url?: string };
    };
    if (
        !result.video?.url ||
        !Number.isFinite(result.duration) ||
        !result.duration ||
        result.duration <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "HappyWan fal returned incomplete video metadata",
        });
    }

    const primary = IMAGE_SERVICES[HAPPYWAN_MODELS[variant]];
    const outputRate =
        primary.costVariants?.[resolution]?.completionVideoSeconds ??
        primary.cost.completionVideoSeconds;
    // fal's reported units are weighted relative to Standard 480p ($0.05 list).
    // The catalog API supplies the actual unit price, including a promotion.
    const billedSeconds = (units * 0.05) / outputRate;
    return downloadHappyWan(result.video.url, result.duration, {
        actualModel: params.model,
        usage: { completionVideoSeconds: billedSeconds },
        pricingInput: { resolution },
        providerBilling: { units, unitCost },
    });
}

async function downloadHappyWan(
    url: string,
    durationSeconds: number,
    trackingData: StreamedVideoGenerationResult["trackingData"],
): Promise<StreamedVideoGenerationResult> {
    const response = await fetchUpstream(url, {
        errorLabel: "Failed to download HappyWan video",
    });
    return {
        ...videoBody(response),
        durationSeconds,
        trackingData,
    };
}
