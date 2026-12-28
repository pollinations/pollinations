import { UpstreamError } from "@shared/error.ts";
import { createGateway } from "ai";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import {
    base64ToBuffer,
    detectMimeType,
    downloadUserImage,
} from "../utils/imageDownload.ts";

export async function callMuseImageVercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const references = await Promise.all(
        params.image.map((url) => downloadUserImage(url)),
    );
    const gateway = createGateway({
        apiKey: getImageEnv("AI_GATEWAY_API_KEY"),
    });
    const result = await Promise.resolve(
        gateway.image("meta/muse-image-2.0").doGenerate({
            prompt,
            n: 1,
            size: `${params.width}x${params.height}`,
            aspectRatio: undefined,
            seed: undefined,
            files: references.length
                ? references.map(({ buffer, mimeType }) => ({
                      type: "file",
                      data: buffer,
                      mediaType: mimeType,
                  }))
                : undefined,
            mask: undefined,
            providerOptions: { gateway: { only: ["meta"] } },
        }),
    ).catch((error: { statusCode?: number; message: string }) => {
        throw UpstreamError.fromProvider(error.statusCode ?? 502, {
            message: `Vercel Muse Image 2 failed: ${error.message}`,
        });
    });
    const reportedCost = (
        result.providerMetadata?.gateway as { cost?: unknown } | undefined
    )?.cost;
    const cost =
        typeof reportedCost === "string" && reportedCost.trim()
            ? Number(reportedCost)
            : reportedCost;
    const image = result.images[0];
    if (
        !image ||
        typeof cost !== "number" ||
        !Number.isFinite(cost) ||
        cost < 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Vercel Muse Image 2 returned no image or valid billed cost",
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
