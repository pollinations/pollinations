import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { FalError, runFalJobResponse } from "../../model3d/models/falClient.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { withBilledUsage } from "../utils/billedError.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { rejectVideoDownload, videoBody } from "../utils/videoBody.ts";
import { generateOpenRouterVideo } from "./openRouterVideoModel.ts";

const STANDARD = "heygen/heygen-avatar-6";
const TURBO = "heygen/heygen-avatar-6-turbo";

export function buildHeygenAvatarRequest(prompt: string, params: ImageParams) {
    const turbo =
        params.model === TURBO || params.model === `${TURBO}:openrouter`;
    const model: typeof STANDARD | typeof TURBO = turbo ? TURBO : STANDARD;
    const endpoint = turbo ? "heygen/avatar-6/turbo" : "heygen/avatar-6";
    const photo = params.image[0] ?? params.reference_images?.[0];
    const video = params.reference_videos?.[0];
    const audio = params.reference_audios?.[0];
    const resolution = params.resolution === "2k" ? "2k" : "1080p";
    return {
        endpoint: `${endpoint}/${video ? "ref-video-to-video" : "image-to-video"}`,
        resolution,
        input: {
            resolution,
            audio_url: audio,
            enable_safety_checker: true,
            ...(prompt ? { motion_prompt: prompt } : {}),
            ...(photo ? { image_url: photo } : {}),
            ...(video ? { video_url: video } : {}),
        },
        openrouter: {
            model,
            prompt,
            resolution: resolution === "2k" ? "2K" : resolution,
            input_references: [
                ...(photo
                    ? [{ type: "image_url", image_url: { url: photo } }]
                    : []),
                ...(video
                    ? [{ type: "video_url", video_url: { url: video } }]
                    : []),
                { type: "audio_url", audio_url: { url: audio } },
            ],
            provider: { only: ["heygen"], allow_fallbacks: false },
        },
    };
}

export async function callHeygenAvatar6(
    prompt: string,
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const request = buildHeygenAvatarRequest(prompt, params);
    const model = IMAGE_SERVICES[request.openrouter.model];
    const rate =
        request.resolution === "2k"
            ? model.costVariants?.["2k"]?.completionVideoSeconds
            : model.cost.completionVideoSeconds;
    if (!rate) throw new Error("Missing Avatar 6 rate");
    if (params.model === `${request.openrouter.model}:openrouter`) {
        const { response, providerCost } = await generateOpenRouterVideo(
            request.openrouter,
            25 * 60 * 1000,
        );
        if (
            providerCost == null ||
            !Number.isFinite(providerCost) ||
            providerCost <= 0
        ) {
            // Streaming opened the download before this check.
            rejectVideoDownload(
                response,
                "OpenRouter Avatar 6 cost receipt is missing or invalid",
            );
        }
        const seconds = providerCost / rate;
        return {
            ...videoBody(response),
            durationSeconds: seconds,
            trackingData: {
                actualModel: params.model,
                usage: { completionVideoSeconds: seconds },
                providerBilling: { units: providerCost, unitCost: 1.055 },
            },
        };
    }
    const key = getImageEnv("FAL_KEY");
    if (!key)
        throw UpstreamError.fromProvider(500, {
            message: "FAL_KEY is not configured",
        });
    let billedUsage: Usage | undefined;
    try {
        const unitCost = await falUnitPrice(request.endpoint, key);
        const response = await runFalJobResponse(
            { endpoint: request.endpoint, input: request.input },
            key,
        );
        const units = falBillableUnits(response);
        const meteredSeconds = (units * unitCost) / rate;
        if (Number.isFinite(meteredSeconds) && meteredSeconds > 0) {
            billedUsage = { completionVideoSeconds: meteredSeconds };
        }
        const payload = (await response.json()) as {
            video?: { url?: string; duration?: number; content_type?: string };
        };
        const seconds =
            payload.video?.duration &&
            Number.isFinite(payload.video.duration) &&
            payload.video.duration > 0
                ? payload.video.duration
                : meteredSeconds;
        if (Number.isFinite(seconds) && seconds > 0) {
            billedUsage = { completionVideoSeconds: seconds };
        }
        if (!payload.video?.url)
            throw UpstreamError.fromProvider(502, {
                message: "Fal Avatar 6 returned no video URL",
                ...(billedUsage ? { billedUsage } : {}),
            });
        const downloaded = await fetchUpstream(payload.video.url, {
            errorLabel: "Fal Avatar 6 download failed",
        });
        return {
            ...videoBody(downloaded),
            mimeType:
                payload.video.content_type ||
                downloaded.headers.get("content-type") ||
                "video/mp4",
            durationSeconds: seconds,
            trackingData: {
                actualModel: params.model,
                usage: { completionVideoSeconds: seconds },
                providerBilling: { units, unitCost },
            },
        };
    } catch (error) {
        if (billedUsage) {
            throw withBilledUsage(
                error,
                billedUsage,
                "Fal Avatar 6 download failed",
            );
        }
        if (error instanceof UpstreamError) throw error;
        if (error instanceof FalError)
            throw UpstreamError.fromProvider(error.status ?? 502, {
                message: error.message,
                responseBody: error.responseBody,
            });
        throw UpstreamError.fromProvider(502, {
            message:
                error instanceof Error
                    ? error.message
                    : "Fal Avatar 6 request failed",
        });
    }
}
