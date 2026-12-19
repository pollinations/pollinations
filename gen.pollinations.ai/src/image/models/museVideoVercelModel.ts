import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { createGateway, experimental_generateVideo as generateVideo } from "ai";
import type { VideoGenerationResult } from "../createAndReturnVideos.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import {
    downloadUserImage,
    readImageDimensions,
} from "../utils/imageDownload.ts";

const ratios = IMAGE_SERVICES["meta/muse-video-2"].aspectRatios;
type MuseRatio = (typeof ratios)[number];

export async function callMuseVideoVercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<VideoGenerationResult> {
    if (
        params.task_type ||
        params.reference_images?.length ||
        params.reference_videos?.length ||
        params.reference_audios?.length
    ) {
        throw UpstreamError.fromProvider(400, {
            message:
                "Vercel Muse Video 2 takes only text and an opening image, not task_type or reference media.",
        });
    }
    const source = params.image[0];
    const frame = source ? await downloadUserImage(source) : undefined;
    const dimensions = frame
        ? readImageDimensions(frame.buffer, frame.mimeType)
        : undefined;
    if (frame && !dimensions) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Vercel Muse Video 2 could not determine the opening frame dimensions",
        });
    }
    const requestedRatio = params.aspectRatio as MuseRatio | undefined;
    const aspectRatio = dimensions
        ? closestRatioLogSpace(dimensions.width, dimensions.height, ratios)
        : !params.dimensionsExplicit &&
            requestedRatio &&
            ratios.includes(requestedRatio)
          ? requestedRatio
          : closestRatioLogSpace(params.width, params.height, ratios);
    const gateway = createGateway({
        apiKey: getImageEnv("AI_GATEWAY_API_KEY"),
    });
    const result = await generateVideo({
        model: gateway.video("meta/muse-video-2.0"),
        prompt,
        duration: params.duration ?? 5,
        aspectRatio,
        generateAudio: true,
        frameImages: frame
            ? [
                  {
                      image: `data:${frame.mimeType};base64,${frame.buffer.toString("base64")}`,
                      frameType: "first_frame",
                  },
              ]
            : undefined,
        providerOptions: { gateway: { only: ["meta"] } },
        maxRetries: 0,
    }).catch((error: { statusCode?: number; message: string }) => {
        throw UpstreamError.fromProvider(error.statusCode ?? 502, {
            message: `Vercel Muse Video 2 failed: ${error.message}`,
        });
    });
    const reportedCost = result.providerMetadata.gateway?.cost;
    const cost =
        typeof reportedCost === "string" && reportedCost.trim()
            ? Number(reportedCost)
            : reportedCost;
    const seconds = (
        result.providerMetadata.meta?.usage as
            | { outputVideoSeconds?: unknown }
            | undefined
    )?.outputVideoSeconds;
    if (
        typeof cost !== "number" ||
        !Number.isFinite(cost) ||
        cost < 0 ||
        typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "Vercel Muse Video 2 returned invalid billing usage",
        });
    }
    const bytes = result.video.uint8Array;
    return {
        buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        mimeType: result.video.mediaType,
        durationSeconds: seconds,
        trackingData: {
            actualModel: params.model,
            usage: {
                ...(frame ? { promptImageTokens: 1 } : {}),
                completionVideoSeconds: seconds,
            },
            providerBilling: { units: cost, unitCost: 1 },
        },
    };
}
