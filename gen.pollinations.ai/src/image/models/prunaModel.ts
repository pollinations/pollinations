import { UpstreamError } from "@shared/error.ts";
import type { PricingInput } from "@shared/registry/cost-variants.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { validateUserMediaUrl } from "@shared/user-media-url.ts";

import debug from "debug";
import { Input, MP4, QTFF, UrlSource, WEBM } from "mediabunny";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestByRatio, closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    base64ToBuffer,
    downloadImageAsBase64,
    toDataUri,
} from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";

import type {
    StreamedVideoGenerationResult,
    VideoGenerationResult,
} from "./veoVideoModel.ts";

const logOps = debug("pollinations:pruna:ops");
const logError = debug("pollinations:pruna:error");
const DEEPINFRA_INFERENCE_BASE = "https://api.deepinfra.com/v1/inference";
const DEEPINFRA_TIMEOUT_MS = 120_000;
const DEEPINFRA_IMAGE_SERVICES = {
    "prunaai/p-image": "PrunaAI/p-image",
    "prunaai/p-image-edit": "PrunaAI/p-image-Edit",
    "black-forest-labs/flux.1-schnell:deepinfra":
        "black-forest-labs/FLUX-1-schnell",
} as const;

// Supported dimensions for prunaai/p-image (custom aspect_ratio mode).
const SUPPORTED_DIMENSIONS = [
    [1024, 1024],
    [1184, 896],
    [896, 1184],
    [1376, 768],
    [768, 1376],
    [1248, 832],
    [832, 1248],
].map(([width, height]) => ({ width, height, ratio: width / height }));

// prunaai/p-video aspect_ratio enum (verified against the live Replicate schema).
const PVIDEO_ASPECT_RATIOS = [
    "16:9",
    "9:16",
    "4:3",
    "3:4",
    "3:2",
    "2:3",
    "1:1",
] as const;

interface PImageInput {
    prompt: string;
    aspect_ratio: "custom";
    width: number;
    height: number;
    seed?: number;
}

interface PImageEditInput {
    prompt: string;
    images: string[];
    seed?: number;
}

interface FluxSchnellInput {
    prompt: string;
    width: number;
    height: number;
    num_images: 1;
    num_inference_steps: 4;
    seed?: number;
}

interface PVideoInput {
    prompt: string;
    resolution: "720p" | "1080p";
    duration: number;
    image?: string;
    aspect_ratio?: string;
    fps?: 24 | 48;
    seed?: number;
}

interface DeepInfraInferenceStatus {
    cost?: number;
    runtime_ms?: number;
}

interface DeepInfraImageOutput {
    images?: string[];
    inference_status?: DeepInfraInferenceStatus;
}

async function generateDeepInfraImage(
    actualModel: keyof typeof DEEPINFRA_IMAGE_SERVICES,
    input: PImageInput | PImageEditInput | FluxSchnellInput,
    billReportedCost = false,
): Promise<ImageGenerationResult> {
    const displayName =
        actualModel === "black-forest-labs/flux.1-schnell:deepinfra"
            ? "FLUX.1 Schnell"
            : `Pruna ${actualModel}`;
    const apiKey = getImageEnv("DEEPINFRA_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "DEEPINFRA_API_KEY environment variable is required",
        });
    }

    const url = `${DEEPINFRA_INFERENCE_BASE}/${DEEPINFRA_IMAGE_SERVICES[actualModel]}`;
    const response = await fetchUpstream(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(DEEPINFRA_TIMEOUT_MS),
        errorLabel: `${displayName} generation failed`,
    });

    let result: DeepInfraImageOutput;
    try {
        result = (await response.json()) as DeepInfraImageOutput;
    } catch {
        throw UpstreamError.fromProvider(502, {
            message: `${displayName} returned invalid JSON`,
            requestUrl: new URL(url),
        });
    }
    const image = result.images?.[0];
    if (!image)
        throw UpstreamError.fromProvider(502, {
            message: `${displayName} returned no image`,
        });

    const buffer = base64ToBuffer(image);
    const providerCost = result.inference_status?.cost;
    logOps(`Generated ${actualModel}:`, {
        bytes: buffer.length,
        providerCost,
        runtimeMs: result.inference_status?.runtime_ms,
    });
    return {
        buffer,
        trackingData: {
            actualModel,
            usage: {
                completionImageTokens: 1,
                totalTokenCount: 1,
            },
            ...(billReportedCost &&
                typeof providerCost === "number" &&
                Number.isFinite(providerCost) &&
                providerCost >= 0 && {
                    providerBilling: { units: providerCost, unitCost: 1 },
                }),
        },
    };
}

// Same pixel budget as the self-hosted FLUX worker, so a size it serves also
// works when the request spills to DeepInfra (128-1920 px per side).
const FLUX_SCHNELL_MAX_PIXELS = 1024 * 1024;

function fluxSchnellDeepInfraSize(width: number, height: number) {
    const scale = Math.min(
        1,
        Math.sqrt(FLUX_SCHNELL_MAX_PIXELS / (width * height)),
    );
    const fit = (side: number) =>
        Math.min(1920, Math.max(128, Math.round(side * scale)));
    return { width: fit(width), height: fit(height) };
}

/** Exact FLUX.1 Schnell fallback served by DeepInfra. */
export async function callFluxSchnellDeepInfraAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const input: FluxSchnellInput = {
        prompt,
        ...fluxSchnellDeepInfraSize(safeParams.width, safeParams.height),
        num_images: 1,
        // Same as the self-hosted worker; DeepInfra defaults to 1 step.
        num_inference_steps: 4,
    };
    if (safeParams.seed !== undefined) input.seed = safeParams.seed;
    // DeepInfra prices by image area and steps; record its charge.
    return generateDeepInfraImage(
        "black-forest-labs/flux.1-schnell:deepinfra",
        input,
        true,
    );
}

/**
 * Run a Pruna video prediction on Replicate.
 * Replicate failures are remapped to UpstreamError so the
 * caller surfaces the right code (429/400/422/502) instead of a blanket 500.
 */
async function runPrunaPrediction<TInput>(
    model: string,
    input: TInput,
    displayName: string,
) {
    try {
        const result = await runReplicatePrediction<TInput, string>({
            model,
            input,
        });
        logOps(`${displayName} prediction succeeded:`, {
            predict_time: result.predictTimeSeconds,
        });
        if (typeof result.output !== "string" || result.output.length === 0) {
            throw UpstreamError.fromProvider(500, {
                message: `${displayName} returned no output`,
            });
        }
        return result;
    } catch (err) {
        logError(`${displayName} prediction failed`);
        throw toReplicateUpstreamError(err, `${displayName} generation failed`);
    }
}

/** Download a Replicate output URL to a Buffer. */
async function downloadOutput(
    url: string,
    displayName: string,
    signal?: AbortSignal,
): Promise<Buffer> {
    const response = await fetchUpstream(url, {
        errorLabel: `Failed to download ${displayName} output`,
        signal,
    });
    return Buffer.from(await response.arrayBuffer());
}

/**
 * Pruna's providers bill a prediction once it succeeds, so a later download
 * or output check that fails still charges the reported video seconds.
 */
async function chargedAfterGeneration<T>(
    seconds: number,
    step: () => Promise<T>,
    pricingInput?: PricingInput,
): Promise<T> {
    try {
        return await step();
    } catch (error) {
        throw UpstreamError.fromProvider(502, {
            message: `${(error as Error).message} The video was generated, so this request was charged.`,
            billedUsage: { completionVideoSeconds: seconds },
            billedPricingInput: pricingInput,
        });
    }
}

// =============================================================================
// p-image: Text-to-Image
// =============================================================================

/** p-image input shared by the DeepInfra primary and the Replicate fallback. */
export function buildPImageInput(
    prompt: string,
    safeParams: ImageParams,
): PImageInput {
    const dims = closestByRatio(
        safeParams.width || 1024,
        safeParams.height || 1024,
        SUPPORTED_DIMENSIONS,
    );

    const input: PImageInput = {
        prompt,
        aspect_ratio: "custom",
        width: dims.width,
        height: dims.height,
    };
    if (safeParams.seed !== undefined) input.seed = safeParams.seed;
    return input;
}

export async function callPrunaImageAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const input = buildPImageInput(prompt, safeParams);

    return generateDeepInfraImage("prunaai/p-image", input);
}

// =============================================================================
// p-image-edit: Image-to-Image Editing
// =============================================================================

export async function callPrunaImageEditAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    // p-image-edit is an image-to-image model: at least one input image is
    // required. Validate at the boundary so a missing image is a clean 400
    // instead of a wasted prediction the upstream rejects ("No images
    // provided") and we'd report as a 500.
    const images = safeParams.image ?? [];
    if (images.length === 0) {
        throw UpstreamError.fromProvider(400, {
            message:
                "p-image-edit requires at least one input image. Provide one via the image parameter.",
        });
    }

    const input: PImageEditInput = { prompt, images };
    if (safeParams.seed !== undefined) input.seed = safeParams.seed;

    return generateDeepInfraImage("prunaai/p-image-edit", input);
}

// =============================================================================
// p-video: Text/Image-to-Video
// =============================================================================

async function runDeepInfraVideo(input: PVideoInput) {
    const key = getImageEnv("DEEPINFRA_TEAM_API_KEY");
    if (!key)
        throw UpstreamError.fromProvider(502, {
            message: "P-Video team credential unavailable",
        });
    const response = await fetchUpstream(
        `${DEEPINFRA_INFERENCE_BASE}/PrunaAI/p-video`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(input),
            errorLabel: "DeepInfra P-Video generation failed",
        },
    );
    const result = (await response.json()) as {
        video_url?: string;
        inference_status?: { output_length?: number };
    };
    const seconds = result.inference_status?.output_length;
    if (
        !result.video_url ||
        typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "DeepInfra P-Video returned no video or billable duration",
        });
    }
    return { output: result.video_url, videoOutputDurationSeconds: seconds };
}

// prunaai/p-video is priced per second by resolution (720p $0.02/s, 1080p
// $0.04/s in standard mode). Resolution is explicit and never inferred from
// width/height, so provider routing and registry billing use the same fact.
async function generatePrunaVideo(
    resolution: "720p" | "1080p",
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> {
    const displayName = `Pruna p-video ${resolution}`;

    const duration = safeParams.duration ?? 5;

    const input: PVideoInput = { prompt, resolution, duration };

    const images = safeParams.image ?? [];
    if (images.length > 0) {
        // Image-to-video: the input image drives dimensions; aspect_ratio is
        // ignored by the upstream in this mode.
        input.image = await toDataUri(images[0]);
    } else {
        // Text-to-video: the requested aspect ratio as-is (Replicate rejects
        // unsupported ones), else the closest supported one to width/height.
        input.aspect_ratio =
            safeParams.aspectRatio ??
            closestRatioLogSpace(
                safeParams.width || 1024,
                safeParams.height || 1024,
                PVIDEO_ASPECT_RATIOS,
            );
    }

    if (safeParams.fps) input.fps = safeParams.fps >= 36 ? 48 : 24;
    if (safeParams.seed !== undefined) input.seed = safeParams.seed;

    const { output, videoOutputDurationSeconds } =
        safeParams.model === "prunaai/p-video:replicate"
            ? await runPrunaPrediction("prunaai/p-video", input, displayName)
            : await runDeepInfraVideo(input);

    // Replicate can omit the measured duration. DeepInfra always supplies it.
    const billedDuration = videoOutputDurationSeconds ?? duration;

    const buffer = await chargedAfterGeneration(billedDuration, () =>
        downloadOutput(output, displayName),
    );
    logOps(
        `Video downloaded, size: ${(buffer.length / 1024 / 1024).toFixed(2)} MB`,
    );

    return {
        buffer,
        mimeType: "video/mp4",
        durationSeconds: billedDuration,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                completionVideoSeconds: billedDuration,
            },
        },
    };
}

/** Pruna p-video; request resolution defaults to the 720p base tier. */
export const callPrunaVideoAPI = (
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> =>
    generatePrunaVideo(
        safeParams.resolution === "1080p" ? "1080p" : "720p",
        prompt,
        safeParams,
    );

/**
 * `wholeFile` also counts an audio track that outlasts the video, and starts
 * at the first timestamp, which is not 0 in every trimmed clip.
 */
export async function readSourceVideoDuration(
    url: string,
    wholeFile = false,
): Promise<number> {
    const source = validateUserMediaUrl(url);
    if (!source.ok) {
        throw new UpstreamError(400, {
            message: "Provide a publicly accessible source video URL.",
        });
    }

    const deadline = AbortSignal.timeout(8_000);
    const input = new Input({
        formats: [MP4, QTFF, WEBM],
        source: new UrlSource(source.url, {
            // Some hosts, such as Wikimedia, refuse requests without one.
            requestInit: {
                redirect: "manual",
                headers: { "User-Agent": "Pollinations/1.0" },
            },
            getRetryDelay: () => null,
            maxCacheSize: 1024 * 1024,
            fetchFn: (url, init) =>
                fetch(url, {
                    ...init,
                    signal: init?.signal
                        ? AbortSignal.any([deadline, init.signal])
                        : deadline,
                }),
        }),
    });
    try {
        const track = await input.getPrimaryVideoTrack();
        const options = { skipLiveWait: true };
        const duration =
            track && wholeFile
                ? (await input.computeDuration(undefined, options)) -
                  Math.max(0, await input.getFirstTimestamp())
                : await track?.computeDuration(options);
        if (duration && Number.isFinite(duration) && duration > 0) {
            return duration;
        }
    } catch {
        logOps("Could not read the source video duration");
    } finally {
        input.dispose();
    }
    throw new UpstreamError(400, {
        message:
            "Could not read the source video duration. Use a public MP4, MOV, or WebM URL.",
    });
}

export async function callPrunaReplaceAPI(
    prompt: string,
    params: ImageParams,
): Promise<VideoGenerationResult> {
    const model = "prunaai/p-video-2-pro-replace";
    const [video, ...extraVideos] = params.reference_videos ?? [];
    const images = [...(params.reference_images ?? []), ...params.image];

    if (!video || extraVideos.length || !images.length || images.length > 2) {
        throw new UpstreamError(400, {
            message:
                "Provide exactly one source video and one or two replacement photos.",
        });
    }
    if (
        params.duration !== undefined ||
        params.aspectRatio ||
        (params.fps !== undefined && params.fps !== 24)
    ) {
        throw new UpstreamError(400, {
            message:
                "The source video sets duration and aspect ratio. Output is 24 fps.",
        });
    }

    const maxDuration = IMAGE_SERVICES[model].maxDuration;
    const sourceDuration = await readSourceVideoDuration(video);
    // Allow sub-millisecond container timestamp rounding at the boundary.
    if (sourceDuration > maxDuration + 0.001) {
        throw new UpstreamError(400, {
            message: `Source video must be ${maxDuration} seconds or shorter.`,
        });
    }
    const imageDeadline = AbortSignal.timeout(8_000);
    const photos = await Promise.all(
        images.map(async (url) => {
            const { base64, mimeType } = await downloadImageAsBase64(
                url,
                imageDeadline,
            );
            return `data:${mimeType};base64,${base64}`;
        }),
    );
    return generatePrunaVideoFromMedia(
        model,
        {
            video,
            images: photos,
            instruction_prompt: prompt,
            resolution: params.resolution ?? "768p",
            save_audio: params.audio ?? true,
            enable_safety_filter: true,
            seed: params.seed,
        },
        "Pruna person replacement",
    );
}

/** Edits the source clip in draft mode unless the caller asks for high quality. */
export async function callPrunaEditAPI(
    prompt: string,
    params: ImageParams,
): Promise<VideoGenerationResult> {
    const model = "prunaai/p-video-edit";
    const [video, ...extraVideos] = params.reference_videos ?? [];
    const images = [...(params.reference_images ?? []), ...params.image];
    if (!video || extraVideos.length || images.length > 4) {
        throw new UpstreamError(400, {
            message:
                "Provide exactly one source video and at most four reference photos.",
        });
    }
    if (
        params.duration !== undefined ||
        params.aspectRatio ||
        params.fps !== undefined
    ) {
        throw new UpstreamError(400, {
            message:
                "The source video sets the duration, aspect ratio and frame rate.",
        });
    }

    const maxDuration = IMAGE_SERVICES[model].maxDuration;
    const sourceDuration = await readSourceVideoDuration(video);
    // Allow sub-millisecond container timestamp rounding at the boundary.
    if (sourceDuration > maxDuration + 0.001) {
        throw new UpstreamError(400, {
            message: `Source video must be ${maxDuration} seconds or shorter.`,
        });
    }

    const { output, videoBilling } = await runPrunaPrediction(
        model,
        {
            video,
            prompt,
            images,
            draft: params.quality !== "high" && params.quality !== "hd",
            save_audio: params.audio ?? true,
            enable_safety_filter: true,
            seed: params.seed,
        },
        "Pruna video edit",
    );
    // Replicate's receipt states the billed seconds and whether it rendered
    // the cheaper draft.
    const seconds = videoBilling?.video_output_duration_seconds;
    const draft = videoBilling?.draft;
    if (
        typeof draft !== "boolean" ||
        !seconds ||
        !Number.isFinite(seconds) ||
        seconds < 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Replicate returned no valid billable video duration or quality.",
        });
    }
    const pricingInput = { quality: draft ? "low" : "high" };
    return {
        buffer: await chargedAfterGeneration(
            seconds,
            () =>
                downloadOutput(
                    output,
                    "Pruna video edit",
                    AbortSignal.timeout(300_000),
                ),
            pricingInput,
        ),
        mimeType: "video/mp4",
        durationSeconds: seconds,
        trackingData: {
            actualModel: model,
            usage: { completionVideoSeconds: seconds },
            pricingInput,
        },
    };
}

export async function callPrunaLipsyncAPI(
    params: ImageParams,
): Promise<VideoGenerationResult> {
    const [video, ...otherVideos] = params.reference_videos ?? [];
    const [audio, ...otherAudios] = params.reference_audios ?? [];
    if (!video || !audio || otherVideos.length || otherAudios.length) {
        throw new UpstreamError(400, {
            message:
                "Provide exactly one source video and one replacement audio track.",
        });
    }
    if (
        params.duration !== undefined ||
        params.aspectRatio ||
        params.audio === false ||
        (params.fps !== undefined && params.fps !== 24)
    ) {
        throw new UpstreamError(400, {
            message:
                "The inputs set the duration, aspect ratio, and soundtrack. Output is 24 fps.",
        });
    }
    return generatePrunaVideoFromMedia(
        "prunaai/p-video-2-pro-lipsync",
        { video, audio, enable_safety_filter: true, seed: params.seed },
        "Pruna lip sync",
    );
}

export async function callPrunaUpscaleTurboAPI(
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const model = "prunaai/p-video-upscale";
    const [video, ...otherVideos] = params.reference_videos ?? [];
    if (!video || otherVideos.length) {
        throw new UpstreamError(400, {
            message: "Provide exactly one source video.",
        });
    }
    const { fps } = params;
    if (fps !== undefined && (!Number.isInteger(fps) || fps < 16 || fps > 60)) {
        throw new UpstreamError(400, {
            message: "Select a whole frame rate from 16 to 60 fps.",
        });
    }
    if (
        params.duration !== undefined ||
        params.aspectRatio ||
        params.audio === false
    ) {
        throw new UpstreamError(400, {
            message:
                "The source sets the duration, aspect ratio, and soundtrack.",
        });
    }

    const { output, videoBilling } = await runPrunaPrediction(
        model,
        {
            video,
            target: params.resolution ?? "1080p",
            fps,
            turbo: true,
            enable_safety_filter: true,
        },
        "Pruna video upscale",
    );
    const resolution = videoBilling?.resolution_target;
    const seconds = videoBilling?.video_output_duration_seconds;
    if (
        !resolution ||
        !(IMAGE_SERVICES[model].resolutions as readonly string[]).includes(
            resolution,
        ) ||
        !seconds ||
        !Number.isFinite(seconds) ||
        seconds < 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Replicate returned no valid billable video resolution or duration.",
        });
    }
    const { stream, length } = await chargedAfterGeneration(
        seconds,
        async () => {
            const response = await fetchUpstream(output, {
                errorLabel: "Failed to download Pruna video upscale output",
                signal: AbortSignal.timeout(300_000),
            });
            const length = Number(response.headers.get("content-length"));
            if (
                !response.body ||
                !Number.isSafeInteger(length) ||
                length <= 0
            ) {
                await response.body?.cancel();
                throw new Error(
                    "Replicate returned a video without a valid content length.",
                );
            }
            return { stream: response.body, length };
        },
        { resolution },
    );
    return {
        stream,
        length,
        mimeType: "video/mp4",
        durationSeconds: seconds,
        trackingData: {
            actualModel: model,
            usage: { completionVideoSeconds: seconds },
            pricingInput: { resolution },
        },
    };
}

async function generatePrunaVideoFromMedia<TInput>(
    model: string,
    input: TInput,
    displayName: string,
): Promise<VideoGenerationResult> {
    const { output, videoOutputDurationSeconds: seconds } =
        await runPrunaPrediction(model, input, displayName);

    if (!seconds || !Number.isFinite(seconds) || seconds < 0) {
        throw UpstreamError.fromProvider(502, {
            message: "Replicate returned no valid billable video duration.",
        });
    }
    return {
        buffer: await chargedAfterGeneration(seconds, () =>
            downloadOutput(output, displayName, AbortSignal.timeout(300_000)),
        ),
        mimeType: "video/mp4",
        durationSeconds: seconds,
        trackingData: {
            actualModel: model,
            usage: { completionVideoSeconds: seconds },
        },
    };
}
