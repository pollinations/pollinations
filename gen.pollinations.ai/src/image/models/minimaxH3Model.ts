import { UpstreamError } from "@shared/error.ts";
import { MINIMAX_H3_MAX_ASPECT_RATIOS } from "@shared/registry/image.ts";
import { runFalJobResponse } from "../../model3d/models/falClient.ts";
import { toUpstreamError } from "../../model3d/modelUtils.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { videoBody } from "../utils/videoBody.ts";

const H3_ENDPOINT = "minimax/h3/text-to-video";
const H3_MAX_MODEL = "minimax/minimax-h3-max";
const H3_MAX_TURBO_MODEL = "minimax/minimax-h3-max-turbo";
const H3_TIMEOUT_MS = 10 * 60 * 1_000;
const H3_DURATION_SECONDS = 5;
const H3_RESOLUTIONS = {
    "480p": "480P",
    "768p": "768P",
    "2k": "2K",
} as const;
const H3_MAX_RESOLUTIONS = {
    "480p": "480P",
    "768p": "768P",
    "1080p": "1080P",
} as const;

interface H3Result {
    video?: {
        url?: string;
        content_type?: string;
    };
}

async function readJson<T>(response: Response, message: string): Promise<T> {
    try {
        return (await response.json()) as T;
    } catch {
        throw UpstreamError.fromProvider(502, { message });
    }
}

function remainingTime(deadline: number, title: string): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        throw UpstreamError.fromProvider(504, {
            message: `${title} generation timed out`,
        });
    }
    return remaining;
}

export type MaxPrice = { endpoint: string; unitCost: number };
type MaxParams = Pick<
    ImageParams,
    | "task_type"
    | "image"
    | "reference_images"
    | "reference_videos"
    | "reference_audios"
>;

function maxEndpoint(model: string, params: MaxParams) {
    const base =
        model === H3_MAX_TURBO_MODEL
            ? "minimax/h3-max-turbo"
            : "minimax/h3-max";
    if (params.task_type === "extend") return `${base}/extend-video`;
    if (
        params.reference_images?.length ||
        params.reference_videos?.length ||
        params.reference_audios?.length
    )
        return `${base}/reference-to-video`;
    return base + (params.image?.length ? "/image-to-video" : "/text-to-video");
}

export async function minimaxHoldPrice(
    model: string,
    params: MaxParams,
    apiKey?: string,
) {
    if (!apiKey || (model !== H3_MAX_MODEL && model !== H3_MAX_TURBO_MODEL))
        return;
    const endpoint = maxEndpoint(model, params);
    const unitCost = await lookupPrice(
        endpoint,
        model,
        apiKey,
        Date.now() + 8000,
    );
    return { endpoint, unitCost };
}

async function lookupPrice(
    endpoint: string,
    title: string,
    apiKey: string,
    deadline: number,
) {
    const authorization = { Authorization: `Key ${apiKey}` };
    const pricingResponse = await fetchUpstream(
        `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`,
        {
            headers: authorization,
            signal: AbortSignal.timeout(remainingTime(deadline, title)),
            errorLabel: `${title} pricing lookup failed`,
        },
    );
    const pricing = await readJson<{
        prices?: {
            endpoint_id: string;
            unit_price: number;
            currency: string;
            unit: string;
        }[];
    }>(pricingResponse, `${title} returned invalid pricing`);
    const price = pricing.prices?.find(
        (price) => price.endpoint_id === endpoint,
    );
    if (
        price?.currency !== "USD" ||
        price.unit !== "seconds" ||
        !Number.isFinite(price.unit_price) ||
        price.unit_price <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: `${title} returned invalid pricing`,
        });
    }
    return price.unit_price;
}

async function callFalH3API(
    title: string,
    endpoint: string,
    body: Record<string, unknown>,
    durationSeconds: number,
    actualModel: string,
    providerUnitCost?: number | "lookup",
): Promise<StreamedVideoGenerationResult> {
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey)
        throw UpstreamError.fromProvider(500, {
            message: `${title} is not configured`,
        });

    const deadline = Date.now() + H3_TIMEOUT_MS;
    const unitCost =
        providerUnitCost === "lookup"
            ? await lookupPrice(endpoint, title, apiKey, deadline)
            : providerUnitCost;
    const resultResponse = await runFalJobResponse(
        {
            endpoint,
            input: body,
            timeoutMs: remainingTime(deadline, title),
        },
        apiKey,
    ).catch((error) => {
        throw toUpstreamError(error, `${title} generation failed`);
    });
    const billableUnits = Number(
        resultResponse.headers.get("x-fal-billable-units"),
    );
    if (
        unitCost !== undefined &&
        (!Number.isFinite(billableUnits) || billableUnits <= 0)
    ) {
        throw UpstreamError.fromProvider(502, {
            message: `${title} returned invalid billing units`,
        });
    }
    const result = await readJson<H3Result>(
        resultResponse,
        `${title} returned an invalid result`,
    );
    if (!result.video?.url) {
        throw UpstreamError.fromProvider(502, {
            message: `${title} returned no video`,
        });
    }

    const videoResponse = await fetchUpstream(result.video.url, {
        signal: AbortSignal.timeout(remainingTime(deadline, title)),
        errorLabel: `Failed to download ${title} output`,
    });
    return {
        ...videoBody(videoResponse),
        mimeType:
            result.video.content_type ||
            videoResponse.headers.get("content-type") ||
            "video/mp4",
        durationSeconds,
        trackingData: {
            actualModel,
            ...(unitCost !== undefined
                ? { providerBilling: { units: billableUnits, unitCost } }
                : {}),
            usage: { completionVideoSeconds: durationSeconds },
        },
    };
}

export async function callMinimaxH3API(
    prompt: string,
    safeParams: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const resolution = safeParams.resolution ?? "480p";
    const upstreamResolution =
        H3_RESOLUTIONS[resolution as keyof typeof H3_RESOLUTIONS];
    if (!upstreamResolution) {
        throw UpstreamError.fromProvider(400, {
            message: `MiniMax H3 does not support ${resolution}`,
        });
    }

    return callFalH3API(
        "MiniMax H3",
        H3_ENDPOINT,
        {
            prompt,
            duration: H3_DURATION_SECONDS,
            resolution: upstreamResolution,
            aspect_ratio: "16:9",
            seed: safeParams.seed,
        },
        H3_DURATION_SECONDS,
        "minimax/minimax-h3",
    );
}

/**
 * Extends the first reference video by `duration` seconds and returns the
 * source with the new footage appended. Audio references guide the new part.
 */
function extendBody(
    title: string,
    prompt: string,
    safeParams: ImageParams,
    duration: number,
    resolution: string,
) {
    const [source, ...otherVideos] = safeParams.reference_videos ?? [];
    if (otherVideos.length || safeParams.reference_images?.length) {
        throw UpstreamError.fromProvider(400, {
            message: `${title} extends one source video and accepts only reference_audios besides it.`,
        });
    }
    return {
        prompt,
        video_url: source,
        duration,
        resolution,
        seed: safeParams.seed,
        enable_safety_checker: true,
        ...(safeParams.aspectRatio
            ? { aspect_ratio: safeParams.aspectRatio }
            : {}),
        ...(safeParams.reference_audios?.length
            ? { reference_audio_urls: safeParams.reference_audios }
            : {}),
    };
}

async function callFalMinimaxMaxVariant(
    title: string,
    modelId: string,
    prompt: string,
    safeParams: ImageParams,
    price?: MaxPrice,
): Promise<StreamedVideoGenerationResult> {
    const duration = safeParams.duration ?? 5;

    const resolution = safeParams.resolution ?? "480p";
    const upstreamResolution =
        H3_MAX_RESOLUTIONS[resolution as keyof typeof H3_MAX_RESOLUTIONS];
    if (!upstreamResolution) {
        throw UpstreamError.fromProvider(400, {
            message: `${title} does not support ${resolution}`,
        });
    }

    const endpoint = maxEndpoint(modelId, safeParams);
    const providerUnitCost =
        price?.endpoint === endpoint ? price.unitCost : "lookup";
    if (safeParams.task_type === "extend") {
        return callFalH3API(
            title,
            endpoint,
            extendBody(title, prompt, safeParams, duration, upstreamResolution),
            duration,
            modelId,
            providerUnitCost,
        );
    }

    const images = safeParams.image ?? [];
    const hasFrames = images.length > 0;
    const hasReference = endpoint.endsWith("/reference-to-video");
    if (hasFrames && hasReference) {
        throw UpstreamError.fromProvider(400, {
            message:
                "Frame inputs (image[]) and reference media (reference_images, reference_videos, reference_audios) cannot be combined.",
        });
    }

    const requestedAspectRatio = safeParams.aspectRatio;

    return callFalH3API(
        title,
        endpoint,
        {
            prompt,
            duration,
            resolution: upstreamResolution,
            seed: safeParams.seed,
            enable_safety_checker: true,
            prompt_expansion_mode: "balanced",
            ...(hasReference
                ? {
                      aspect_ratio:
                          requestedAspectRatio ??
                          (safeParams.dimensionsExplicit
                              ? closestRatioLogSpace(
                                    safeParams.width,
                                    safeParams.height,
                                    MINIMAX_H3_MAX_ASPECT_RATIOS,
                                )
                              : "16:9"),
                      ...(safeParams.reference_images?.length
                          ? {
                                reference_image_urls:
                                    safeParams.reference_images,
                            }
                          : {}),
                      ...(safeParams.reference_videos?.length
                          ? {
                                reference_video_urls:
                                    safeParams.reference_videos,
                            }
                          : {}),
                      ...(safeParams.reference_audios?.length
                          ? {
                                reference_audio_urls:
                                    safeParams.reference_audios,
                            }
                          : {}),
                  }
                : hasFrames
                  ? {
                        image_url: images[0],
                        ...(images[1] ? { end_image_url: images[1] } : {}),
                    }
                  : {
                        aspect_ratio:
                            requestedAspectRatio ??
                            (safeParams.dimensionsExplicit
                                ? closestRatioLogSpace(
                                      safeParams.width,
                                      safeParams.height,
                                      MINIMAX_H3_MAX_ASPECT_RATIOS,
                                  )
                                : "16:9"),
                    }),
        },
        duration,
        modelId,
        providerUnitCost,
    );
}

export async function callMinimaxH3MaxAPI(
    prompt: string,
    safeParams: ImageParams,
    price?: MaxPrice,
): Promise<StreamedVideoGenerationResult> {
    return callFalMinimaxMaxVariant(
        "MiniMax H3 Max",
        H3_MAX_MODEL,
        prompt,
        safeParams,
        price,
    );
}

export async function callMinimaxH3MaxTurboAPI(
    prompt: string,
    safeParams: ImageParams,
    price?: MaxPrice,
): Promise<StreamedVideoGenerationResult> {
    return callFalMinimaxMaxVariant(
        "MiniMax H3 Max Turbo",
        H3_MAX_TURBO_MODEL,
        prompt,
        safeParams,
        price,
    );
}
