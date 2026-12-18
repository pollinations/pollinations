import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { FalError, runFalJobResponse } from "../../model3d/models/falClient.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
    contentPolicyMessage,
} from "../utils/contentModeration.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    downloadUserImage,
    readImageDimensions,
} from "../utils/imageDownload.ts";
import { videoBody } from "../utils/videoBody.ts";
import { FLUX3_ASPECT_RATIOS } from "./openRouterImageModel.ts";
import { resolveGrokAspectRatio } from "./openRouterVideoModel.ts";
import type { StreamedVideoGenerationResult } from "./veoVideoModel.ts";

const RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;
const WAN_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
const WAN_TURBO_RATIOS = ["16:9", "9:16", "1:1"] as const;
const SEEDANCE_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

type FalFile = { url?: string; content_type?: string; duration?: number };

function requireFalKey(): string {
    const key = getImageEnv("FAL_KEY");
    if (!key)
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY is not configured",
        });
    return key;
}

function toUpstreamError(error: unknown, label: string): UpstreamError {
    if (error instanceof UpstreamError) return error;
    if (error instanceof FalError) {
        return UpstreamError.fromProvider(error.status ?? 502, {
            message: error.message,
            responseBody: error.responseBody,
        });
    }
    return UpstreamError.fromProvider(502, {
        message: error instanceof Error ? error.message : `${label} failed`,
    });
}

async function downloadFile(file: FalFile | undefined, label: string) {
    if (!file?.url)
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned no output`,
        });
    const response = await fetchUpstream(file.url, {
        errorLabel: `Failed to download ${label} output`,
    });
    return {
        response,
        mimeType:
            file.content_type ||
            response.headers.get("content-type") ||
            undefined,
    };
}

async function download(file: FalFile | undefined, label: string) {
    const { response, mimeType } = await downloadFile(file, label);
    return { buffer: Buffer.from(await response.arrayBuffer()), mimeType };
}

// A supported aspectRatio wins unless the caller set width or height.
function aspectRatio(
    params: ImageParams,
    ratios: readonly string[] = RATIOS,
): string {
    const requested = params.aspectRatio;
    if (!params.dimensionsExplicit && requested && ratios.includes(requested)) {
        return requested;
    }
    return closestRatioLogSpace(params.width, params.height, ratios);
}

function withSeed(
    input: Record<string, unknown>,
    params: ImageParams,
): Record<string, unknown> {
    return params.seed === undefined ? input : { ...input, seed: params.seed };
}

type FalImageFallback = {
    label: string;
    textEndpoint: string;
    editEndpoint: string;
    /** Bill fal's reported units at its live unit price. */
    providerPriced?: boolean;
    /** The endpoint's schema has no seed field. */
    noSeed?: boolean;
};

const IMAGE_CONFIGS: Record<string, FalImageFallback> = {
    "bytedance/seedream-5.0-lite:fal": {
        label: "Seedream 5 Lite",
        textEndpoint: "bytedance/seedream/v5/lite/text-to-image",
        editEndpoint: "bytedance/seedream/v5/lite/edit",
    },
    "black-forest-labs/flux.2-klein-4b:fal": {
        label: "fal FLUX.2 Klein 4B",
        textEndpoint: "fal-ai/flux-2/klein/4b",
        editEndpoint: "fal-ai/flux-2/klein/4b/edit",
    },
    "meta/muse-image-2": {
        label: "Muse Image 2",
        textEndpoint: "meta/muse-image-2",
        editEndpoint: "meta/muse-image-2/edit",
        providerPriced: true,
        noSeed: true,
    },
};

export async function callFalFallbackImage(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const config = IMAGE_CONFIGS[params.model];
    if (!config) {
        throw UpstreamError.fromProvider(400, {
            message: `Unsupported Fal image fallback: ${params.model}`,
        });
    }
    const editing = params.image.length > 0;
    const endpoint = editing ? config.editEndpoint : config.textEndpoint;
    const input = {
        prompt,
        ...(editing ? { image_urls: params.image } : {}),
        image_size: { width: params.width, height: params.height },
        num_images: 1,
    };
    let result: Record<string, unknown>;
    let providerBilling: { units: number; unitCost: number } | undefined;
    try {
        const apiKey = requireFalKey();
        const unitCost = config.providerPriced
            ? await falUnitPrice(endpoint, apiKey)
            : undefined;
        const response = await runFalJobResponse(
            {
                endpoint,
                input: config.noSeed ? input : withSeed(input, params),
            },
            apiKey,
        );
        if (unitCost !== undefined) {
            providerBilling = { units: falBillableUnits(response), unitCost };
        }
        result = (await response.json()) as Record<string, unknown>;
    } catch (error) {
        throw toUpstreamError(error, config.label);
    }
    // fal returns a black image instead of an error when its checker flags one.
    if ((result.has_nsfw_concepts as boolean[] | undefined)?.[0] === true) {
        throw new UpstreamError(CONTENT_POLICY_STATUS, {
            message: contentPolicyMessage(
                "fal safety checker flagged the image",
            ),
            errorCode: CONTENT_POLICY_ERROR_CODE,
        });
    }
    try {
        const { buffer, mimeType } = await download(
            (result.images as FalFile[] | undefined)?.[0],
            config.label,
        );
        return {
            buffer,
            mimeType,
            trackingData: {
                actualModel: params.model,
                // fal prices Seedream edits per output image; references are free.
                usage: { completionImageTokens: 1 },
                ...(providerBilling ? { providerBilling } : {}),
            },
        };
    } catch (error) {
        throw toUpstreamError(error, config.label);
    }
}

const FAL_FLUX31_RATIOS = FLUX3_ASPECT_RATIOS.filter(
    (ratio) => ratio !== "9:21",
);

export async function callFalFlux31Image(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    // OpenRouter accepts this ratio, which fal's Fast endpoints do not expose.
    if (params.aspectRatio === "9:21") {
        throw UpstreamError.fromProvider(501, {
            message: "fal FLUX 3.1 Fast does not support the 9:21 aspect ratio",
        });
    }
    const editing = params.image.length > 0;
    const endpoint = editing
        ? "blackforestlabs/flux-3.1/fast/edit-image"
        : "blackforestlabs/flux-3.1/fast/text-to-image";
    try {
        const key = requireFalKey();
        const unitCost = await falUnitPrice(endpoint, key);
        const images = await Promise.all(
            params.image.map(async (url) => {
                const { buffer, mimeType } = await downloadUserImage(url);
                return `data:${mimeType};base64,${Buffer.from(buffer).toString("base64")}`;
            }),
        );
        const response = await runFalJobResponse(
            {
                endpoint,
                input: {
                    prompt,
                    resolution: params.resolution ?? "1k",
                    aspect_ratio:
                        params.aspectRatio === "adaptive"
                            ? "auto"
                            : (params.aspectRatio ??
                              closestRatioLogSpace(
                                  params.width,
                                  params.height,
                                  FAL_FLUX31_RATIOS,
                              )),
                    ...(editing ? { image_urls: images } : {}),
                },
            },
            key,
        );
        const units = falBillableUnits(response);
        const result = await response.json<{ images?: FalFile[] }>();
        return {
            ...(await download(result.images?.[0], "fal FLUX 3.1 Fast")),
            trackingData: {
                actualModel: endpoint,
                providerBilling: { units, unitCost },
                usage: { completionImageTokens: 1 },
            },
        };
    } catch (error) {
        throw toUpstreamError(error, "fal FLUX 3.1 Fast");
    }
}

type FalVideoConfig = {
    textEndpoint: string;
    imageEndpoint: string;
    input: (
        params: ImageParams,
        duration: number,
        hasImage: boolean,
    ) => Record<string, unknown>;
    // Endpoints whose "auto" ratio rejects some input images: send the
    // closest of these to the image's own shape instead.
    imageRatios?: readonly string[];
    // fal bills a video that xAI's moderation rejects after generating it.
    billsRejectedVideos?: boolean;
    // Charge fal's reported units at the endpoint's live price.
    providerPriced?: boolean;
    // The endpoints' schemas have no seed field.
    noSeed?: boolean;
    // Endpoint and input for task_type or reference media requests, when the
    // model serves them on their own endpoints. Billed on fal's reported
    // units at the endpoint's live price.
    mediaRequest?: (params: ImageParams) => FalMediaRequest | undefined;
};

type FalMediaRequest = {
    endpoint: string;
    input: Record<string, unknown>;
    noSeed?: boolean;
};

const MUSE_VIDEO = "meta/muse-video-2";

// Muse edits videos (or follows them as references) on video-to-video,
// continues one on continue-video (output is only the new part), and
// follows images and audio on reference-to-video.
function museMediaRequest(params: ImageParams): FalMediaRequest | undefined {
    const videos = params.reference_videos ?? [];
    const references = {
        ...(params.reference_images?.length
            ? { reference_image_urls: params.reference_images }
            : {}),
        ...(params.reference_audios?.length
            ? { reference_audio_urls: params.reference_audios }
            : {}),
    };
    if (params.task_type === "extend") {
        if (videos.length > 1) {
            throw UpstreamError.fromProvider(400, {
                message:
                    "Muse Video 2 extends one source video; other reference_videos are not supported.",
            });
        }
        return {
            endpoint: `${MUSE_VIDEO}/continue-video`,
            input: {
                video_url: videos[0],
                duration: params.duration ?? 5,
                ...references,
            },
        };
    }
    if (videos.length) {
        // An edit keeps fal's output length unless the caller sets one.
        const duration =
            params.task_type === "edit"
                ? params.duration
                : (params.duration ?? 5);
        return {
            endpoint: `${MUSE_VIDEO}/video-to-video`,
            input: {
                video_urls: videos,
                ...(duration !== undefined ? { duration } : {}),
                ...(params.aspectRatio
                    ? { aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS) }
                    : {}),
                ...references,
            },
        };
    }
    if (!params.reference_images?.length && !params.reference_audios?.length)
        return undefined;
    return {
        endpoint: `${MUSE_VIDEO}/reference-to-video`,
        input: {
            duration: params.duration ?? 5,
            aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS),
            ...references,
        },
    };
}

const SEEDANCE_26_TASKS = {
    auto: "auto",
    reference: "reference",
    edit: "editing",
    extend: "extension",
} as const;

// Reference media and task_type run on the reference endpoint, the only one
// that takes a seed. With a source video and no duration, fal picks the length;
// an automatic ratio follows the source.
function seedance26MediaRequest(
    params: ImageParams,
): FalMediaRequest | undefined {
    const images = params.reference_images ?? [];
    const videos = params.reference_videos ?? [];
    const audios = params.reference_audios ?? [];
    if (!params.task_type && !images.length && !videos.length && !audios.length)
        return undefined;
    const automatic =
        params.aspectRatio === "adaptive" ||
        (videos.length > 0 &&
            !params.aspectRatio &&
            !params.dimensionsExplicit);
    return {
        endpoint: "bytedance/seedance-2.6/reference-to-video",
        input: withSeed(
            {
                ...(params.task_type
                    ? { task: SEEDANCE_26_TASKS[params.task_type] }
                    : {}),
                duration: String(
                    params.duration ?? (videos.length ? "auto" : 5),
                ),
                aspect_ratio: automatic
                    ? "auto"
                    : aspectRatio(params, SEEDANCE_RATIOS),
                resolution: params.resolution ?? "720p",
                generate_audio: params.audio ?? true,
                ...(images.length ? { image_urls: images } : {}),
                ...(videos.length ? { video_urls: videos } : {}),
                ...(audios.length ? { audio_urls: audios } : {}),
            },
            params,
        ),
    };
}

const VIDEO_CONFIGS: Record<string, FalVideoConfig> = {
    "x-ai/grok-imagine-video:fal": {
        textEndpoint: "xai/grok-imagine-video/text-to-video",
        imageEndpoint: "xai/grok-imagine-video/image-to-video",
        // An edit keeps the source's length and shape: send only the source.
        mediaRequest: (params) =>
            params.task_type === "edit" && params.reference_videos?.[0]
                ? {
                      endpoint: "xai/grok-imagine-video/edit-video",
                      input: { video_url: params.reference_videos[0] },
                      noSeed: true,
                  }
                : undefined,
        input: (params, duration) => ({
            duration,
            resolution: "720p",
            aspect_ratio: resolveGrokAspectRatio(params),
        }),
        billsRejectedVideos: true,
        providerPriced: true,
    },
    "x-ai/grok-imagine-video-1.5:fal": {
        textEndpoint: "xai/grok-imagine-video/v1.5/text-to-video",
        imageEndpoint: "xai/grok-imagine-video/v1.5/image-to-video",
        input: (params, duration, hasImage) => ({
            duration,
            resolution: params.resolution ?? "720p",
            ...(!hasImage ? { aspect_ratio: aspectRatio(params) } : {}),
        }),
        // Settle on fal's weighted billable units at the endpoint's live
        // price, like the grok-imagine-video:fal sibling: the registry's
        // per-second sheet stays the quote, the receipt settles.
        providerPriced: true,
    },
    "alibaba/wan-2.6:fal": {
        textEndpoint: "wan/v2.6/text-to-video",
        imageEndpoint: "wan/v2.6/image-to-video",
        input: (params, duration, hasImage) => ({
            duration,
            resolution: "720p",
            ...(!hasImage
                ? { aspect_ratio: aspectRatio(params, WAN_RATIOS) }
                : {}),
        }),
    },
    // Primary route for alibaba/wan-2.2-fast (moved off Replicate, 2026-10-21).
    // Fal Turbo endpoints; tracking keeps the requested (base) model id.
    "alibaba/wan-2.2-fast": {
        textEndpoint: "fal-ai/wan/v2.2-a14b/text-to-video/turbo",
        imageEndpoint: "fal-ai/wan/v2.2-a14b/image-to-video/turbo",
        // "auto" fails on e.g. 4:3 photos ("resolved output size 720x544 is
        // not supported").
        imageRatios: WAN_TURBO_RATIOS,
        input: (params, _duration, hasImage) => ({
            resolution: "480p",
            ...(!hasImage
                ? {
                      // Keep Replicate's 16:9 default when the caller sets
                      // neither a ratio nor dimensions.
                      aspect_ratio:
                          params.aspectRatio || params.dimensionsExplicit
                              ? aspectRatio(params, WAN_TURBO_RATIOS)
                              : "16:9",
                  }
                : {}),
            ...(params.image[1] ? { end_image_url: params.image[1] } : {}),
        }),
        // Renders 81 frames (~5 s at 16 fps) in the source's shape; resampling
        // reads the source at 16 fps so its motion keeps its speed.
        mediaRequest: (params) =>
            params.reference_videos?.[0]
                ? {
                      endpoint: "fal-ai/wan/v2.2-a14b/video-to-video",
                      input: {
                          video_url: params.reference_videos[0],
                          resolution: "480p",
                          resample_fps: true,
                      },
                  }
                : undefined,
    },
    "bytedance/seedance-1-pro-fast": {
        textEndpoint: "fal-ai/bytedance/seedance/v1/pro/fast/text-to-video",
        imageEndpoint: "fal-ai/bytedance/seedance/v1/pro/fast/image-to-video",
        input: (params, duration) => ({
            duration,
            resolution: params.resolution ?? "720p",
            aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS),
            camera_fixed: false,
        }),
        providerPriced: true,
    },
    // Image-to-video follows the first frame's ratio and takes an end frame.
    // fal bills tokens, so the text and image endpoints settle on fal's
    // reported units; they take no seed.
    "bytedance/seedance-2.6": {
        textEndpoint: "bytedance/seedance-2.6/text-to-video",
        imageEndpoint: "bytedance/seedance-2.6/image-to-video",
        mediaRequest: seedance26MediaRequest,
        input: (params, duration, hasImage) => ({
            duration: String(duration),
            resolution: params.resolution ?? "720p",
            generate_audio: params.audio ?? true,
            ...(!hasImage
                ? { aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS) }
                : {}),
            ...(params.image[1] ? { end_image_url: params.image[1] } : {}),
        }),
        providerPriced: true,
        noSeed: true,
    },
    // Same aspect ratios as Seedance; image-to-video follows the first frame.
    "heygen/heygen-video-1": {
        textEndpoint: "heygen/heygen-video/text-to-video",
        imageEndpoint: "heygen/heygen-video/image-to-video",
        input: (params, duration, hasImage) => ({
            duration,
            resolution: params.resolution ?? "480p",
            ...(!hasImage
                ? { aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS) }
                : {}),
        }),
        providerPriced: true,
    },
    // Always renders 720p with sound; image-to-video follows the source ratio.
    [MUSE_VIDEO]: {
        textEndpoint: `${MUSE_VIDEO}/text-to-video`,
        imageEndpoint: `${MUSE_VIDEO}/image-to-video`,
        mediaRequest: museMediaRequest,
        input: (params, duration, hasImage) => ({
            duration,
            resolution: "720p",
            ...(!hasImage
                ? { aspect_ratio: aspectRatio(params, SEEDANCE_RATIOS) }
                : {}),
        }),
        providerPriced: true,
        noSeed: true,
    },
    // Renders 5 seconds only; image-to-video follows the source ratio.
    "kandinskylab/kandinsky-6.0-lite": {
        textEndpoint: "fal-ai/kandinsky6-lite/text-to-video",
        imageEndpoint: "fal-ai/kandinsky6-lite/image-to-video",
        input: (params, _duration, hasImage) => ({
            generate_audio: params.audio ?? true,
            ...(!hasImage
                ? {
                      aspect_ratio:
                          !params.dimensionsExplicit &&
                          WAN_RATIOS.some(
                              (ratio) => ratio === params.aspectRatio,
                          )
                              ? params.aspectRatio
                              : aspectRatio(params, WAN_RATIOS),
                  }
                : {}),
        }),
        providerPriced: true,
    },
};

async function inputImageRatio(
    url: string,
    ratios: readonly string[],
): Promise<string | undefined> {
    const { buffer, mimeType } = await downloadUserImage(url);
    const size = readImageDimensions(buffer, mimeType);
    return size
        ? closestRatioLogSpace(size.width, size.height, ratios)
        : undefined;
}

export async function callFalFallbackVideo(
    prompt: string,
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const config = VIDEO_CONFIGS[params.model];
    if (!config) {
        throw UpstreamError.fromProvider(400, {
            message: `Unsupported Fal video fallback: ${params.model}`,
        });
    }
    const media = config.mediaRequest?.(params);
    // Never drop a task or source video the route has no endpoint for.
    if (!media && (params.task_type || params.reference_videos?.length)) {
        throw UpstreamError.fromProvider(400, {
            message: `${params.model} cannot serve ${params.task_type ? `task_type=${params.task_type}` : "reference_videos"}.`,
        });
    }
    const image = params.image[0];
    const duration = params.duration ?? 5;
    const usage = {
        ...(image ? { promptImageTokens: params.image.length } : {}),
        completionVideoSeconds: duration,
    };
    try {
        const endpoint =
            media?.endpoint ??
            (image ? config.imageEndpoint : config.textEndpoint);
        const apiKey = requireFalKey();
        const unitCost =
            config.providerPriced || media
                ? await falUnitPrice(endpoint, apiKey)
                : undefined;
        const imageRatio =
            !media && image && config.imageRatios
                ? await inputImageRatio(image, config.imageRatios)
                : undefined;
        const input = media
            ? { prompt, ...media.input }
            : {
                  prompt,
                  ...config.input(params, duration, Boolean(image)),
                  ...(image ? { image_url: image } : {}),
                  ...(imageRatio ? { aspect_ratio: imageRatio } : {}),
              };
        const response = await runFalJobResponse(
            {
                endpoint,
                input:
                    config.noSeed || media?.noSeed
                        ? input
                        : withSeed(input, params),
            },
            apiKey,
        );
        const providerBilling =
            unitCost === undefined
                ? undefined
                : { units: falBillableUnits(response), unitCost };
        const result = (await response.json()) as { video?: FalFile };
        if (params.model === "x-ai/grok-imagine-video:fal") {
            const seconds = result.video?.duration;
            if (
                typeof seconds !== "number" ||
                !Number.isFinite(seconds) ||
                seconds <= 0
            ) {
                throw UpstreamError.fromProvider(502, {
                    message:
                        "Fal Grok response is missing output video duration",
                });
            }
            // Weighted fal billing units are not video seconds.
            usage.completionVideoSeconds = seconds;
        }
        const { response: video, mimeType } = await downloadFile(
            result.video,
            params.model,
        );
        return {
            ...videoBody(video),
            mimeType: mimeType || "video/mp4",
            durationSeconds: usage.completionVideoSeconds,
            trackingData: {
                actualModel: params.model,
                usage,
                ...(providerBilling ? { providerBilling } : {}),
            },
        };
    } catch (error) {
        if (config.billsRejectedVideos && isRejectedAfterGeneration(error)) {
            throw UpstreamError.fromProvider(422, {
                message: `${error.message} The video was rejected after it was generated, so this request was charged.`,
                responseBody: error.responseBody,
                billedUsage: usage,
            });
        }
        throw toUpstreamError(error, params.model);
    }
}

// fal answers a video that xAI rejected after generating it with a
// content_policy_violation that echoes the whole request, duration included.
// A rejection before generation echoes only the checked prompt and images,
// and fal does not bill it.
function isRejectedAfterGeneration(error: unknown): error is FalError {
    if (!(error instanceof FalError) || error.status !== 422) return false;
    try {
        const detail = JSON.parse(error.responseBody ?? "").detail?.[0];
        return (
            detail?.type === "content_policy_violation" &&
            typeof detail.input?.duration === "number"
        );
    } catch {
        return false;
    }
}

const MIRELO_ENDPOINT = "mirelo-ai/sfx2.0/video-to-video";

/**
 * Mirelo SFX 2.0 adds sound effects to the one `reference_videos` source and
 * returns that video. fal bills the seconds it returns at its live price.
 */
export async function callMireloSfxAPI(
    prompt: string,
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    if (params.image.length > 0) {
        throw new UpstreamError(400, {
            message: `${params.model} does not accept image inputs; pass the video as reference_videos.`,
        });
    }
    const sources = params.reference_videos ?? [];
    if (sources.length !== 1) {
        throw new UpstreamError(400, {
            message: `${params.model} needs exactly one reference_videos URL: the video to add sound to.`,
        });
    }
    try {
        const apiKey = requireFalKey();
        const unitCost = await falUnitPrice(MIRELO_ENDPOINT, apiKey);
        const response = await runFalJobResponse(
            {
                endpoint: MIRELO_ENDPOINT,
                input: withSeed(
                    {
                        video_url: sources[0],
                        text_prompt: prompt,
                        // fal defaults to two versions, each billed.
                        num_samples: 1,
                        // fal defaults to the first 10 seconds.
                        duration:
                            params.duration ??
                            IMAGE_SERVICES["mirelo/sfx-2.0"].defaultDuration,
                    },
                    params,
                ),
            },
            apiKey,
        );
        const units = falBillableUnits(response);
        const result = (await response.json()) as { video?: FalFile[] };
        const { response: video } = await downloadFile(
            result.video?.[0],
            params.model,
        );
        return {
            ...videoBody(video),
            durationSeconds: units,
            trackingData: {
                actualModel: params.model,
                usage: { completionVideoSeconds: units },
                providerBilling: { units, unitCost },
            },
        };
    } catch (error) {
        throw toUpstreamError(error, params.model);
    }
}
