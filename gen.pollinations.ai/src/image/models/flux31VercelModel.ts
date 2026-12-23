import { UpstreamError } from "@shared/error.ts";
import { createGateway } from "ai";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import {
    base64ToBuffer,
    detectMimeType,
    downloadUserImage,
    readImageDimensions,
} from "../utils/imageDownload.ts";
import { FLUX3_ASPECT_RATIOS } from "./openRouterImageModel.ts";

// BFL prices by output megapixels; each tier must stay within its budget.
const PIXEL_BUDGETS: Record<string, number> = {
    "1k": 1024 ** 2,
    "2k": 2048 ** 2,
    "4k": 4096 ** 2,
};

/** FLUX 3.1 Image in Fast mode through Vercel, pinned to Black Forest Labs. */
export async function callFlux31VercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const images = await Promise.all(
        params.image.map((url) => downloadUserImage(url)),
    );
    let width: number;
    let height: number;
    if (params.aspectRatio === "adaptive") {
        const first = images[0];
        const dimensions = first
            ? readImageDimensions(first.buffer, first.mimeType)
            : { width: 1, height: 1 };
        if (!dimensions) {
            // fal can inspect formats whose dimensions our decoder cannot read.
            throw UpstreamError.fromProvider(502, {
                message: "Cannot preserve reference aspect ratio on Vercel",
            });
        }
        ({ width, height } = dimensions);
    } else {
        const ratio =
            params.aspectRatio ??
            closestRatioLogSpace(
                params.width,
                params.height,
                FLUX3_ASPECT_RATIOS,
            );
        [width, height] = ratio.split(":").map(Number);
    }
    const scale = Math.sqrt(
        PIXEL_BUDGETS[params.resolution ?? "1k"] / (width * height),
    );
    const fit = (side: number) => Math.floor((side * scale) / 16) * 16;
    const gateway = createGateway({
        apiKey: getImageEnv("AI_GATEWAY_API_KEY"),
    });
    const result = await Promise.resolve(
        gateway.image("bfl/flux-3.1-image").doGenerate({
            prompt,
            n: 1,
            size: `${fit(width)}x${fit(height)}`,
            aspectRatio: undefined,
            seed: undefined,
            files: images.length
                ? images.map(({ buffer, mimeType }) => ({
                      type: "file",
                      data: buffer,
                      mediaType: mimeType,
                  }))
                : undefined,
            mask: undefined,
            providerOptions: {
                gateway: { only: ["bfl"] },
                // A "bfl" key is ignored and bills the dearer Quality mode.
                blackForestLabs: { mode: "fast" },
            },
        }),
    ).catch((error: { statusCode?: number; message: string }) => {
        throw UpstreamError.fromProvider(error.statusCode ?? 502, {
            message: `Vercel FLUX 3.1 Image failed: ${error.message}`,
        });
    });
    const reportedCost = (
        result.providerMetadata?.gateway as { cost?: unknown } | undefined
    )?.cost;
    const cost = Number(reportedCost || undefined);
    const image = result.images[0];
    if (!image || !Number.isFinite(cost) || cost <= 0) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Vercel FLUX 3.1 Image returned no image or valid billed cost",
        });
    }
    const buffer =
        typeof image === "string" ? base64ToBuffer(image) : Buffer.from(image);
    return {
        buffer,
        mimeType: detectMimeType(buffer),
        trackingData: {
            actualModel: params.model,
            usage: { completionImageTokens: 1 },
            providerBilling: { units: cost, unitCost: 1 },
        },
    };
}
