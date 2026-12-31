import { UpstreamError } from "@shared/error.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { falBillableUnits } from "../utils/falBillableUnits.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";

const ZIMAGE_FAL_ENDPOINT = "https://fal.run/fal-ai/z-image/turbo";
const ZIMAGE_FAL_TIMEOUT_MS = 120_000;
// The documented Z-Image cap, enforced by the primary GPU server
// (MAX_FINAL_PIXELS in operations/infrastructure/gpu/zimage/server.py). Fal
// bills per output megapixel while the caller pays the flat Z-Image price.
const ZIMAGE_MAX_PIXELS = 1536 * 1536;

type FalZImageResponse = {
    images?: Array<{
        url?: string;
        content_type?: string;
    }>;
};

async function readFalResponse(response: Response): Promise<FalZImageResponse> {
    try {
        return (await response.json()) as FalZImageResponse;
    } catch {
        throw UpstreamError.fromProvider(502, {
            message: "Z-Image Fal returned invalid JSON",
        });
    }
}

export async function callZImageFalAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const { width, height } = safeParams;
    if (width * height > ZIMAGE_MAX_PIXELS) {
        throw new UpstreamError(400, {
            message: `Requested ${width}x${height} exceeds the Z-Image limit of ${ZIMAGE_MAX_PIXELS.toLocaleString("en-US")} pixels (1536x1536 or equivalent area).`,
        });
    }
    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "Z-Image Fal fallback is not configured",
        });
    }

    const response = await fetchUpstream(ZIMAGE_FAL_ENDPOINT, {
        method: "POST",
        headers: {
            Authorization: `Key ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            prompt,
            image_size: { width, height },
            num_inference_steps: 4,
            seed: safeParams.seed,
            num_images: 1,
            output_format:
                safeParams.transparent ||
                safeParams.background === "transparent"
                    ? "png"
                    : "jpeg",
            enable_prompt_expansion: false,
        }),
        signal: AbortSignal.timeout(ZIMAGE_FAL_TIMEOUT_MS),
        errorLabel: "Z-Image Fal generation failed",
    });
    const result = await readFalResponse(response);
    const image = result.images?.[0];
    if (!image?.url) {
        throw UpstreamError.fromProvider(502, {
            message: "Z-Image Fal returned no image",
        });
    }
    const billedMegapixels = falBillableUnits(response);

    const imageResponse = await fetchUpstream(image.url, {
        signal: AbortSignal.timeout(ZIMAGE_FAL_TIMEOUT_MS),
        errorLabel: "Failed to download Z-Image Fal output",
    });

    return {
        buffer: Buffer.from(await imageResponse.arrayBuffer()),
        mimeType:
            image.content_type ||
            imageResponse.headers.get("content-type") ||
            undefined,
        trackingData: {
            actualModel: "tongyi-mai/z-image-turbo:fal",
            usage: { completionImageTokens: 1 },
            // Fal rounds each image up to whole megapixels.
            pricingInput: { megapixels: billedMegapixels },
        },
    };
}
