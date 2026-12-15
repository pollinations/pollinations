import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES, LTX_ASPECT_RATIOS } from "@shared/registry/image.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { runFalJobResponse } from "../../model3d/models/falClient.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { withBilledUsage } from "../utils/billedError.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import { videoBody } from "../utils/videoBody.ts";

const PRIMARY = "lightricks/ltx-2.5-fast";
const FAL = "lightricks/ltx-2.5-fast:fal";

export async function callLtxFastVideo(
    prompt: string,
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const [start, end] = params.image;
    const duration = params.duration ?? 6;
    const resolution = params.resolution ?? "720p";
    const fps = params.fps ?? 25;
    const aspectRatio =
        params.aspectRatio ??
        closestRatioLogSpace(params.width, params.height, LTX_ASPECT_RATIOS);
    if (!(LTX_ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
        throw new UpstreamError(400, {
            message: "LTX 2.5 Fast supports 16:9 and 9:16.",
        });
    }
    if (
        ![24, 25, 48, 50].includes(fps) ||
        (duration > 10 && (fps > 25 || !["720p", "1080p"].includes(resolution)))
    ) {
        throw new UpstreamError(400, {
            message:
                "LTX 2.5 Fast supports 24, 25, 48, or 50 FPS. Durations over 10 seconds require 720p or 1080p at 24 or 25 FPS.",
        });
    }
    const input = {
        prompt,
        duration,
        fps,
        aspect_ratio: aspectRatio,
        generate_audio: params.audio ?? true,
    };
    let videoUrl: string | undefined;
    let seconds: number | undefined;
    let providerBilling: { units: number; unitCost: number } | undefined;
    let billedUsage: Usage | undefined;
    if (params.model === FAL) {
        const apiKey = getImageEnv("FAL_KEY");
        if (!apiKey)
            throw UpstreamError.fromProvider(500, {
                message: "FAL_KEY is not configured",
            });
        const endpoint = `lightricks/ltx-2.5/${start ? "image-to-video" : "text-to-video"}/fast`;
        const unitCost = await falUnitPrice(endpoint, apiKey);
        const falResolution = { "2k": "1440p", "4k": "2160p" } as const;
        const response = await runFalJobResponse(
            {
                endpoint,
                input: {
                    ...input,
                    resolution:
                        resolution === "2k" || resolution === "4k"
                            ? falResolution[resolution]
                            : resolution,
                    image_url: start,
                    end_image_url: end,
                },
            },
            apiKey,
        );
        const units = falBillableUnits(response);
        const definition = IMAGE_SERVICES[FAL];
        const rate =
            definition.costVariants?.[resolution]?.completionVideoSeconds ??
            definition.cost.completionVideoSeconds;
        if (!rate) throw new Error("Missing LTX Fast Fal rate");
        seconds = (units * unitCost) / rate;
        providerBilling = { units, unitCost };
        if (Number.isFinite(seconds) && seconds > 0) {
            billedUsage = { completionVideoSeconds: seconds };
        }
        try {
            const result = (await response.json()) as {
                video?: { url?: string };
            };
            videoUrl = result.video?.url;
        } catch (error) {
            throw withBilledUsage(
                error,
                billedUsage,
                "Failed to parse LTX Fast Fal response",
            );
        }
    } else {
        try {
            const prediction = await runReplicatePrediction<
                Record<string, unknown>,
                string | string[]
            >({
                model: PRIMARY,
                input: {
                    ...input,
                    resolution,
                    image: start,
                    last_frame_image: end,
                },
            });
            videoUrl = Array.isArray(prediction.output)
                ? prediction.output[0]
                : prediction.output;
            seconds = prediction.videoOutputDurationSeconds;
            if (seconds && Number.isFinite(seconds) && seconds > 0) {
                billedUsage = { completionVideoSeconds: seconds };
            }
        } catch (error) {
            throw toReplicateUpstreamError(error, "LTX Fast generation failed");
        }
    }
    if (!videoUrl || !seconds || !Number.isFinite(seconds) || seconds < 0) {
        throw UpstreamError.fromProvider(502, {
            message: "LTX Fast returned no video or billable duration",
            ...(billedUsage ? { billedUsage } : {}),
        });
    }
    try {
        const video = await fetchUpstream(videoUrl, {
            errorLabel: "Failed to download LTX Fast video",
        });
        return {
            ...videoBody(video),
            durationSeconds: seconds,
            trackingData: {
                actualModel: params.model,
                usage: { completionVideoSeconds: seconds },
                providerBilling,
            },
        };
    } catch (error) {
        throw withBilledUsage(
            error,
            billedUsage,
            "Failed to download LTX Fast video",
        );
    }
}
