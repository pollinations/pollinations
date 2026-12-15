import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES, LTX_ASPECT_RATIOS } from "@shared/registry/image.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { FalError, runFalJobResponse } from "../../model3d/models/falClient.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchFalVideo, runAzureFalVideo } from "../utils/azureFalVideo.ts";
import { withBilledUsage } from "../utils/billedError.ts";
import { falBillableUnits, falUnitPrice } from "../utils/falBillableUnits.ts";
import { videoBody } from "../utils/videoBody.ts";

const AZURE_MODEL = "lightricks/ltx-2.5-pro:azure";
type LtxResult = { video?: { url?: string; duration?: number } };

export async function callLtxVideo(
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
    if (
        !(LTX_ASPECT_RATIOS as readonly string[]).includes(aspectRatio) ||
        ![24, 25, 50].includes(fps)
    ) {
        throw new UpstreamError(400, {
            message: "LTX 2.5 Pro supports 16:9 or 9:16 at 24, 25, or 50 FPS.",
        });
    }
    const input = {
        prompt,
        duration,
        resolution,
        fps,
        aspect_ratio: aspectRatio,
        generate_audio: params.audio ?? true,
        image_url: start,
        end_image_url: end,
    };
    const operation = start ? "image-to-video" : "text-to-video";
    let result: LtxResult;
    let upstreamRequestId: string | undefined;
    let seconds = duration;
    let providerBilling: { units: number; unitCost: number } | undefined;
    let billedUsage: Usage | undefined;
    if (params.model === AZURE_MODEL) {
        // Azure bills the requested duration. The tested six-second meter
        // reported six units and the queue response carried no billing header.
        const run = await runAzureFalVideo(
            "Fal-LTX-2.5-Pro",
            "lightricks/ltx-2.5",
            `${operation}/pro`,
            input,
        );
        upstreamRequestId = run.requestId;
        billedUsage = { completionVideoSeconds: seconds };
        try {
            result = (await run.response.json()) as LtxResult;
        } catch (error) {
            throw withBilledUsage(
                error,
                billedUsage,
                "Failed to parse LTX Pro Azure response",
            );
        }
    } else {
        const apiKey = getImageEnv("FAL_KEY");
        if (!apiKey)
            throw UpstreamError.fromProvider(500, {
                message: "FAL_KEY is not configured",
            });
        const endpoint = `lightricks/ltx-2.5/${operation}/pro`;
        const unitCost = await falUnitPrice(endpoint, apiKey);
        try {
            const response = await runFalJobResponse(
                { endpoint, input },
                apiKey,
            );
            const units = falBillableUnits(response);
            const model = IMAGE_SERVICES["lightricks/ltx-2.5-pro"];
            const rate =
                resolution === "1080p"
                    ? model.costVariants?.["1080p"]?.completionVideoSeconds
                    : model.cost.completionVideoSeconds;
            if (!rate) throw new Error("Missing LTX Pro rate");
            seconds = (units * unitCost) / rate;
            providerBilling = { units, unitCost };
            if (Number.isFinite(seconds) && seconds > 0) {
                billedUsage = { completionVideoSeconds: seconds };
            }
            result = (await response.json()) as LtxResult;
        } catch (error) {
            if (billedUsage) {
                throw withBilledUsage(
                    error,
                    billedUsage,
                    "Failed to parse LTX Pro Fal response",
                );
            }
            if (!(error instanceof FalError)) throw error;
            throw UpstreamError.fromProvider(error.status ?? 502, {
                message: error.message,
                responseBody: error.responseBody,
            });
        }
    }
    if (!result.video?.url)
        throw UpstreamError.fromProvider(502, {
            message: "LTX Pro returned no video",
            ...(billedUsage ? { billedUsage } : {}),
        });
    try {
        const video = await fetchFalVideo(
            result.video.url,
            "Failed to download LTX Pro video",
        );
        return {
            ...videoBody(video),
            durationSeconds: seconds,
            trackingData: {
                actualModel: params.model,
                usage: { completionVideoSeconds: seconds },
                providerBilling,
                upstreamRequestId,
            },
        };
    } catch (error) {
        throw withBilledUsage(
            error,
            billedUsage,
            "Failed to download LTX Pro video",
        );
    }
}
