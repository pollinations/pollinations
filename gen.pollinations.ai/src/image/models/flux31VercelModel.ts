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

/** Calls a FLUX image model through Vercel, pinned to Black Forest Labs. */
async function requestVercelFlux(
    label: string,
    vercelModel: string,
    params: ImageParams,
    request: {
        prompt: string;
        size?: `${number}x${number}`;
        aspectRatio?: `${number}:${number}`;
        images: { buffer: Buffer; mimeType: string }[];
        blackForestLabs: Record<string, string>;
    },
): Promise<ImageGenerationResult> {
    const gateway = createGateway({
        apiKey: getImageEnv("AI_GATEWAY_API_KEY"),
    });
    const result = await Promise.resolve(
        gateway.image(vercelModel).doGenerate({
            prompt: request.prompt,
            n: 1,
            size: request.size,
            aspectRatio: request.aspectRatio,
            seed: undefined,
            files: request.images.length
                ? request.images.map(({ buffer, mimeType }) => ({
                      type: "file",
                      data: buffer,
                      mediaType: mimeType,
                  }))
                : undefined,
            mask: undefined,
            providerOptions: {
                gateway: { only: ["bfl"] },
                blackForestLabs: request.blackForestLabs,
            },
        }),
    ).catch((error: { statusCode?: number; message: string }) => {
        throw UpstreamError.fromProvider(error.statusCode ?? 502, {
            message: `Vercel ${label} failed: ${error.message}`,
        });
    });
    const reportedCost = (
        result.providerMetadata?.gateway as { cost?: unknown } | undefined
    )?.cost;
    const cost = Number(reportedCost || undefined);
    const image = result.images[0];
    if (!image || !Number.isFinite(cost) || cost <= 0) {
        throw UpstreamError.fromProvider(502, {
            message: `Vercel ${label} returned no image or valid billed cost`,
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
    return requestVercelFlux("FLUX 3.1 Image", "bfl/flux-3.1-image", params, {
        prompt,
        size: `${fit(width)}x${fit(height)}`,
        images,
        // A "bfl" key is ignored and bills the dearer Quality mode.
        blackForestLabs: { mode: "fast" },
    });
}

/** FLUX.3 Image through Vercel, pinned to Black Forest Labs. */
export async function callFlux3VercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const images = await Promise.all(
        params.image.map((url) => downloadUserImage(url)),
    );
    const ratio =
        params.aspectRatio ??
        closestRatioLogSpace(params.width, params.height, FLUX3_ASPECT_RATIOS);
    return requestVercelFlux("FLUX.3 Image", "bfl/flux-3-image", params, {
        prompt,
        // Without a ratio, BFL matches the first reference.
        aspectRatio:
            ratio === "adaptive" ? undefined : (ratio as `${number}:${number}`),
        images,
        // BFL ignores size here and bills by this tier.
        blackForestLabs: {
            resolution: params.resolution === "2k" ? "2k" : "1k",
        },
    });
}
