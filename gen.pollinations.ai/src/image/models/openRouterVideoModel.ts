import { UpstreamError } from "@shared/error.ts";
import {
    FLUX31_VIDEO_ASPECT_RATIOS,
    IMAGE_SERVICES,
} from "@shared/registry/image.ts";
import debug from "debug";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import {
    ASPECT_RATIOS,
    closestAspectRatio,
    closestRatioLogSpace,
} from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { rejectVideoDownload, videoBody } from "../utils/videoBody.ts";
import { fluxVideoAspectRatio } from "./fluxMaxVideoModel.ts";
import { geminiOmniShape } from "./geminiOmniVideoModel.ts";

const logOps = debug("pollinations:openrouter-video:ops");
const logError = debug("pollinations:openrouter-video:error");

const OPENROUTER_VIDEO_URL = "https://openrouter.ai/api/v1/videos";
const HAPPYHORSE_MODEL = "alibaba/happyhorse-1.1";
const HEYGEN_VIDEO_MODEL = "heygen/heygen-video-1";
const SEEDANCE25_FLASH_MODEL = "bytedance/seedance-2.5-flash";
const SEEDANCE25_FLASH_POLL_TIMEOUT_MS = 14 * 60 * 1000;
const SEEDANCE25_FLASH_ASPECT_RATIOS = [
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
    "21:9",
] as const;
const FLUX31_OPENROUTER_MODEL = "black-forest-labs/flux-3-1-video";
const FLUX31_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const GEMINI_OMNI_MODEL = "google/gemini-omni-1.2-flash";
const GEMINI_OMNI_POLL_TIMEOUT_MS = 10 * 60 * 1000;
// Google's video tokens per output second (with audio). OpenRouter reports
// only the charge, which equals these tokens at $12/M (verified 2026-12-18).
const GEMINI_OMNI_VIDEO_TOKENS_PER_SECOND = {
    "360p": 1931,
    "720p": 5792,
    "1080p": 8688,
    "4k": 17376,
} as const;
const GROK_VIDEO_15_LITE_MODEL = "x-ai/grok-imagine-video-1.5-lite";
const POLL_INTERVAL_MS = 3000;
const MAX_POLL_DELAY_MS = 30000;
const HAPPYHORSE_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const HEYGEN_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const GROK_15_POLL_TIMEOUT_MS = 3 * 60 * 1000;
const HAPPYHORSE_ASPECT_RATIOS = [
    "16:9",
    "9:16",
    "1:1",
    "4:3",
    "3:4",
    "21:9",
    "9:21",
] as const;

const HEYGEN_ASPECT_RATIOS = [
    "21:9",
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
] as const;

interface OpenRouterVideoResponse {
    id: string;
    polling_url: string;
    status:
        | "pending"
        | "in_progress"
        | "completed"
        | "failed"
        | "cancelled"
        | "expired";
    error?: string;
    unsigned_urls?: string[];
    usage?: { cost?: number | null; completion_tokens?: number };
}

function resolveDuration(duration?: number): number {
    const resolved = duration ?? 5;
    if (!Number.isInteger(resolved) || resolved < 3 || resolved > 15) {
        throw UpstreamError.fromProvider(400, {
            message:
                "HappyHorse duration must be an integer from 3 to 15 seconds",
        });
    }
    return resolved;
}

function resolveAspectRatio(
    safeParams: ImageParams,
    ratios: readonly string[] = HAPPYHORSE_ASPECT_RATIOS,
): string {
    if (safeParams.aspectRatio && ratios.includes(safeParams.aspectRatio)) {
        return safeParams.aspectRatio;
    }
    return closestRatioLogSpace(safeParams.width, safeParams.height, ratios);
}

export async function callHappyHorseAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = resolveDuration(safeParams.duration);
    const requestBody: Record<string, unknown> = {
        model: HAPPYHORSE_MODEL,
        prompt,
        resolution: "720p",
        aspect_ratio: resolveAspectRatio(safeParams),
        duration,
        seed: safeParams.seed,
    };

    if (safeParams.image?.[0]) {
        requestBody.frame_images = [
            {
                type: "image_url",
                image_url: { url: safeParams.image[0] },
                frame_type: "first_frame",
            },
        ];
    }

    const { response, providerCost } = await generateOpenRouterVideo(
        requestBody,
        HAPPYHORSE_POLL_TIMEOUT_MS,
    );
    if (
        providerCost != null &&
        (!Number.isFinite(providerCost) || providerCost < 0)
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            "OpenRouter returned invalid HappyHorse billing cost",
        );
    }

    logOps("HappyHorse generation complete", {
        duration,
        providerCost,
    });

    return {
        ...videoBody(response),
        durationSeconds: duration,
        trackingData: {
            actualModel: "alibaba/happyhorse-1.1",
            // Without OpenRouter's cost, bill its per-clip minimum.
            usage: {
                completionVideoSeconds:
                    providerCost != null
                        ? duration
                        : Math.max(
                              duration,
                              IMAGE_SERVICES["alibaba/happyhorse-1.1"]
                                  .minBilledSeconds ?? 0,
                          ),
            },
            ...(providerCost != null && {
                providerBilling: { units: providerCost, unitCost: 1.055 },
            }),
        },
    };
}

export async function callHeyGenVideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const requestBody: Record<string, unknown> = {
        model: HEYGEN_VIDEO_MODEL,
        prompt,
        resolution: safeParams.resolution ?? "480p",
        aspect_ratio: resolveAspectRatio(safeParams, HEYGEN_ASPECT_RATIOS),
        duration,
        seed: safeParams.seed,
    };

    if (safeParams.image?.[0]) {
        requestBody.frame_images = [
            {
                type: "image_url",
                image_url: { url: safeParams.image[0] },
                frame_type: "first_frame",
            },
        ];
    }

    const { response, providerCost } = await generateOpenRouterVideo(
        requestBody,
        HEYGEN_POLL_TIMEOUT_MS,
    );
    if (
        providerCost != null &&
        (!Number.isFinite(providerCost) || providerCost < 0)
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            "OpenRouter returned invalid HeyGen billing cost",
        );
    }

    logOps("HeyGen Video 1 generation complete", {
        duration,
        providerCost,
    });

    return {
        ...videoBody(response),
        durationSeconds: duration,
        trackingData: {
            actualModel: "heygen/heygen-video-1:openrouter",
            usage: { completionVideoSeconds: duration },
            ...(providerCost != null && {
                providerBilling: { units: providerCost, unitCost: 1.055 },
            }),
        },
    };
}

/**
 * Seedance 2.5 Flash output shape. ByteDance edits keep the source video's
 * ratio and length (adaptive, -1) and extensions keep its ratio. A reference
 * video without a caller ratio or duration lets the model choose, as on
 * Replicate's Seedance 2.5. No aspectRatio means ByteDance's default, adaptive.
 */
export function seedanceFlashShape(params: ImageParams) {
    const task = params.task_type;
    const callerShape =
        (params.aspectRatio ?? "adaptive") !== "adaptive" ||
        params.dimensionsExplicit ||
        params.duration !== undefined;
    if (task === "edit") return { duration: -1 };
    if (
        task === "extend" ||
        (params.reference_videos?.length && !callerShape)
    ) {
        return { duration: params.duration ?? -1 };
    }
    return {
        aspectRatio:
            params.aspectRatio ??
            (params.dimensionsExplicit
                ? closestRatioLogSpace(
                      params.width,
                      params.height,
                      SEEDANCE25_FLASH_ASPECT_RATIOS,
                  )
                : "16:9"),
        duration: params.duration ?? 5,
    };
}

/** Seedance 2.5 Flash, 2.6 and 2.6 Flash through OpenRouter's ByteDance endpoint. */
export async function callOpenRouterSeedanceAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const model = safeParams.model.replace(/:openrouter$/, "");
    const task = safeParams.task_type;
    const explicitTask = task && task !== "auto" ? task : undefined;
    if (
        explicitTask &&
        (!model.startsWith("bytedance/seedance-2.6") ||
            explicitTask === "reference")
    ) {
        throw UpstreamError.fromProvider(400, {
            message: `${model} on OpenRouter cannot select task_type=${explicitTask}.`,
        });
    }
    const { aspectRatio, duration } = seedanceFlashShape(safeParams);
    const requestBody: Record<string, unknown> = {
        model,
        prompt,
        resolution:
            safeParams.resolution ??
            (model === SEEDANCE25_FLASH_MODEL ? "480p" : "720p"),
        duration,
        generate_audio: safeParams.audio ?? true,
        provider: {
            only: ["seed"],
            allow_fallbacks: false,
            ...(explicitTask && {
                options: {
                    seed: {
                        parameters: { omni_reference_task_type: explicitTask },
                    },
                },
            }),
        },
    };
    if (safeParams.seed !== undefined && safeParams.seed !== -1) {
        requestBody.seed = safeParams.seed;
    }
    if (aspectRatio) requestBody.aspect_ratio = aspectRatio;
    if (safeParams.image.length > 0) {
        requestBody.frame_images = safeParams.image.map((url, index) => ({
            type: "image_url",
            image_url: { url },
            frame_type: index === 0 ? "first_frame" : "last_frame",
        }));
    }
    const references = openRouterInputReferences(safeParams);
    if (references.length > 0) {
        requestBody.input_references = references;
    }

    const { response, providerCost, completionTokens } =
        await generateOpenRouterVideo(
            requestBody,
            SEEDANCE25_FLASH_POLL_TIMEOUT_MS,
        );
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            `OpenRouter ${model} returned invalid billing cost`,
        );
    }
    // With -1 the model picks the length, and OpenRouter does not report it.
    const seconds = Math.max(duration, 0);
    return {
        ...videoBody(response),
        durationSeconds: seconds,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                ...(seconds && { completionVideoSeconds: seconds }),
                ...(typeof completionTokens === "number" &&
                    completionTokens >= 0 &&
                    Number.isSafeInteger(completionTokens) && {
                        completionVideoTokens: completionTokens,
                    }),
            },
            providerBilling: { units: providerCost, unitCost: 1.055 },
        },
    };
}

function openRouterInputReferences(safeParams: ImageParams) {
    return [
        ...(safeParams.reference_images ?? []).map((url) => ({
            type: "image_url",
            image_url: { url },
        })),
        ...(safeParams.reference_videos ?? []).map((url) => ({
            type: "video_url",
            video_url: { url },
        })),
        ...(safeParams.reference_audios ?? []).map((url) => ({
            type: "audio_url",
            audio_url: { url },
        })),
    ];
}

/** FLUX 3.1 Video through OpenRouter's Black Forest Labs endpoint. */
export async function callOpenRouterFlux31VideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const startImage = safeParams.image?.[0];
    const references = openRouterInputReferences(safeParams);
    const aspectRatio = fluxVideoAspectRatio(
        safeParams,
        Boolean(startImage) || references.length > 0,
        FLUX31_VIDEO_ASPECT_RATIOS,
        "FLUX 3.1 Video",
    );
    const requestBody: Record<string, unknown> = {
        model: FLUX31_OPENROUTER_MODEL,
        prompt,
        resolution: safeParams.resolution ?? "720p",
        // fal serves the high tier; keep the fallback on the same output.
        quality: "high",
        duration,
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
        provider: { only: ["black-forest-labs"], allow_fallbacks: false },
    };
    if (startImage) {
        requestBody.frame_images = [
            {
                type: "image_url",
                image_url: { url: startImage },
                frame_type: "first_frame",
            },
        ];
    }
    if (references.length > 0) requestBody.input_references = references;

    const { response, providerCost } = await generateOpenRouterVideo(
        requestBody,
        FLUX31_POLL_TIMEOUT_MS,
    );
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            "OpenRouter FLUX 3.1 Video returned invalid billing cost",
        );
    }
    return {
        ...videoBody(response),
        durationSeconds: duration,
        trackingData: {
            actualModel: safeParams.model,
            usage: { completionVideoSeconds: duration },
            providerBilling: { units: providerCost, unitCost: 1.055 },
        },
    };
}

/** Gemini Omni through OpenRouter's Google AI Studio endpoint. */
export async function callOpenRouterGeminiOmniAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    // AI Studio refuses uploaded video from OpenRouter's region (2026-12-18).
    const task = safeParams.task_type;
    if (
        safeParams.reference_videos?.length ||
        task === "edit" ||
        task === "extend"
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "The Gemini Omni backup route cannot take uploaded video.",
        });
    }
    const { duration, resolution, aspectRatio } = geminiOmniShape(safeParams);
    const requestBody: Record<string, unknown> = {
        model: GEMINI_OMNI_MODEL,
        prompt,
        resolution: resolution === "4k" ? "4K" : resolution,
        aspect_ratio: aspectRatio,
        duration,
        seed: safeParams.seed,
        provider: { only: ["google-ai-studio"], allow_fallbacks: false },
    };
    if (safeParams.image.length > 0) {
        requestBody.frame_images = safeParams.image.map((url, index) => ({
            type: "image_url",
            image_url: { url },
            frame_type: index === 0 ? "first_frame" : "last_frame",
        }));
    }
    const references = openRouterInputReferences(safeParams);
    if (references.length > 0) requestBody.input_references = references;

    const { response, providerCost } = await generateOpenRouterVideo(
        requestBody,
        GEMINI_OMNI_POLL_TIMEOUT_MS,
    );
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            "OpenRouter Gemini Omni returned invalid billing cost",
        );
    }
    return {
        ...videoBody(response),
        durationSeconds: duration,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                completionVideoTokens:
                    duration * GEMINI_OMNI_VIDEO_TOKENS_PER_SECOND[resolution],
            },
            providerBilling: { units: providerCost, unitCost: 1.055 },
        },
    };
}

export function resolveGrokAspectRatio(
    safeParams: ImageParams,
): string | undefined {
    if (
        !safeParams.dimensionsExplicit &&
        safeParams.aspectRatio &&
        ASPECT_RATIOS.some(({ label }) => label === safeParams.aspectRatio)
    ) {
        return safeParams.aspectRatio;
    }
    return closestAspectRatio(safeParams.width, safeParams.height);
}

export async function callOpenRouterGrokVideoAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;
    const resolution = safeParams.resolution ?? "720p";
    const requestBody: Record<string, unknown> = {
        model: GROK_VIDEO_15_LITE_MODEL,
        prompt,
        resolution,
        duration,
    };

    const aspectRatio = resolveGrokAspectRatio(safeParams);
    if (aspectRatio) requestBody.aspect_ratio = aspectRatio;

    if (safeParams.image?.[0]) {
        requestBody.frame_images = [
            {
                type: "image_url",
                image_url: { url: safeParams.image[0] },
                frame_type: "first_frame",
            },
        ];
    }

    const { response, providerCost } = await generateOpenRouterVideo(
        requestBody,
        GROK_15_POLL_TIMEOUT_MS,
    );
    if (
        providerCost != null &&
        (!Number.isFinite(providerCost) || providerCost < 0)
    ) {
        // Streaming opened the download before this check.
        rejectVideoDownload(
            response,
            "OpenRouter returned invalid Grok Video billing cost",
        );
    }

    logOps("Grok Video Pro generation complete", {
        duration,
        providerCost,
    });

    return {
        ...videoBody(response),
        durationSeconds: duration,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                ...(safeParams.image?.[0] ? { promptImageTokens: 1 } : {}),
                completionVideoSeconds: duration,
            },
            // OpenRouter bills by its own receipt (5-second minimum per
            // clip, 1080p returned for a requested 720p), so settlement
            // must follow usage.cost - not the requested duration re-priced
            // through the registry sheet. Mirrors the HappyHorse/HeyGen
            // handlers, including the 5.5% credit-purchase fee.
            ...(providerCost != null && {
                providerBilling: { units: providerCost, unitCost: 1.055 },
            }),
        },
    };
}

export async function generateOpenRouterVideo(
    requestBody: Record<string, unknown>,
    pollTimeoutMs: number,
): Promise<{
    response: Response;
    providerCost?: number | null;
    completionTokens?: number;
}> {
    const apiKey = getImageEnv("OPENROUTER_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "OPENROUTER_API_KEY environment variable is required",
        });
    }

    const submitResponse = await fetchUpstream(OPENROUTER_VIDEO_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        errorLabel: "OpenRouter video generation request failed",
    });
    const submitted = (await submitResponse.json()) as OpenRouterVideoResponse;
    if (!submitted.id || !submitted.polling_url) {
        throw UpstreamError.fromProvider(502, {
            message: "OpenRouter video API did not return a polling URL",
            responseBody: JSON.stringify(submitted),
            requestUrl: new URL(OPENROUTER_VIDEO_URL),
        });
    }

    const completed = await pollVideo(
        submitted.polling_url,
        apiKey,
        pollTimeoutMs,
    );
    const videoUrl = completed.unsigned_urls?.[0];
    if (!videoUrl) {
        throw UpstreamError.fromProvider(502, {
            message: "OpenRouter video completed without a download URL",
            responseBody: JSON.stringify(completed),
            requestUrl: new URL(OPENROUTER_VIDEO_URL),
        });
    }

    const downloadHeaders =
        new URL(videoUrl).origin === new URL(OPENROUTER_VIDEO_URL).origin
            ? { Authorization: `Bearer ${apiKey}` }
            : undefined;
    const downloadResponse = await fetchUpstream(videoUrl, {
        headers: downloadHeaders,
        errorLabel: "Failed to download OpenRouter video",
    });

    return {
        response: downloadResponse,
        providerCost: completed.usage?.cost,
        completionTokens: completed.usage?.completion_tokens,
    };
}

async function pollVideo(
    pollingUrl: string,
    apiKey: string,
    timeoutMs: number,
): Promise<OpenRouterVideoResponse> {
    const url = new URL(pollingUrl, OPENROUTER_VIDEO_URL).toString();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const response = await fetch(url, {
            headers: { Authorization: `Bearer ${apiKey}` },
        });
        let delay = POLL_INTERVAL_MS;

        if (!response.ok) {
            const body = await response.text();
            logError("OpenRouter video poll failed", response.status);
            if (
                response.status !== 429 &&
                response.status >= 400 &&
                response.status < 500
            ) {
                throw UpstreamError.fromProvider(response.status, {
                    message: `OpenRouter video poll failed: ${body}`,
                    responseBody: body,
                    requestUrl: new URL(url),
                });
            }
            delay = getPollRetryDelay(response);
        } else {
            const result = (await response.json()) as OpenRouterVideoResponse;
            if (result.status === "completed") return result;
            if (["failed", "cancelled", "expired"].includes(result.status)) {
                throw UpstreamError.fromProvider(502, {
                    message: `OpenRouter video generation ${result.status}: ${result.error ?? "unknown error"}`,
                    responseBody: JSON.stringify(result),
                    requestUrl: new URL(url),
                });
            }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(delay, remaining));
    }

    throw UpstreamError.fromProvider(504, {
        message: "OpenRouter video generation timed out",
        requestUrl: new URL(url),
    });
}

function getPollRetryDelay(response: Response): number {
    if (response.status !== 429) return POLL_INTERVAL_MS;

    const retryAfter = response.headers.get("Retry-After");
    if (!retryAfter) return POLL_INTERVAL_MS;

    if (/^\d+$/.test(retryAfter)) {
        const delay = Number(retryAfter) * 1000;
        return Number.isFinite(delay)
            ? Math.min(delay, MAX_POLL_DELAY_MS)
            : POLL_INTERVAL_MS;
    }

    const delay = Date.parse(retryAfter) - Date.now();
    return Number.isFinite(delay) && delay > 0
        ? Math.min(delay, MAX_POLL_DELAY_MS)
        : POLL_INTERVAL_MS;
}
