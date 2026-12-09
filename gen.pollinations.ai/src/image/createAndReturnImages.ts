import {
    ensureUpstreamOk,
    UpstreamError,
    withProviderBilling,
    type ProviderBillingReceipt,
} from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import { HOTSHOT_XL_MODEL } from "@shared/registry/image.ts";
import debug from "debug";
import { isRetryableFallbackError } from "../fallback.ts";
import {
    fetchFromWeightedServer,
    recordLatency,
    type ServerType,
} from "./availableServers.ts";
import { getImageEnv } from "./env.ts";
import { callAlibabaImage } from "./models/alibabaImageModel.ts";
import {
    callAzureFlux2,
    callAzureFlux11Pro,
    callAzureFluxKontext,
} from "./models/azureFluxKontextModel.js";
import { callAzureMaiImage } from "./models/azureMaiImageModel.ts";
import {
    callFalFallbackImage,
    callFalFlux31Image,
} from "./models/falFallbackMediaModel.ts";
import { callFalMiniMaxH3Image } from "./models/falMiniMaxH3Image.ts";
import { callFalQwenImageAPI } from "./models/falQwenImageModel.ts";
import { callFluxKleinAPI } from "./models/fluxKleinModel.ts";
import { callHotshotXL } from "./models/hotshotXLModel.ts";
import {
    callIdeogramBalancedAPI,
    callIdeogramQualityAPI,
    callIdeogramTurboAPI,
} from "./models/ideogramReplicateModel.ts";
import { callIdeogramVectorAPI } from "./models/ideogramVectorModel.ts";
import { callInferencePortImage } from "./models/inferencePortImageModel.ts";
import { callKreaImageAPI } from "./models/kreaModel.ts";
import {
    callOpenRouterFlux2MaxAPI,
    callOpenRouterFlux3API,
    callOpenRouterFlux31API,
    callOpenRouterGeminiImageAPI,
    callOpenRouterGrokImagineImage2API,
    callOpenRouterMaiImageAPI,
    callOpenRouterMiniMaxH3ImageAPI,
    callOpenRouterQwenImage3API,
    callOpenRouterQwenImage21ProAPI,
    callOpenRouterRecraftFlashAPI,
    callOpenRouterRecraftProVectorAPI,
    callOpenRouterRecraftVectorAPI,
    callOpenRouterSeedream55API,
    callOpenRouterSeedreamFlashAPI,
    callOpenRouterSeedreamProAPI,
} from "./models/openRouterImageModel.ts";
import {
    callFluxSchnellDeepInfraAPI,
    callPrunaImageAPI,
    callPrunaImageEditAPI,
} from "./models/prunaModel.ts";
import { callArrowSVGAPI } from "./models/quiverSvgModel.ts";
import { callQwenImageAPI } from "./models/qwenImageModel.ts";
import {
    callRecraftFlashFalAPI,
    callRecraftProVectorFalAPI,
} from "./models/recraftFalModel.ts";
import { callReplicateFallbackImage } from "./models/replicateFallbackImageModel.ts";
import { callSeedream5API } from "./models/seedream5ReplicateModel.ts";
import {
    callSeedream5ProAPI,
    callSeedreamAPI,
} from "./models/seedreamReplicateModel.ts";
import { callSeedreamVercelAPI } from "./models/seedreamVercelModel.ts";
import { callStabilityImage } from "./models/stabilityImageModel.ts";
import { callVercelGeminiImageAPI } from "./models/vercelGeminiImageModel.ts";
import {
    callNanoBanana3ImageAPI,
    callVertexAIGeminiImageAPI,
} from "./models/vertexAIGeminiImageModel.ts";
import { callWanImageAPI } from "./models/wanImageModel.ts";
import { callXaiImageAPI } from "./models/xaiModel.ts";
import { callZImageFalAPI } from "./models/zImageFalModel.ts";
import type { ImageParams } from "./params.ts";
import { sanitizeString } from "./util.ts";
import { closestByRatio } from "./utils/aspectRatio.ts";
import {
    analyzeImageSafety,
    requireSafePrompt,
} from "./utils/azureContentSafety.ts";
import { falBillableUnits } from "./utils/falBillableUnits.ts";
import { fetchUpstream } from "./utils/fetchUpstream.ts";
import { logGptImageError } from "./utils/gptImageLogger.ts";
import {
    base64ToBuffer,
    bufferToUint8Array,
    detectMimeType,
    downloadUserImage,
    readImageDimensions,
} from "./utils/imageDownload.ts";
import {
    resizeForGptImage,
    transformImage,
    convertToJpeg as transformToJpeg,
} from "./utils/imageTransform.ts";
import type { TrackingData } from "./utils/trackingHeaders.ts";
import { writeExifMetadata } from "./writeExifMetadata.ts";

// Loggers
const logError = debug("pollinations:error");
const logOps = debug("pollinations:ops");
const logCloudflare = debug("pollinations:cloudflare");

type AzureGPTImageTokenDetails = {
    cached_tokens?: number;
    image_tokens?: number;
    text_tokens?: number;
};

type AzureGPTImageUsage = {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: AzureGPTImageTokenDetails;
    completion_tokens_details?: AzureGPTImageTokenDetails;
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: AzureGPTImageTokenDetails;
    output_tokens_details?: AzureGPTImageTokenDetails;
};

export type ImageGenerationResult = {
    buffer: Buffer;
    mimeType?: string;
    // Tracking data for enter service headers
    trackingData: TrackingData;
};

export type AuthResult = {
    tokenAuth: boolean;
    userId: string | null;
};

function safeTokenCount(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function mapAzureGPTImageUsage(
    usage: AzureGPTImageUsage | undefined,
    separateCompletionTextTokens: boolean,
) {
    const promptTokens =
        safeTokenCount(usage?.prompt_tokens) ||
        safeTokenCount(usage?.input_tokens);
    const completionTokens =
        safeTokenCount(usage?.completion_tokens) ||
        safeTokenCount(usage?.output_tokens) ||
        safeTokenCount(usage?.total_tokens);

    const promptDetails =
        usage?.prompt_tokens_details || usage?.input_tokens_details;
    const completionDetails =
        usage?.completion_tokens_details || usage?.output_tokens_details;

    const promptCachedTokens = safeTokenCount(promptDetails?.cached_tokens);
    const promptImageTokens = safeTokenCount(promptDetails?.image_tokens);
    const promptTextTokens =
        safeTokenCount(promptDetails?.text_tokens) ||
        Math.max(promptTokens - promptCachedTokens - promptImageTokens, 0);

    const completionTextTokens = separateCompletionTextTokens
        ? safeTokenCount(completionDetails?.text_tokens)
        : 0;
    const completionImageTokens =
        safeTokenCount(completionDetails?.image_tokens) ||
        Math.max(completionTokens - completionTextTokens, 0) ||
        1;

    const totalTokenCount =
        safeTokenCount(usage?.total_tokens) ||
        promptTextTokens +
            promptCachedTokens +
            promptImageTokens +
            completionTextTokens +
            completionImageTokens;

    return {
        promptTextTokens,
        promptCachedTokens,
        promptImageTokens,
        completionTextTokens,
        completionImageTokens,
        totalTokenCount,
    };
}

/**
 * Resizes an input image buffer for GPT Image editing to reduce token costs.
 * GPT Image 1.5 calculates input tokens as: (width × height) / 750
 * Large images can result in very high token costs (e.g., 4K = ~11,000 tokens)
 *
 * @param buffer - The input image buffer
 * @param maxDimension - Max width/height for resize (1536 for gpt-image-1, 3840 for gpt-image-2)
 * @returns Resized buffer (PNG format) if image exceeds max pixels, otherwise original
 */
async function resizeInputImageForGptImage(
    buffer: Buffer,
    maxDimension = 1536,
): Promise<Buffer> {
    try {
        return await resizeForGptImage(buffer, maxDimension);
    } catch (error) {
        logError("Failed to resize input image, using original:", error);
        return buffer;
    }
}

/**
 * Calls self-hosted image generation servers (zimage or flux pool).
 * @param {string} prompt - The prompt for image generation.
 * @param {Object} safeParams - The parameters for image generation.
 * @param {ServerType} poolType - Which registered server pool to use.
 * @returns {Promise<Array>} - The generated images.
 */
export const callSelfHostedServer = async (
    prompt: string,
    safeParams: ImageParams,
    poolType: ServerType = "zimage",
): Promise<ImageGenerationResult> => {
    try {
        logOps("safeParams", safeParams);
        // Always use max steps (4) - every request is an authenticated gateway request
        const steps = 4;
        logOps("calculated_steps", steps);

        prompt = sanitizeString(prompt);

        const body = {
            prompts: [prompt],
            width: safeParams.width,
            height: safeParams.height,
            seed: safeParams.seed,
            steps: steps,
        };

        logOps(
            "calling prompt",
            body.prompts,
            "width",
            body.width,
            "height",
            body.height,
        );

        const { response, serverUrl, startedAt } =
            await fetchFromWeightedServer(poolType, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(getImageEnv("PLN_GPU_TOKEN") && {
                        "x-backend-token": getImageEnv("PLN_GPU_TOKEN"),
                    }),
                },
                body: JSON.stringify(body),
            });

        try {
            const jsonResponse = await response.json();
            const result = Array.isArray(jsonResponse)
                ? jsonResponse[0]
                : jsonResponse;
            if (!result || typeof result.image !== "string" || !result.image) {
                throw new Error("Image server returned no image");
            }
            const { image, ...rest } = result;
            const buffer = base64ToBuffer(image);
            // All three self-hosted GPU pools encode JPEGs. Check the body,
            // dimensions and end marker before rewarding this server's latency.
            if (
                detectImageMimeType(buffer) !== "image/jpeg" ||
                !readImageDimensions(buffer, "image/jpeg") ||
                buffer.at(-2) !== 0xff ||
                buffer.at(-1) !== 0xd9
            ) {
                throw new Error(
                    "Image server returned an invalid or incomplete JPEG",
                );
            }

            // Await the throttled write so the invocation cannot drop it.
            await recordLatency(poolType, serverUrl, Date.now() - startedAt);
            return {
                ...rest,
                buffer,
                trackingData: {
                    actualModel: safeParams.model,
                    usage: {
                        completionImageTokens: 1,
                        totalTokenCount: 1,
                    },
                },
            };
        } catch (cause) {
            // Inference may already have completed. Preserve attribution without
            // retrying another pool worker after a failed response-body read.
            throw new UpstreamError(502, {
                message: `Image backend response failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                requestUrl: new URL(`${serverUrl}/generate`),
                upstreamStatus: response.status,
                cause,
            });
        }
    } catch (e) {
        logError("Error in callSelfHostedServer:", e);
        throw e;
    }
};

/**
 * Converts an image buffer to JPEG format if it's not already a JPEG.
 * @param {Buffer} buffer - The image buffer to convert.
 * @returns {Promise<Buffer>} - The converted image buffer.
 */
export async function convertToJpeg(buffer: Buffer): Promise<Buffer> {
    if (detectMimeType(buffer) !== "image/jpeg") {
        return transformToJpeg(buffer);
    }
    return buffer;
}

interface GPTImageConfig {
    provider: "azure" | "openai" | "fal";
    baseUrl: string;
    modelName: string;
    apiKeyEnv: string;
    region: string;
}

const AZURE_API_VERSION = "2025-04-01-preview";

// Every endpoint is a resource dedicated to a single model: Azure abuse blocks
// are per-resource, so sharing one resource across models turns a block into a
// multi-model outage (issue #12446). Keep it one model per resource.
// gpt-image-2.5 quota is a single subscription-wide Global Standard pool
// (12 RPM per model, not per region), so each 2.5 model has exactly one
// dedicated resource; extra regions would add no capacity.
const GPTIMAGE_CONFIGS: Record<string, GPTImageConfig[]> = {
    "openai/gpt-image-2.6-flare": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-2.6-flare",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2.6-sunburst": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-2.6-sunburst",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2.6-flare:fal": [
        {
            provider: "fal",
            baseUrl: "https://fal.run/openai/gpt-image-2.6/flare",
            modelName: "gpt-image-2.6-flare",
            apiKeyEnv: "FAL_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2.6-sunburst:fal": [
        {
            provider: "fal",
            baseUrl: "https://fal.run/openai/gpt-image-2.6/sunburst",
            modelName: "gpt-image-2.6-sunburst",
            apiKeyEnv: "FAL_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-1-mini": [
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-mini-swedencentral.cognitiveservices.azure.com/openai/deployments/gpt-image-1-mini",
            modelName: "gpt-image-1-mini",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_MINI_SWEDEN_API_KEY",
            region: "swedencentral",
        },
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-mini-westus3.cognitiveservices.azure.com/openai/deployments/gpt-image-1-mini",
            modelName: "gpt-image-1-mini",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_MINI_WESTUS3_API_KEY",
            region: "westus3",
        },
    ],
    "openai/gpt-image-1.5": [
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-15-swedencentral.cognitiveservices.azure.com/openai/deployments/gpt-image-1.5",
            modelName: "gpt-image-1.5",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_15_SWEDEN_API_KEY",
            region: "swedencentral",
        },
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-15-westus3.cognitiveservices.azure.com/openai/deployments/gpt-image-1.5",
            modelName: "gpt-image-1.5",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_15_WESTUS3_API_KEY",
            region: "westus3",
        },
    ],
    "openai/gpt-image-2": [
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-2-swedencentral.cognitiveservices.azure.com/openai/deployments/gpt-image-2",
            modelName: "gpt-image-2",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_2_SWEDEN_API_KEY",
            region: "swedencentral",
        },
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-2-eastus2.cognitiveservices.azure.com/openai/deployments/gpt-image-2",
            modelName: "gpt-image-2",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY",
            region: "eastus2",
        },
        {
            provider: "azure",
            baseUrl:
                "https://westus3.api.cognitive.microsoft.com/openai/deployments/gpt-image-2",
            modelName: "gpt-image-2",
            apiKeyEnv: "AZURE_MYCELI_PROD_WESTUS3_API_KEY",
            region: "westus3",
        },
        {
            provider: "azure",
            baseUrl:
                "https://polandcentral.api.cognitive.microsoft.com/openai/deployments/gpt-image-2",
            modelName: "gpt-image-2",
            apiKeyEnv: "AZURE_MYCELI_PROD_POLANDCENTRAL_API_KEY",
            region: "polandcentral",
        },
    ],
    "openai/gpt-image-1-mini:openai": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-1-mini",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-1.5:openai": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-1.5",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2:openai": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-2",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2.5-flare": [
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-25-flare-sweden.cognitiveservices.azure.com/openai/deployments/gpt-image-2.5-flare",
            modelName: "gpt-image-2.5-flare",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_25_FLARE_SWEDEN_API_KEY",
            region: "swedencentral",
        },
    ],
    "openai/gpt-image-2.5-flare:openai": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-2.5-flare",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
    "openai/gpt-image-2.5-sunburst": [
        {
            provider: "azure",
            baseUrl:
                "https://myceli-prod-img-25-sunburst-sweden.cognitiveservices.azure.com/openai/deployments/gpt-image-2.5-sunburst",
            modelName: "gpt-image-2.5-sunburst",
            apiKeyEnv: "AZURE_MYCELI_PROD_IMG_25_SUNBURST_SWEDEN_API_KEY",
            region: "swedencentral",
        },
    ],
    "openai/gpt-image-2.5-sunburst:openai": [
        {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            modelName: "gpt-image-2.5-sunburst",
            apiKeyEnv: "OPENAI_API_KEY",
            region: "direct",
        },
    ],
};

const gptImageEndpointIndexes = new Map<string, number>();

/** Every region of the model, starting from the next one in the rotation. */
function gptImageConfigsInTurn(model: string): GPTImageConfig[] {
    const configs =
        GPTIMAGE_CONFIGS[model] || GPTIMAGE_CONFIGS["openai/gpt-image-1-mini"];
    const index = (gptImageEndpointIndexes.get(model) ?? 0) % configs.length;
    gptImageEndpointIndexes.set(model, (index + 1) % configs.length);
    return [...configs.slice(index), ...configs.slice(0, index)];
}

async function callFalGPTImage(
    config: GPTImageConfig,
    apiKey: string,
    params: ImageParams,
    request: {
        prompt: string;
        size: string;
        quality: string;
        background?: string;
        output_format: "png" | "webp" | "gif";
        frame_count?: number;
        frame_duration_ms?: number;
    },
    images: File[] = [],
): Promise<ImageGenerationResult> {
    const [width, height] = request.size.split("x").map(Number);
    const imageUrls = await Promise.all(
        images.map(
            async (image) =>
                `data:${image.type};base64,${Buffer.from(await image.arrayBuffer()).toString("base64")}`,
        ),
    );
    const response = await fetchUpstream(
        `${config.baseUrl}/${images.length ? "edit" : "text-to-image"}`,
        {
            method: "POST",
            headers: {
                Authorization: `Key ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                prompt: request.prompt,
                image_size: { width, height },
                quality: request.quality,
                background: request.background,
                output_format: request.output_format,
                ...(request.output_format === "gif"
                    ? {
                          frame_count: request.frame_count,
                          frame_duration_ms: request.frame_duration_ms,
                      }
                    : {}),
                num_images: 1,
                sync_mode: true,
                enable_safety_checker: true,
                ...(imageUrls.length ? { image_urls: imageUrls } : {}),
            }),
        },
    );
    const units = falBillableUnits(response);
    // fal has charged the request once the billable-units receipt is
    // readable; every downstream failure (unparseable body, missing image,
    // failed artifact download/decode) must still settle from it.
    const falReceipt: ProviderBillingReceipt = { units, unitCost: 1 };
    let buffer: Buffer;
    let image: { url?: string; content_type?: string } | undefined;
    try {
        const result = (await response.json()) as {
            images?: { url?: string; content_type?: string }[];
        };
        image = result.images?.[0];
        if (!image?.url) {
            throw UpstreamError.fromProvider(502, {
                message: "Fal GPT Image returned no image",
            });
        }
        buffer = image.url.startsWith("data:")
            ? base64ToBuffer(image.url)
            : Buffer.from(
                  await (await fetchUpstream(image.url)).arrayBuffer(),
              );
    } catch (error) {
        throw withProviderBilling(error, falReceipt);
    }
    return {
        buffer,
        mimeType: image.content_type ?? `image/${request.output_format}`,
        trackingData: {
            actualModel: params.model,
            usage: {},
            // fal's pricing API reports $1 per unit; the header includes its rounding.
            providerBilling: { units, unitCost: 1 },
        },
    };
}

const callGPTImageWithEndpoint = async (
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
    config: GPTImageConfig = GPTIMAGE_CONFIGS["openai/gpt-image-1-mini"][0],
): Promise<ImageGenerationResult> => {
    const apiKey = getImageEnv(config.apiKeyEnv);

    if (!apiKey) {
        throw new Error(
            `${config.apiKeyEnv} not found in environment variables`,
        );
    }

    const isEditMode = safeParams.image && safeParams.image.length > 0;
    const path = isEditMode ? "images/edits" : "images/generations";
    const endpoint =
        config.provider === "azure"
            ? `${config.baseUrl}/${path}?api-version=${AZURE_API_VERSION}`
            : `${config.baseUrl}/${path}`;
    logCloudflare(
        `Using ${config.provider} ${config.modelName} in ${config.region} for ${isEditMode ? "edit" : "generation"}`,
    );

    // Map safeParams to API size parameter.
    // gpt-image-2 supports arbitrary resolutions with constraints.
    // Older gpt-image-1 models (via Azure) only support 3 fixed sizes; snap via closest ratio.
    let size: string;
    if (safeParams.output_format === "gif") {
        // GIF frames are tiled into a shared provider pixel budget. Using the
        // still-image minimum (655,360 pixels) would make many GIFs impossible.
        // Keep each frame within 896x512 (or rotated) so up to 16 frames fit.
        const scale = Math.min(
            1,
            896 / Math.max(safeParams.width, safeParams.height),
            512 / Math.min(safeParams.width, safeParams.height),
        );
        const align = (edge: number) =>
            Math.max(16, Math.round((edge * scale) / 16) * 16);
        size = `${align(safeParams.width)}x${align(safeParams.height)}`;
    } else if (config.modelName.startsWith("gpt-image-2")) {
        // gpt-image-2 constraints:
        //   Both edges multiples of 16px, long edge ≤ 3840px (4K)
        //   Aspect ratio ≤ 3:1, pixel count 655,360–8,294,400
        const clamp = (v: number) => Math.round(Math.max(16, v) / 16) * 16;
        let w = clamp(safeParams.width);
        let h = clamp(safeParams.height);
        // Cap aspect ratio before the edge cap so extreme inputs (e.g. 16x8000)
        // shrink the long edge instead of flooring the short edge to 0.
        if (w > h * 3) w = Math.floor((h * 3) / 16) * 16;
        else if (h > w * 3) h = Math.floor((w * 3) / 16) * 16;
        const longEdge = Math.max(w, h);
        if (longEdge > 3840) {
            const scale = 3840 / longEdge;
            w = Math.floor((w * scale) / 16) * 16;
            h = Math.floor((h * scale) / 16) * 16;
        }
        let pixels = w * h;
        if (pixels < 655360) {
            const scale = Math.sqrt(655360 / pixels);
            w = Math.ceil((w * scale) / 16) * 16;
            h = Math.ceil((h * scale) / 16) * 16;
            pixels = w * h;
        }
        if (pixels > 8294400) {
            const scale = Math.sqrt(8294400 / pixels);
            w = Math.floor((w * scale) / 16) * 16;
            h = Math.floor((h * scale) / 16) * 16;
        }
        size = `${w}x${h}`;
    } else {
        size = closestByRatio(safeParams.width, safeParams.height, [
            { size: "1536x1024", ratio: 1.5 },
            { size: "1024x1536", ratio: 1 / 1.5 },
            { size: "1024x1024", ratio: 1 },
        ]).size;
    }

    // Use requested quality - access control runs in this worker's auth/balance middleware
    const quality = safeParams.quality === "hd" ? "high" : safeParams.quality;

    // GPT Image 2.6 uses the same GIF settings on OpenAI and fal.
    const outputFormat = safeParams.output_format ?? "png";
    const requestBody = {
        ...(config.provider === "openai" ? { model: config.modelName } : {}),
        prompt: sanitizeString(prompt),
        size,
        quality,
        output_format: outputFormat,
        ...(outputFormat === "gif"
            ? {
                  frame_count: safeParams.frame_count,
                  frame_duration_ms: safeParams.frame_duration_ms,
              }
            : {}),
        n: 1,
        background:
            safeParams.background ??
            (safeParams.transparent ? "transparent" : undefined),
    };

    // Add background parameter for transparent images when using gptimage model
    if (safeParams.transparent) {
        logCloudflare(
            "Adding background=transparent parameter for gptimage model",
        );
    }

    // We'll only use the requestBody for generation mode
    // For edit mode, we'll use FormData instead

    if (safeParams.seed) {
        logCloudflare(
            `Seed value ${safeParams.seed} not supported by GPT Image API, ignoring`,
        );
    }

    logCloudflare("Calling GPT Image API with params:", requestBody);

    let response = null;

    if (isEditMode) {
        // For edit mode, always use FormData (multipart/form-data)
        const formData = new FormData();

        // Add the prompt
        formData.append("prompt", sanitizeString(prompt));

        // Handle images based on their type
        try {
            // Convert to array if it's a string (backward compatible)
            const imageUrls = Array.isArray(safeParams.image)
                ? safeParams.image
                : [safeParams.image];

            if (imageUrls.length === 0) {
                // Handle errors for missing image
                throw UpstreamError.fromProvider(400, {
                    message:
                        "Image URL is required for GPT Image edit mode but was not provided",
                });
            }

            // Process each image in the array
            for (let i = 0; i < imageUrls.length; i++) {
                const imageUrl = imageUrls[i];
                try {
                    logCloudflare(
                        `Fetching image ${i + 1}/${imageUrls.length} from URL: ${imageUrl}`,
                    );

                    const { buffer: originalBuffer, mimeType } =
                        await downloadUserImage(imageUrl);

                    // Resize large input images to reduce token costs
                    // GPT Image 1.5 calculates input tokens as: (width × height) / 750
                    // gpt-image-2 supports larger inputs up to 3840px
                    const inputMaxDimension = config.modelName.startsWith(
                        "gpt-image-2",
                    )
                        ? 3840
                        : 1536;
                    const buffer = await resizeInputImageForGptImage(
                        originalBuffer,
                        inputMaxDimension,
                    );

                    // Only check safety after we've successfully fetched the image
                    logCloudflare(
                        `Checking safety of input image ${i + 1}/${imageUrls.length}`,
                    );
                    const imageSafetyResult = await analyzeImageSafety(buffer);

                    if (!imageSafetyResult.safe) {
                        const errorMessage = `Input image ${i + 1} contains unsafe content: ${imageSafetyResult.formattedViolations}`;
                        const error = new Error(errorMessage);
                        await logGptImageError(
                            prompt,
                            safeParams,
                            userInfo,
                            error,
                            imageSafetyResult,
                        );
                        throw error;
                    }

                    // Use the image[] array notation as required by Azure OpenAI API
                    // Create a Blob with explicit MIME type to avoid application/octet-stream
                    const extension = `.${mimeType.split("/")[1]}`;
                    const imageBlob = new Blob([bufferToUint8Array(buffer)], {
                        type: mimeType,
                    });
                    formData.append("image[]", imageBlob, `image${extension}`);
                } catch (error) {
                    // Preserve UpstreamError status (e.g. 400 from downloadUserImage);
                    // wrap other errors as generic processing failures.
                    logError(`Error processing image ${i + 1}:`, error.message);
                    if (error instanceof UpstreamError) throw error;
                    throw new Error(
                        `Failed to process image: ${error.message}`,
                    );
                }
            }
        } catch (error) {
            logError("Error processing image for editing:", error);
            if (error instanceof UpstreamError) throw error;
            throw new Error(`Failed to process image: ${error.message}`);
        }

        if (config.provider === "openai") {
            formData.append("model", config.modelName);
        }
        if (config.provider === "fal") {
            return callFalGPTImage(
                config,
                apiKey,
                safeParams,
                requestBody,
                formData.getAll("image[]") as File[],
            );
        }
        formData.append("size", size);
        formData.append("output_format", outputFormat);
        formData.append("quality", quality);
        formData.append("n", "1");

        // Add background parameter for transparent images when using gptimage model
        if (requestBody.background) {
            formData.append("background", requestBody.background);
        }

        // Log the endpoint and headers for debugging
        logCloudflare(`Sending edit request to endpoint: ${endpoint}`);

        // Single attempt - no retry logic
        response = await fetch(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
            },
            // biome-ignore lint: linter is confused here
            body: formData as any,
        });

        logCloudflare(`Edit request response status: ${response.status}`);
    } else {
        if (config.provider === "fal") {
            return callFalGPTImage(config, apiKey, safeParams, requestBody);
        }
        // Standard JSON request for generation - single attempt, no retry logic
        response = await fetch(endpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
        });
    }

    await ensureUpstreamOk(response, endpoint);

    const data = (await response.json()) as {
        data?: Array<{ b64_json?: string }>;
        usage?: AzureGPTImageUsage;
    };

    if (!data.data?.[0]?.b64_json) {
        throw new Error("Invalid response from GPT Image API");
    }

    // Convert base64 to buffer
    const imageBuffer = base64ToBuffer(data.data[0].b64_json);

    const usage = mapAzureGPTImageUsage(
        data.usage,
        config.modelName === "gpt-image-1.5",
    );

    logCloudflare("GPT Image full usage:", data.usage);
    logCloudflare(
        `GPT Image billable usage: promptText=${usage.promptTextTokens}, promptCached=${usage.promptCachedTokens}, promptImage=${usage.promptImageTokens}, completionText=${usage.completionTextTokens}, completionImage=${usage.completionImageTokens}`,
    );

    return {
        buffer: imageBuffer,
        // Return the requested format without forcing it through the JPEG converter.
        mimeType:
            outputFormat === "gif" || config.modelName === "gpt-image-2.6-flare"
                ? `image/${outputFormat}`
                : undefined,
        trackingData: {
            actualModel: safeParams.model,
            usage,
        },
    };
};

export const callGPTImage = async (
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
    model: string = "openai/gpt-image-1-mini",
): Promise<ImageGenerationResult> => {
    // Any Azure-side failure, timeouts and 5xx included, moves on to the next
    // region; only the caller's own request errors stop here. A timeout may
    // already have been billed, which is accepted to keep the request alive.
    const configs = gptImageConfigsInTurn(model);
    for (const [index, config] of configs.entries()) {
        try {
            return await callGPTImageWithEndpoint(
                prompt,
                safeParams,
                userInfo,
                config,
            );
        } catch (error) {
            logError(
                `Error calling ${config.provider} GPT Image API (${config.modelName}, ${config.region}):`,
                error,
            );
            if (
                index === configs.length - 1 ||
                !isRetryableFallbackError(error)
            ) {
                throw error;
            }
        }
    }
    throw new Error(`No GPT Image endpoint configured for ${model}`);
};

/**
 * Formats user auth info for logging.
 */
function formatAuthInfo(userInfo: AuthResult): string {
    return userInfo
        ? `tokenAuth=${userInfo.tokenAuth}, userId=${userInfo.userId || "none"}`
        : "No userInfo provided";
}

const generateImage = async (
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
): Promise<ImageGenerationResult> => {
    switch (safeParams.model) {
        case HOTSHOT_XL_MODEL:
            return callHotshotXL(prompt, safeParams);
        case "stability-ai/stable-diffusion-3.5-large":
        case "stability-ai/stable-diffusion-3.5-large:stability":
            return callStabilityImage(prompt, safeParams, "sd35");
        case "stability-ai/stable-image-core":
        case "stability-ai/stable-image-core:stability":
            return callStabilityImage(prompt, safeParams, "core");
        case "openai/gpt-image-1-mini":
        case "openai/gpt-image-1.5":
        case "openai/gpt-image-2":
        case "openai/gpt-image-2.5-flare":
        case "openai/gpt-image-2.5-sunburst":
        case "openai/gpt-image-2.6-flare":
        case "openai/gpt-image-2.6-sunburst":
        case "openai/gpt-image-2.6-flare:fal":
        case "openai/gpt-image-2.6-sunburst:fal":
        case "openai/gpt-image-1-mini:openai":
        case "openai/gpt-image-1.5:openai":
        case "openai/gpt-image-2:openai":
        case "openai/gpt-image-2.5-flare:openai":
        case "openai/gpt-image-2.5-sunburst:openai": {
            const [gptConfig] = GPTIMAGE_CONFIGS[safeParams.model];
            logError(
                `GPT Image (${gptConfig.modelName}) authentication check:`,
                formatAuthInfo(userInfo),
            );

            try {
                await requireSafePrompt(prompt, safeParams, userInfo);
                return await callGPTImage(
                    prompt,
                    safeParams,
                    userInfo,
                    safeParams.model,
                );
            } catch (error) {
                logError(
                    `GPT Image generation or safety check failed:`,
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "google/gemini-nano-banana-3":
        case "google/gemini-nano-banana-2.1":
        case "google/gemini-nano-banana-2.1:vercel":
        case "google/gemini-2.5-flash-image":
        case "google/gemini-3.1-flash-image":
        case "google/gemini-3.1-flash-lite-image":
        case "google/gemini-3-pro-image": {
            logError(
                "Nano Banana authentication check:",
                formatAuthInfo(userInfo),
            );

            try {
                if (safeParams.safe) {
                    await requireSafePrompt(prompt, safeParams, userInfo);
                }

                if (safeParams.model === "google/gemini-nano-banana-3") {
                    return callNanoBanana3ImageAPI(prompt, safeParams);
                }

                return safeParams.model ===
                    "google/gemini-nano-banana-2.1:vercel"
                    ? await callVercelGeminiImageAPI(prompt, safeParams)
                    : await callVertexAIGeminiImageAPI(prompt, safeParams);
            } catch (error) {
                logError(
                    "Vertex Gemini image generation or safety check failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "google/gemini-2.5-flash-image:openrouter:vertex-global":
        case "google/gemini-3.1-flash-image:openrouter:vertex-global":
        case "google/gemini-3.1-flash-lite-image:openrouter:vertex-global":
        case "google/gemini-3-pro-image:openrouter:ai-studio-global": {
            logError(
                "Nano Banana authentication check:",
                formatAuthInfo(userInfo),
            );

            try {
                if (safeParams.safe) {
                    await requireSafePrompt(prompt, safeParams, userInfo);
                }

                return await callOpenRouterGeminiImageAPI(prompt, safeParams);
            } catch (error) {
                logError(
                    "OpenRouter Gemini image generation or safety check failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "black-forest-labs/flux.1-kontext-pro": {
            try {
                return await callAzureFluxKontext(prompt, safeParams, userInfo);
            } catch (error) {
                logError(
                    "Azure Flux Kontext generation failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "black-forest-labs/flux.1.1-pro":
        case "black-forest-labs/flux.1.1-pro:azure:sweden": {
            try {
                return await callAzureFlux11Pro(prompt, safeParams, userInfo);
            } catch (error) {
                logError(
                    "Azure FLUX 1.1 Pro generation failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "black-forest-labs/flux.2-pro":
        case "black-forest-labs/flux.2-flex": {
            try {
                return await callAzureFlux2(prompt, safeParams, userInfo);
            } catch (error) {
                logError("Azure FLUX.2 generation failed:", error.message);
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "black-forest-labs/flux.2-max":
            return await callReplicateFallbackImage(prompt, safeParams);

        case "black-forest-labs/flux.2-max:openrouter":
            return await callOpenRouterFlux2MaxAPI(prompt, safeParams);

        case "black-forest-labs/flux-3-image":
            return await callOpenRouterFlux3API(prompt, safeParams);

        case "black-forest-labs/flux-3-1-image":
            return await callOpenRouterFlux31API(prompt, safeParams);

        case "black-forest-labs/flux-3-1-image:fal":
            return await callFalFlux31Image(prompt, safeParams);

        case "black-forest-labs/flux-3-image-klein":
            return await callFalQwenImageAPI(
                prompt,
                safeParams,
                "black-forest-labs/flux-3-image-klein",
            );

        case "microsoft/mai-image-2.7":
        case "microsoft/mai-image-2.7-flash":
        case "microsoft/mai-image-2.6-flash":
        case "microsoft/mai-image-2.6": {
            try {
                return await callAzureMaiImage(prompt, safeParams, userInfo);
            } catch (error) {
                logError("Azure MAI image generation failed:", error.message);
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "microsoft/mai-image-2.6-flash:openrouter": {
            try {
                return await callOpenRouterMaiImageAPI(
                    prompt,
                    safeParams,
                    userInfo,
                );
            } catch (error) {
                logError(
                    "OpenRouter MAI image generation failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "inferenceport-ai/lightning-image-turbo": {
            try {
                return await callInferencePortImage(
                    prompt,
                    safeParams,
                    userInfo,
                );
            } catch (error) {
                logError(
                    "InferencePort image generation failed:",
                    error.message,
                );
                await logGptImageError(prompt, safeParams, userInfo, error);
                throw error;
            }
        }

        case "bytedance/seedream-5.0-lite":
            return await callSeedream5API(prompt, safeParams);

        case "bytedance/seedream-5.0-lite:fal":
        case "black-forest-labs/flux.2-klein-4b:fal":
            return await callFalFallbackImage(prompt, safeParams);

        case "bytedance-seed/seedream-5-5:openrouter":
            return await callOpenRouterSeedream55API(prompt, safeParams);

        case "bytedance/seedream-5.0-flash":
            return await callOpenRouterSeedreamFlashAPI(prompt, safeParams);

        case "bytedance-seed/seedream-5-5":
        case "bytedance/seedream-5.0-pro":
            return await callSeedreamVercelAPI(prompt, safeParams);
        case "bytedance/seedream-5.0-pro:replicate":
            return await callSeedream5ProAPI(prompt, safeParams);

        case "bytedance/seedream-4.0":
            return await callSeedreamAPI(prompt, safeParams);

        case "bytedance/seedream-4.5":
            return await callOpenRouterSeedreamProAPI(prompt, safeParams);

        case "ideogram-ai/ideogram-vector-1":
            return await callIdeogramVectorAPI(prompt, safeParams);

        case "ideogram-ai/ideogram-v4-turbo":
            return await callIdeogramTurboAPI(prompt, safeParams);

        case "ideogram-ai/ideogram-v4-balanced":
            return await callIdeogramBalancedAPI(prompt, safeParams);

        case "ideogram-ai/ideogram-v4-quality":
            return await callIdeogramQualityAPI(prompt, safeParams);

        case "black-forest-labs/flux.2-klein-4b":
            return await callFluxKleinAPI(prompt, safeParams);

        case "krea/krea-2-medium":
            return await callKreaImageAPI(prompt, safeParams);

        case "prunaai/p-image":
            return await callPrunaImageAPI(prompt, safeParams);

        case "x-ai/grok-imagine-image":
            return await callXaiImageAPI(
                prompt,
                safeParams,
                "grok-imagine-image",
            );

        case "minimax/minimax-h3-image":
        case "minimax/minimax-h3-image-highspeed":
            return await callFalMiniMaxH3Image(prompt, safeParams);

        case "minimax/minimax-h3-image:openrouter":
        case "minimax/minimax-h3-image-highspeed:openrouter":
            return await callOpenRouterMiniMaxH3ImageAPI(prompt, safeParams);

        case "x-ai/grok-imagine-image-2.0":
            return await callXaiImageAPI(
                prompt,
                safeParams,
                "grok-imagine-image-2.0",
            );

        case "x-ai/grok-imagine-image-2.0:openrouter":
            return await callOpenRouterGrokImagineImage2API(prompt, safeParams);

        case "recraft/recraft-v4.1-pro-vector":
            return await callRecraftProVectorFalAPI(prompt, safeParams);

        case "recraft/recraft-v4.1-pro-vector:openrouter":
            return await callOpenRouterRecraftProVectorAPI(prompt, safeParams);

        case "recraft/recraft-v4.1-vector":
            return await callOpenRouterRecraftVectorAPI(prompt, safeParams);

        case "quiverai/arrow-2":
            return await callArrowSVGAPI(prompt, safeParams);

        case "recraft/recraft-v4.1-flash":
            return await callRecraftFlashFalAPI(prompt, safeParams);

        case "recraft/recraft-v4.1-flash:openrouter":
            return await callOpenRouterRecraftFlashAPI(prompt, safeParams);

        case "prunaai/p-image-edit":
            return await callPrunaImageEditAPI(prompt, safeParams);

        case "alibaba/wan-2.7-image":
            return await callAlibabaImage(prompt, safeParams, "wan2.7-image");

        case "alibaba/wan-2.7-image:replicate":
            return await callWanImageAPI(prompt, safeParams, false);

        case "alibaba/wan-2.7-image-pro":
            return await callWanImageAPI(prompt, safeParams, true);

        case "qwen/qwen-image":
            return await callQwenImageAPI(prompt, safeParams);

        case "qwen/qwen-image-2.1":
            return await callFalQwenImageAPI(
                prompt,
                safeParams,
                "qwen/qwen-image-2.1",
            );

        case "qwen/qwen-image-3":
            return await callAlibabaImage(
                prompt,
                safeParams,
                "qwen-image-3.0-pro",
            );

        case "qwen/qwen-image-2.1-turbo":
            return await callAlibabaImage(
                prompt,
                safeParams,
                "qwen-image-2.1-turbo",
            );

        case "qwen/qwen-image-2.1-pro":
            return await callAlibabaImage(
                prompt,
                safeParams,
                "qwen-image-2.1-pro",
            );

        case "qwen/qwen-image-3:openrouter":
            return await callOpenRouterQwenImage3API(prompt, safeParams);

        case "qwen/qwen-image-2.1-pro:openrouter":
            return await callOpenRouterQwenImage21ProAPI(prompt, safeParams);

        case "black-forest-labs/flux.1-kontext-pro:replicate":
        case "black-forest-labs/flux.1.1-pro:replicate":
        case "black-forest-labs/flux.2-pro:replicate":
        case "prunaai/p-image:replicate":
        case "prunaai/p-image-edit:replicate":
        case "krea/krea-2-medium:replicate":
            return await callReplicateFallbackImage(prompt, safeParams);

        case "lykon/dreamshaper-8-lcm":
            // pool key stays "sana" — see VALID_TYPES in availableServers.ts
            return await callSelfHostedServer(prompt, safeParams, "sana");

        case "black-forest-labs/flux.1-schnell":
            return await callSelfHostedServer(prompt, safeParams, "flux");

        case "black-forest-labs/flux.1-schnell:deepinfra":
            return await callFluxSchnellDeepInfraAPI(prompt, safeParams);

        case "tongyi-mai/z-image-turbo:fal":
            return await callZImageFalAPI(prompt, safeParams);

        default:
            // Z-Image Turbo is the only model that reaches the default branch
            // (the model enum is closed and every other model is dispatched above)
            return await callSelfHostedServer(prompt, safeParams);
    }
};

// GPT Image logging functions have been moved to utils/gptImageLogger.js

// Output images can end up public (shared links, app galleries), so their EXIF
// leaves out the caller's input media URLs.
export const prepareMetadata = (
    prompt: string,
    originalPrompt: string,
    safeParams: ImageParams,
) => {
    const {
        image: _image,
        reference_images: _referenceImages,
        reference_videos: _referenceVideos,
        reference_audios: _referenceAudios,
        ...params
    } = safeParams;
    return { prompt, originalPrompt, ...params };
};

/**
 * Processes the image buffer with format conversion and metadata
 * @param {Buffer} buffer - The raw image buffer
 * @param {Object} metadataObj - Metadata to embed in the image
 * @param {Object} resultMetadata - Generation result fields to embed
 * @returns {Promise<Buffer>} - The processed image buffer
 */
const processImageBuffer = async (
    buffer: Buffer,
    metadataObj: object,
    resultMetadata: object,
): Promise<Buffer> => {
    const processedBuffer = await convertToJpeg(buffer);
    return await writeExifMetadata(
        processedBuffer,
        metadataObj,
        resultMetadata,
    );
};

/**
 * Creates and returns images with metadata.
 * @param {string} prompt - The prompt for image generation.
 * @param {Object} safeParams - Parameters for image generation.
 * @param {string} originalPrompt - The original prompt before any transformations.
 * @param {Object} userInfo - User authentication info for safety logging.
 * @returns {Promise<ImageGenerationResult>}
 */
export async function createAndReturnImageCached(
    prompt: string,
    safeParams: ImageParams,
    originalPrompt: string,
    userInfo: AuthResult,
    images: ImagesBinding | undefined,
): Promise<ImageGenerationResult> {
    try {
        // Generate the image using the appropriate model
        const result = await generateImage(prompt, safeParams, userInfo);

        if (
            safeParams.output_format === "png" &&
            (safeParams.model === "black-forest-labs/flux.1-schnell" ||
                safeParams.model ===
                    "black-forest-labs/flux.1-schnell:deepinfra")
        ) {
            const buffer =
                detectImageMimeType(result.buffer) === "image/png"
                    ? result.buffer
                    : await transformImage(
                          result.buffer,
                          { format: "image/png" },
                          images,
                      );
            if (detectImageMimeType(buffer) !== "image/png") {
                throw new UpstreamError(502, {
                    message: "FLUX PNG encoding failed",
                });
            }
            return { ...result, buffer, mimeType: "image/png" };
        }

        // Prepare metadata
        const { buffer: _buffer, ...resultMetadata } = result;
        const metadataObj = prepareMetadata(prompt, originalPrompt, safeParams);

        const resultFormat = result.mimeType ?? detectMimeType(result.buffer);
        const preserveFlareFormat =
            safeParams.model.startsWith("openai/gpt-image-2.6-flare") &&
            ["image/webp", "image/png"].includes(resultFormat);
        const processedBuffer =
            result.mimeType === "image/svg+xml" ||
            (safeParams.output_format === "gif" &&
                resultFormat === "image/gif") ||
            preserveFlareFormat ||
            result.mimeType === "image/gif" ||
            (safeParams.transparent &&
                detectMimeType(result.buffer) === "image/png")
                ? result.buffer
                : await processImageBuffer(
                      result.buffer,
                      metadataObj,
                      resultMetadata,
                  );

        return {
            buffer: processedBuffer,
            // Let the response handler detect the format after post-processing.
            mimeType:
                processedBuffer === result.buffer ? result.mimeType : undefined,
            trackingData: result.trackingData,
        };
    } catch (error) {
        logError("Error in createAndReturnImageCached:", error);
        throw error;
    }
}
