import { UpstreamError } from "@shared/error.ts";
import { createGateway } from "ai";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import {
    base64ToBuffer,
    downloadUserImage,
    readImageDimensions,
} from "../utils/imageDownload.ts";
import {
    resolveSeedreamProAspectRatio,
    SEEDREAM_PRO_2K_SIZES,
} from "./openRouterImageModel.ts";
import {
    resolveSeedreamAspectRatio,
    resolveSeedreamGatewayRatio,
} from "./seedreamReplicateModel.ts";

type SeedreamSize = `${number}x${number}`;

/** Calls a Seedream model through Vercel, pinned to ByteDance. */
async function requestVercelSeedream(
    vercelModel: string,
    prompt: string,
    params: ImageParams,
    images: { buffer: Buffer; mimeType: string }[],
    size: SeedreamSize,
    seed?: number,
): Promise<ImageGenerationResult> {
    const gateway = createGateway({
        apiKey: getImageEnv("AI_GATEWAY_API_KEY"),
    });
    const result = await Promise.resolve(
        gateway.image(vercelModel).doGenerate({
            prompt,
            n: 1,
            size,
            aspectRatio: undefined,
            seed,
            files: images.map(({ buffer, mimeType }) => ({
                type: "file",
                data: buffer,
                mediaType: mimeType,
            })),
            mask: undefined,
            providerOptions: {
                gateway: { only: ["bytedance"] },
                bytedance: { watermark: false },
            },
        }),
    ).catch((error: { statusCode?: number; message: string }) => {
        throw UpstreamError.fromProvider(error.statusCode ?? 502, {
            message: `Seedream Vercel generation failed: ${error.message}`,
        });
    });
    const reportedCost = (
        result.providerMetadata?.gateway as { cost?: unknown } | undefined
    )?.cost;
    const cost =
        typeof reportedCost === "string" && reportedCost.trim()
            ? Number(reportedCost)
            : reportedCost;
    if (
        typeof cost !== "number" ||
        !Number.isFinite(cost) ||
        cost < 0 ||
        !result.images[0]
    ) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Seedream Vercel response is missing image or valid billed cost",
        });
    }
    const image = result.images[0];
    return {
        buffer:
            typeof image === "string"
                ? base64ToBuffer(image)
                : Buffer.from(image),
        trackingData: {
            actualModel: params.model,
            usage: {
                ...(images.length > 0 && { promptImageTokens: images.length }),
                completionImageTokens: 1,
                totalTokenCount: 1 + images.length,
            },
            providerBilling: { units: cost, unitCost: 1 },
        },
    };
}

export async function callSeedreamVercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const is55 = params.model === "bytedance-seed/seedream-5-5";
    const images = await Promise.all(
        params.image.map((url) => downloadUserImage(url)),
    );
    const ratio = is55
        ? resolveSeedreamGatewayRatio(params, true)
        : resolveSeedreamAspectRatio(params, images.length > 0);
    let [width, height] = ratio.split(":").map(Number);
    if (ratio === "match_input_image" || ratio === "auto") {
        const first = images[0];
        const dimensions = first
            ? readImageDimensions(first.buffer, first.mimeType)
            : { width: 1, height: 1 };
        if (!dimensions) {
            // Replicate can inspect formats whose dimensions our decoder cannot read.
            throw UpstreamError.fromProvider(502, {
                message: "Cannot preserve reference aspect ratio on Vercel",
            });
        }
        ({ width, height } = dimensions);
    }
    // ByteDance ignores the SDK aspectRatio option, so send explicit dimensions.
    const pixels = is55
        ? params.resolution === "2k"
            ? 2048 ** 2
            : 1024 ** 2
        : 4_000_000;
    const scale = Math.sqrt(pixels / (width * height));
    const size =
        `${Math.round((width * scale) / 16) * 16}x${Math.round((height * scale) / 16) * 16}` as const;
    return requestVercelSeedream(
        is55 ? "bytedance/seedream-5.5" : "bytedance/seedream-5.0-pro",
        prompt,
        params,
        images,
        size,
        is55 ? params.seed : undefined,
    );
}

/** Seedream 4.5 through Vercel, with the OpenRouter route's output sizes. */
export async function callSeedream45VercelAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const images = await Promise.all(
        params.image.map((url) => downloadUserImage(url)),
    );
    const first = images[0];
    const ratio = resolveSeedreamProAspectRatio(
        params,
        first
            ? (readImageDimensions(first.buffer, first.mimeType) ?? undefined)
            : undefined,
    );
    const preset = SEEDREAM_PRO_2K_SIZES[ratio === "auto" ? "1:1" : ratio];
    const [width, height] = preset.split("x").map(Number);
    // Larger requests get the 4K tier, whose longest side is 4096.
    const scale =
        Math.max(params.width, params.height) > 2048
            ? 4096 / Math.max(width, height)
            : 1;
    const fit = (side: number) => Math.round((side * scale) / 16) * 16;
    const result = await requestVercelSeedream(
        "bytedance/seedream-4.5",
        prompt,
        params,
        images,
        `${fit(width)}x${fit(height)}`,
    );
    // One flat rate per output image; references are free and have no rate.
    result.trackingData.usage = { completionImageTokens: 1 };
    return result;
}
