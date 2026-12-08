import { UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import debug from "debug";
import type {
    AuthResult,
    ImageGenerationResult,
} from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import {
    closestAspectRatio,
    closestByRatio,
    closestRatioLogSpace,
} from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    base64ToBuffer,
    detectMimeType,
    downloadUserImage,
    readImageDimensions,
    toDataUri,
} from "../utils/imageDownload.ts";
import { writeExifMetadata } from "../writeExifMetadata.ts";
import { checkMaiInputs } from "./azureMaiImageModel.ts";
import { resolveQwenImage3Size } from "./falQwenImageModel.ts";

import { resolveSeedreamGatewayRatio } from "./seedreamReplicateModel.ts";

const logOps = debug("pollinations:openrouter-image:ops");
const logError = debug("pollinations:openrouter-image:error");

const OPENROUTER_IMAGE_URL = "https://openrouter.ai/api/v1/images";
const GROK_IMAGINE_IMAGE_2_MODEL = "x-ai/grok-imagine-image-2.0";
const RECRAFT_VECTOR_MODEL = "recraft/recraft-v4.1-vector";
const RECRAFT_PRO_VECTOR_MODEL = "recraft/recraft-v4.1-pro-vector";
const RECRAFT_FLASH_MODEL = "recraft/recraft-v4.1-flash";
// Docs show PNG, but the live endpoint returned WebP (2026-09-23).
// Both Recraft V4.1 models accept these (and "auto"); 3:2 is rejected.
const RECRAFT_ASPECT_RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16"] as const;
const FLUX2_MAX_MODEL = "black-forest-labs/flux.2-max";
const FLUX3_MODEL = "black-forest-labs/flux-3-image";
const FLUX31_MODEL = "black-forest-labs/flux-3-1-image";
export const FLUX3_ASPECT_RATIOS = [
    "21:9",
    "2:1",
    "16:9",
    "3:2",
    "7:5",
    "4:3",
    "5:4",
    "1:1",
    "4:5",
    "3:4",
    "5:7",
    "2:3",
    "9:16",
    "1:2",
    "9:21",
] as const;
const SEEDREAM_PRO_MODEL = "bytedance-seed/seedream-4.5";
const QWEN_IMAGE_3_PRO_MODEL = "qwen/qwen-image-3-pro";
const SEEDREAM_FLASH_MODEL = "bytedance-seed/seedream-5-0-flash";
const SVG_MEDIA_TYPE = "image/svg+xml";
const SEEDREAM_PRO_ASPECT_RATIOS = [
    "1:1",
    "4:3",
    "3:4",
    "16:9",
    "9:16",
    "3:2",
    "2:3",
    "21:9",
] as const;
type SeedreamProAspectRatio = (typeof SEEDREAM_PRO_ASPECT_RATIOS)[number];
// Seed rejects normalized 2K landscape/portrait dimensions below 3,686,400px.
// These are its canonical 2K presets and preserve the previous route's output
// ratios without silently promoting every non-square request to 4K.
const SEEDREAM_PRO_2K_SIZES: Record<SeedreamProAspectRatio, string> = {
    "1:1": "2048x2048",
    "4:3": "2304x1728",
    "3:4": "1728x2304",
    "16:9": "2560x1440",
    "9:16": "1440x2560",
    "3:2": "2496x1664",
    "2:3": "1664x2496",
    "21:9": "3024x1296",
};
type GeminiImageConfig = {
    upstreamModel: string;
    provider: string;
    generator: string;
    resolution: "none" | "tiered" | "1K";
    reasoning: boolean;
};
const GEMINI_IMAGE_CONFIGS = {
    "google/gemini-2.5-flash-image:openrouter:vertex-global": {
        upstreamModel: "google/gemini-2.5-flash-image",
        provider: "google-vertex/global",
        generator: "Vertex AI Gemini 2.5 Flash Image",
        resolution: "none",
        reasoning: false,
    },
    "google/gemini-3.1-flash-image:openrouter:vertex-global": {
        upstreamModel: "google/gemini-3.1-flash-image",
        provider: "google-vertex/global",
        generator: "Vertex AI Gemini 3.1 Flash Image",
        resolution: "tiered",
        reasoning: true,
    },
    "google/gemini-3.1-flash-lite-image:openrouter:vertex-global": {
        upstreamModel: "google/gemini-3.1-flash-lite-image",
        provider: "google-vertex/global",
        generator: "Vertex AI Gemini 3.1 Flash-Lite Image",
        resolution: "1K",
        reasoning: true,
    },
    "google/gemini-3-pro-image:openrouter:ai-studio-global": {
        upstreamModel: "google/gemini-3-pro-image",
        provider: "google-ai-studio/global",
        generator: "Google AI Studio Gemini 3 Pro Image",
        resolution: "tiered",
        reasoning: false,
    },
} as const satisfies Record<string, GeminiImageConfig>;
const GEMINI_ASPECT_RATIOS = [
    { ratio: 1, label: "1:1" },
    { ratio: 16 / 9, label: "16:9" },
    { ratio: 9 / 16, label: "9:16" },
    { ratio: 4 / 3, label: "4:3" },
    { ratio: 3 / 4, label: "3:4" },
    { ratio: 3 / 2, label: "3:2" },
    { ratio: 2 / 3, label: "2:3" },
    { ratio: 21 / 9, label: "21:9" },
    { ratio: 4 / 5, label: "4:5" },
    { ratio: 5 / 4, label: "5:4" },
] as const;

interface OpenRouterImageResponse {
    data?: Array<{ b64_json?: string; media_type?: string }>;
    usage?: OpenRouterImageUsage;
    error?:
        | string
        | {
              message?: string;
              type?: string;
              metadata?: { error_type?: string };
          };
    message?: string;
}

interface OpenRouterImageUsage {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number | null;
    is_byok?: boolean;
    prompt_tokens_details?: {
        image_tokens?: number;
    };
    completion_tokens_details?: {
        reasoning_tokens?: number;
        image_tokens?: number;
    };
}

function requireOpenRouterImageApiKey(): string {
    const apiKey = getImageEnv("OPENROUTER_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "OPENROUTER_API_KEY environment variable is required",
        });
    }
    return apiKey;
}

async function postOpenRouterImage(
    apiKey: string,
    requestBody: Record<string, unknown>,
    errorLabel: string,
): Promise<OpenRouterImageResponse> {
    const response = await fetchUpstream(OPENROUTER_IMAGE_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        errorLabel,
    });
    return (await response.json()) as OpenRouterImageResponse;
}

function isTokenCount(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

function invalidOpenRouterImageUsage(
    usage: OpenRouterImageUsage | undefined,
    // OpenRouter already billed the delivered image; the settle mirrors the
    // success path's usage so tracking still charges the caller.
    billedUsage?: Usage,
): never {
    logError(
        "OpenRouter returned invalid image billing usage:",
        JSON.stringify(usage),
    );
    throw UpstreamError.fromProvider(502, {
        message: "OpenRouter returned invalid image billing usage",
        responseBody: JSON.stringify(usage),
        requestUrl: new URL(OPENROUTER_IMAGE_URL),
        ...(billedUsage ? { billedUsage } : {}),
    });
}

function addUsage(usage: Usage, key: keyof Usage, amount: number) {
    if (amount > 0) usage[key] = amount;
}

function buildOpenRouterNoImageError(
    data: OpenRouterImageResponse,
): UpstreamError {
    const providerMessage =
        typeof data.error === "string"
            ? data.error
            : data.error?.message || data.message;
    const errorType =
        typeof data.error === "object"
            ? data.error.metadata?.error_type || data.error.type
            : undefined;
    const errorText = `${errorType ?? ""} ${providerMessage ?? ""}`;
    const isContentRejection =
        /content.?policy|prohibited|refusal|refused|safety/i.test(errorText);

    return UpstreamError.fromProvider(isContentRejection ? 400 : 502, {
        message:
            providerMessage ||
            (isContentRejection
                ? "Image generation rejected by content policy"
                : "OpenRouter image API returned no image"),
        responseBody: JSON.stringify(data),
        requestUrl: new URL(OPENROUTER_IMAGE_URL),
    });
}

export function mapOpenRouterGeminiImageUsage(
    usage: OpenRouterImageUsage | undefined,
): Usage {
    if (
        !usage ||
        !isTokenCount(usage.prompt_tokens) ||
        !isTokenCount(usage.completion_tokens) ||
        !isTokenCount(usage.total_tokens) ||
        !isTokenCount(usage.completion_tokens_details?.image_tokens)
    ) {
        invalidOpenRouterImageUsage(usage);
    }

    const promptTokens = usage.prompt_tokens;
    const promptImageTokens = usage.prompt_tokens_details?.image_tokens ?? 0;
    if (!isTokenCount(promptImageTokens) || promptImageTokens > promptTokens) {
        invalidOpenRouterImageUsage(usage);
    }

    const completionTokens = usage.completion_tokens;
    const completionImageTokens = usage.completion_tokens_details.image_tokens;
    const completionReasoningTokens =
        usage.completion_tokens_details.reasoning_tokens ?? 0;
    const completionTextTokens =
        completionTokens - completionImageTokens - completionReasoningTokens;
    if (
        !isTokenCount(completionReasoningTokens) ||
        completionTextTokens < 0 ||
        usage.total_tokens !== promptTokens + completionTokens
    ) {
        invalidOpenRouterImageUsage(usage);
    }

    const mapped: Usage = {};
    addUsage(mapped, "promptImageTokens", promptImageTokens);
    // The dedicated OpenRouter image API currently returns combined
    // prompt_tokens without an input-image split. Gemini prices text and image
    // input identically, so assigning the unsplit remainder to text preserves
    // exact billing while retaining image tokens if OpenRouter adds the field.
    addUsage(mapped, "promptTextTokens", promptTokens - promptImageTokens);
    addUsage(mapped, "completionTextTokens", completionTextTokens);
    addUsage(mapped, "completionReasoningTokens", completionReasoningTokens);
    addUsage(mapped, "completionImageTokens", completionImageTokens);
    return mapped;
}

function resolveGeminiImageResolution(
    config: GeminiImageConfig,
    safeParams: ImageParams,
): "1K" | "2K" | "4K" | undefined {
    if (config.resolution === "none") return undefined;
    if (config.resolution === "1K") return "1K";

    const totalPixels = safeParams.width * safeParams.height;
    const tiers = [
        { name: "1K" as const, pixels: 1024 * 1024 },
        { name: "2K" as const, pixels: 1920 * 1080 },
        { name: "4K" as const, pixels: 3840 * 2160 },
    ];
    const resolution = tiers.reduce((closest, tier) =>
        Math.abs(tier.pixels - totalPixels) <
        Math.abs(closest.pixels - totalPixels)
            ? tier
            : closest,
    ).name;
    return resolution;
}

function resolveGeminiReasoningEffort(
    config: GeminiImageConfig,
    safeParams: ImageParams,
): "low" | "high" | undefined {
    if (!config.reasoning || safeParams.reasoning === "balanced") {
        return undefined;
    }
    return safeParams.reasoning === "fast" ? "low" : "high";
}

function resolveSeedreamProAspectRatio(
    safeParams: ImageParams,
    referenceDimensions?: { width: number; height: number },
): SeedreamProAspectRatio | "auto" {
    const requested = safeParams.aspectRatio;
    if (!requested) {
        if (referenceDimensions) {
            return closestRatioLogSpace(
                referenceDimensions.width,
                referenceDimensions.height,
                SEEDREAM_PRO_ASPECT_RATIOS,
            );
        }
        return closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            SEEDREAM_PRO_ASPECT_RATIOS,
        );
    }
    if (requested === "adaptive") {
        if (!referenceDimensions) return "auto";
        return closestRatioLogSpace(
            referenceDimensions.width,
            referenceDimensions.height,
            SEEDREAM_PRO_ASPECT_RATIOS,
        );
    }
    if (
        requested === "9:21" ||
        !(SEEDREAM_PRO_ASPECT_RATIOS as readonly string[]).includes(requested)
    ) {
        throw UpstreamError.fromProvider(400, {
            message: `aspectRatio "${requested}" is not supported by Seedream 4.5. Supported: auto, ${SEEDREAM_PRO_ASPECT_RATIOS.join(", ")}.`,
        });
    }
    return requested as SeedreamProAspectRatio;
}

export async function callOpenRouterSeedreamProAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();

    const downloadedImages = await Promise.all(
        safeParams.image.map((image) => downloadUserImage(image)),
    );
    const firstImage = downloadedImages[0];
    // OpenRouter's "auto" currently defaults to square instead of matching a
    // reference image, so derive the first reference's ratio as the old route did.
    const referenceDimensions = firstImage
        ? (readImageDimensions(firstImage.buffer, firstImage.mimeType) ??
          undefined)
        : undefined;
    const inputReferences = downloadedImages.map((downloaded) => ({
        type: "image_url",
        image_url: {
            url: `data:${downloaded.mimeType};base64,${downloaded.buffer.toString("base64")}`,
        },
    }));

    const aspectRatio = resolveSeedreamProAspectRatio(
        safeParams,
        referenceDimensions,
    );
    const use4K = Math.max(safeParams.width, safeParams.height) > 2048;
    const requestBody: Record<string, unknown> = {
        model: SEEDREAM_PRO_MODEL,
        prompt,
        n: 1,
        ...(use4K
            ? { resolution: "4K", aspect_ratio: aspectRatio }
            : aspectRatio === "auto"
              ? { resolution: "2K", aspect_ratio: "auto" }
              : { size: SEEDREAM_PRO_2K_SIZES[aspectRatio] }),
        provider: {
            only: ["seed"],
            allow_fallbacks: false,
        },
    };
    if (inputReferences.length > 0) {
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter Seedream image generation request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const providerCost = data.usage?.cost;
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        invalidOpenRouterImageUsage(data.usage);
    }

    logOps("Seedream 4.5 Pro generation complete", {
        referenceImages: safeParams.image.length,
        providerCost,
    });

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: "bytedance/seedream-4.5",
            // The 4K tier (and OpenRouter's per-resolution repricing) only
            // exists in the gateway receipt, so settle from it fail-closed
            // like the seedream-5.0-flash route instead of the flat 2K-era
            // sheet rate.
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage: {
                completionImageTokens: 1,
                totalTokenCount: 1,
            },
        },
    };
}

async function callOpenRouterSeedreamImageAPI(
    prompt: string,
    safeParams: ImageParams,
    upstreamModel: string,
    actualModel: string,
): Promise<ImageGenerationResult> {
    const is55 = upstreamModel === "bytedance-seed/seedream-5-5";
    const apiKey = requireOpenRouterImageApiKey();
    const downloadedImages = await Promise.all(
        safeParams.image.map((image) => downloadUserImage(image)),
    );
    const inputReferences = downloadedImages.map((downloaded) => ({
        type: "image_url",
        image_url: {
            url: `data:${downloaded.mimeType};base64,${downloaded.buffer.toString("base64")}`,
        },
    }));
    const requestBody: Record<string, unknown> = {
        model: upstreamModel,
        prompt,
        n: 1,
        seed: safeParams.seed,
        resolution: safeParams.resolution === "2k" ? "2K" : "1K",
        aspect_ratio: resolveSeedreamGatewayRatio(safeParams, is55),
        provider: {
            only: ["seed"],
            allow_fallbacks: false,
        },
    };
    if (inputReferences.length > 0) {
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter Seedream image request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const providerCost = data.usage?.cost;
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        // The image is in hand, so OpenRouter billed the generation.
        invalidOpenRouterImageUsage(data.usage, { completionImageTokens: 1 });
    }

    logOps("Seedream image generation complete", {
        referenceImages: inputReferences.length,
        providerCost,
    });

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel,
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage: {
                ...(is55 &&
                    inputReferences.length > 0 && {
                        promptImageTokens: inputReferences.length,
                    }),
                completionImageTokens: 1,
            },
        },
    };
}

export function callOpenRouterSeedreamFlashAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterSeedreamImageAPI(
        prompt,
        safeParams,
        SEEDREAM_FLASH_MODEL,
        "bytedance/seedream-5.0-flash",
    );
}

export function callOpenRouterSeedream55API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterSeedreamImageAPI(
        prompt,
        safeParams,
        "bytedance-seed/seedream-5-5",
        "bytedance-seed/seedream-5-5:openrouter",
    );
}

type OpenRouterAlibabaQwenRoute = {
    model: string;
    actualModel: string;
    size: (params: ImageParams) => string;
    /** Whether reference images are metered on top of OpenRouter's cost. */
    meterReferences: boolean;
};

const QWEN_IMAGE_3_ROUTE: OpenRouterAlibabaQwenRoute = {
    model: QWEN_IMAGE_3_PRO_MODEL,
    actualModel: "qwen/qwen-image-3:openrouter",
    size: (params) => {
        const { width, height } = resolveQwenImage3Size(params);
        return `${width}x${height}`;
    },
    meterReferences: true,
};

const QWEN_IMAGE_2_1_PRO_ROUTE: OpenRouterAlibabaQwenRoute = {
    model: "qwen/qwen-image-2.1-pro",
    actualModel: "qwen/qwen-image-2.1-pro:openrouter",
    size: (params) => `${params.width}x${params.height}`,
    // OpenRouter's cost already covers the references.
    meterReferences: false,
};

/** Alibaba-pinned Qwen image models through OpenRouter, billed at its reported cost. */
async function callOpenRouterAlibabaQwenImage(
    prompt: string,
    safeParams: ImageParams,
    route: OpenRouterAlibabaQwenRoute,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    const references = await Promise.all(safeParams.image.map(toDataUri));
    const requestBody: Record<string, unknown> = {
        model: route.model,
        prompt,
        n: 1,
        seed: safeParams.seed,
        size: route.size(safeParams),
        provider: { only: ["alibaba"], allow_fallbacks: false },
    };
    if (references.length > 0) {
        requestBody.input_references = references.map((url) => ({
            type: "image_url",
            image_url: { url },
        }));
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter Qwen Image 3 request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }
    const providerCost = data.usage?.cost;
    if (typeof providerCost !== "number" || !(providerCost > 0)) {
        invalidOpenRouterImageUsage(data.usage, {
            ...(route.meterReferences && references.length > 0
                ? { promptImageTokens: references.length }
                : {}),
            completionImageTokens: 1,
        });
    }

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: route.actualModel,
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage: {
                ...(route.meterReferences && references.length > 0
                    ? { promptImageTokens: references.length }
                    : {}),
                completionImageTokens: 1,
            },
        },
    };
}

/**
 * Qwen Image 3 Pro through OpenRouter's Alibaba endpoint: the same
 * qwen-image-3.0-pro checkpoint as the DashScope primary, with up to 3
 * references. OpenRouter prices the size it is sent, so the primary's size
 * resolver keeps both routes on the same price tier.
 */
export function callOpenRouterQwenImage3API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterAlibabaQwenImage(
        prompt,
        safeParams,
        QWEN_IMAGE_3_ROUTE,
    );
}

/** Qwen Image 2.1 Pro through OpenRouter's Alibaba endpoint, with up to 4 references. */
export function callOpenRouterQwenImage21ProAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterAlibabaQwenImage(
        prompt,
        safeParams,
        QWEN_IMAGE_2_1_PRO_ROUTE,
    );
}

export async function callOpenRouterMiniMaxH3ImageAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    const references = await Promise.all(safeParams.image.map(toDataUri));
    const requestBody: Record<string, unknown> = {
        model: safeParams.model.split(":")[0],
        prompt,
        n: 1,
        seed: safeParams.seed,
        resolution: (safeParams.resolution ?? "1k").toUpperCase(),
        provider: { only: ["minimax"], allow_fallbacks: false },
    };
    if (safeParams.aspectRatio !== "adaptive") {
        requestBody.aspect_ratio =
            safeParams.aspectRatio ??
            closestRatioLogSpace(safeParams.width, safeParams.height, [
                "1:1",
                "1:2",
                "1:3",
                "2:1",
                "2:3",
                "3:1",
                "3:2",
                "4:3",
                "3:4",
                "16:9",
                "9:16",
                "21:9",
            ]);
    }
    if (references.length > 0) {
        requestBody.input_references = references.map((url) => ({
            type: "image_url",
            image_url: { url },
        }));
    }
    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter MiniMax H3 Image request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) throw buildOpenRouterNoImageError(data);
    const providerCost = data.usage?.cost;
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        invalidOpenRouterImageUsage(data.usage);
    }
    const promptTotal = data.usage?.prompt_tokens;
    const promptImage = data.usage?.prompt_tokens_details?.image_tokens;
    const completionImage = data.usage?.completion_tokens_details?.image_tokens;
    const completionTotal = data.usage?.completion_tokens;
    const usage: Usage = {
        // On edits, some receipts combine text and reference tokens without a split.
        ...(isTokenCount(promptTotal) &&
        (!references.length || isTokenCount(promptImage))
            ? {
                  promptTextTokens: Math.max(
                      0,
                      promptTotal -
                          (isTokenCount(promptImage) ? promptImage : 0),
                  ),
              }
            : {}),
        ...(isTokenCount(promptImage)
            ? { promptImageTokens: promptImage }
            : {}),
        ...(isTokenCount(completionImage)
            ? { completionImageTokens: completionImage }
            : isTokenCount(completionTotal)
              ? { completionImageTokens: completionTotal }
              : {}),
    };
    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: safeParams.model,
            usage,
            providerBilling: { units: providerCost, unitCost: 1.055 },
        },
    };
}

export async function callOpenRouterGrokImagineImage2API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    const inputReferences = safeParams.image.map((url) => ({
        type: "image_url",
        image_url: { url },
    }));
    const requestBody: Record<string, unknown> = {
        model: GROK_IMAGINE_IMAGE_2_MODEL,
        prompt,
        n: 1,
        resolution: safeParams.resolution === "2k" ? "2K" : "1K",
        quality: safeParams.quality,
        provider: {
            only: ["xai"],
            allow_fallbacks: false,
        },
    };

    const aspectRatio = closestAspectRatio(safeParams.width, safeParams.height);
    if (aspectRatio) requestBody.aspect_ratio = aspectRatio;
    if (inputReferences.length > 0) {
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter Grok Imagine Image 2.0 request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const providerCost = data.usage?.cost;
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        invalidOpenRouterImageUsage(data.usage);
    }

    logOps("Grok Imagine Image 2.0 generation complete", {
        referenceImages: inputReferences.length,
        providerCost,
    });

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: safeParams.model,
            // Settle from the gateway receipt fail-closed like the sibling
            // OpenRouter image routes so xAI repricing cannot outrun the
            // flat sheet rate.
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage: {
                ...(inputReferences.length > 0
                    ? { promptImageTokens: inputReferences.length }
                    : {}),
                completionImageTokens: 1,
            },
        },
    };
}

/** FLUX.2 Max reference-image usage: fractional megapixels, mirroring the success path. */
function flux2MaxReferenceUsage(
    downloadedImages: { buffer: Buffer; mimeType: string }[],
): Usage {
    const usage: Usage = {};
    addUsage(
        usage,
        "promptImageTokens",
        downloadedImages.reduce((megapixels, { buffer, mimeType }) => {
            const input = readImageDimensions(buffer, mimeType);
            return input
                ? megapixels + (input.width * input.height) / 1_000_000
                : megapixels;
        }, 0),
    );
    return usage;
}

/** FLUX.2 Max output usage: delivered megapixels, requested bounds as fallback. */
function flux2MaxOutputUsage(
    safeParams: ImageParams,
    delivered: Buffer,
): number {
    const output = readImageDimensions(delivered, detectMimeType(delivered));
    return (
        (output
            ? output.width * output.height
            : safeParams.width * safeParams.height) / 1_000_000
    );
}

export async function callOpenRouterFlux2MaxAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    // BFL does not follow redirects, so a raw reference URL 400s whenever the
    // host serves one (e.g. picsum.photos). Download and inline as a data
    // URI instead, matching callOpenRouterSeedreamProAPI.
    const downloadedImages = await Promise.all(
        safeParams.image.map((image) => downloadUserImage(image)),
    );
    const inputReferences = downloadedImages.map((downloaded) => ({
        type: "image_url",
        image_url: {
            url: `data:${downloaded.mimeType};base64,${downloaded.buffer.toString("base64")}`,
        },
    }));
    const requestBody: Record<string, unknown> = {
        model: FLUX2_MAX_MODEL,
        prompt,
        n: 1,
        seed: safeParams.seed,
        provider: {
            only: ["black-forest-labs/us-3"],
            allow_fallbacks: false,
        },
    };

    const aspectRatio = closestAspectRatio(safeParams.width, safeParams.height);
    if (aspectRatio) requestBody.aspect_ratio = aspectRatio;
    if (inputReferences.length > 0) {
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter FLUX.2 Max request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const providerCost = data.usage?.cost;
    if (typeof providerCost !== "number" || !(providerCost > 0)) {
        invalidOpenRouterImageUsage(data.usage, {
            // Reference megapixels are charged like on the Replicate primary;
            // OpenRouter delivered the image, so bill the delivered output
            // megapixels (requested bounds when the buffer is unreadable).
            ...flux2MaxReferenceUsage(downloadedImages),
            completionImageTokens: flux2MaxOutputUsage(
                safeParams,
                base64ToBuffer(encodedImage),
            ),
        });
    }
    // OpenRouter only takes an aspect ratio and picks the pixels itself, so the
    // caller is charged for the image it returns, not the size it requested.
    const buffer = base64ToBuffer(encodedImage);
    const output = readImageDimensions(buffer, detectMimeType(buffer));
    if (!output) {
        throw UpstreamError.fromProvider(502, {
            message: "OpenRouter FLUX.2 Max returned an image of unknown size",
            billedUsage: {
                ...flux2MaxReferenceUsage(downloadedImages),
                completionImageTokens:
                    (safeParams.width * safeParams.height) / 1_000_000,
            },
        });
    }
    // Reference megapixels are charged like on the Replicate primary.
    const usage: Usage = {};
    addUsage(
        usage,
        "promptImageTokens",
        downloadedImages.reduce((megapixels, { buffer, mimeType }) => {
            const input = readImageDimensions(buffer, mimeType);
            return input
                ? megapixels + (input.width * input.height) / 1_000_000
                : megapixels;
        }, 0),
    );
    usage.completionImageTokens = (output.width * output.height) / 1_000_000;

    logOps("FLUX.2 Max generation complete", {
        referenceImages: inputReferences.length,
        providerCost,
        output,
    });

    return {
        buffer,
        trackingData: {
            actualModel: "black-forest-labs/flux.2-max:openrouter",
            // Our cost is OpenRouter's reported charge plus its 5.5%
            // credit-purchase fee (#14895), not BFL's tiered megapixel formula.
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage,
        },
    };
}

async function callOpenRouterFlux3Family(
    prompt: string,
    safeParams: ImageParams,
    config: { model: string; resolution: string; quality?: "low" | "high" },
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    // BFL does not follow redirects, so inline references as data URIs.
    const downloadedImages = await Promise.all(
        safeParams.image.map((image) => downloadUserImage(image)),
    );
    const inputReferences = downloadedImages.map((downloaded) => ({
        type: "image_url",
        image_url: {
            url: `data:${downloaded.mimeType};base64,${downloaded.buffer.toString("base64")}`,
        },
    }));
    const requestBody: Record<string, unknown> = {
        model: config.model,
        prompt,
        n: 1,
        resolution: config.resolution,
        ...(config.quality ? { quality: config.quality } : {}),
        aspect_ratio:
            safeParams.aspectRatio === "adaptive"
                ? "auto"
                : (safeParams.aspectRatio ??
                  closestRatioLogSpace(
                      safeParams.width,
                      safeParams.height,
                      FLUX3_ASPECT_RATIOS,
                  )),
        provider: {
            only: ["black-forest-labs"],
            allow_fallbacks: false,
        },
    };
    if (inputReferences.length > 0) {
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter FLUX.3 Image request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const providerCost = data.usage?.cost;
    if (
        typeof providerCost !== "number" ||
        !Number.isFinite(providerCost) ||
        providerCost <= 0
    ) {
        invalidOpenRouterImageUsage(data.usage, { completionImageTokens: 1 });
    }

    logOps("FLUX.3 Image generation complete", {
        referenceImages: inputReferences.length,
        providerCost,
    });

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: config.model,
            // Our cost is OpenRouter's reported charge plus its 5.5%
            // credit-purchase fee, so the launch discount ending needs no
            // code change.
            providerBilling: { units: providerCost, unitCost: 1.055 },
            usage: { completionImageTokens: 1 },
        },
    };
}

export function callOpenRouterFlux3API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterFlux3Family(prompt, safeParams, {
        model: FLUX3_MODEL,
        resolution: safeParams.resolution === "2k" ? "2K" : "1K",
    });
}

// FLUX 3.1 Image Fast: quality "low" matches the Fast price table.
export function callOpenRouterFlux31API(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterFlux3Family(prompt, safeParams, {
        model: FLUX31_MODEL,
        resolution: (safeParams.resolution ?? "1k").toUpperCase(),
        quality: "low",
    });
}

export async function callOpenRouterGeminiImageAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const config: GeminiImageConfig | undefined =
        GEMINI_IMAGE_CONFIGS[
            safeParams.model as keyof typeof GEMINI_IMAGE_CONFIGS
        ];
    if (!config) {
        throw UpstreamError.fromProvider(400, {
            message: `Unsupported OpenRouter Gemini image model: ${safeParams.model}`,
        });
    }
    const apiKey = requireOpenRouterImageApiKey();

    const requestBody: Record<string, unknown> = {
        model: config.upstreamModel,
        prompt,
        n: 1,
        aspect_ratio: closestByRatio(
            safeParams.width,
            safeParams.height,
            GEMINI_ASPECT_RATIOS,
        ).label,
        seed: safeParams.seed,
        provider: {
            only: [config.provider],
            allow_fallbacks: false,
        },
    };
    const resolution = resolveGeminiImageResolution(config, safeParams);
    if (resolution) requestBody.resolution = resolution;
    const reasoningEffort = resolveGeminiReasoningEffort(config, safeParams);
    if (reasoningEffort) requestBody.reasoning_effort = reasoningEffort;

    if (safeParams.image.length > 0) {
        const inputReferences = [];
        for (const image of safeParams.image) {
            inputReferences.push({
                type: "image_url",
                image_url: { url: await toDataUri(image) },
            });
        }
        requestBody.input_references = inputReferences;
    }

    const data = await postOpenRouterImage(
        apiKey,
        requestBody,
        "OpenRouter Gemini image generation request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }
    let usage: Usage;
    try {
        usage = mapOpenRouterGeminiImageUsage(data.usage);
    } catch (error) {
        // The image was delivered, so OpenRouter billed the generation;
        // settle the readable legs of the reported usage.
        if (!(error instanceof UpstreamError)) throw error;
        const reported = data.usage;
        const settle: Usage = {};
        if (isTokenCount(reported?.prompt_tokens) && reported.prompt_tokens > 0)
            settle.promptTextTokens = reported.prompt_tokens;
        if (
            isTokenCount(reported?.completion_tokens) &&
            reported.completion_tokens > 0
        )
            settle.completionTextTokens = reported.completion_tokens;
        throw Object.assign(
            error,
            Object.keys(settle).length ? { billedUsage: settle } : {},
        );
    }
    const imageBuffer = base64ToBuffer(encodedImage);

    let finalImageBuffer = imageBuffer;
    try {
        finalImageBuffer = await writeExifMetadata(
            imageBuffer,
            {
                prompt,
                model: safeParams.model,
                width: safeParams.width,
                height: safeParams.height,
            },
            {
                generator: config.generator,
                usage,
            },
        );
    } catch (error) {
        logError("Failed to add Gemini image EXIF metadata:", error);
    }

    logOps("Gemini image generation complete", {
        actualModel: safeParams.model,
        referenceImages: safeParams.image.length,
        providerCost: data.usage?.cost,
    });

    return {
        buffer: finalImageBuffer,
        trackingData: {
            actualModel: safeParams.model,
            usage,
        },
    };
}

// A requested ratio goes through as-is (Recraft rejects unsupported ones and
// lists the accepted values); width/height snap to a ratio Recraft accepts.
function resolveRecraftAspectRatio(safeParams: ImageParams): string {
    const requested = safeParams.aspectRatio;
    if (requested === "adaptive") return "auto";
    return (
        requested ??
        closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            RECRAFT_ASPECT_RATIOS,
        )
    );
}

/** MAI Image fallback on OpenRouter's Azure endpoint (`<model>:openrouter`). */
export async function callOpenRouterMaiImageAPI(
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    // Same Content Safety checks as the Azure route.
    const references = (await checkMaiInputs(prompt, safeParams, userInfo)).map(
        ({ buffer, mimeType }) =>
            `data:${mimeType};base64,${buffer.toString("base64")}`,
    );
    const data = await postOpenRouterImage(
        apiKey,
        {
            model: safeParams.model.replace(/:openrouter$/, ""),
            prompt,
            n: 1,
            // Like Azure, edits follow the first reference's shape.
            ...(references.length > 0
                ? {
                      input_references: references.map((url) => ({
                          type: "image_url",
                          image_url: { url },
                      })),
                  }
                : { size: `${safeParams.width}x${safeParams.height}` }),
            provider: { only: ["azure"], allow_fallbacks: false },
        },
        "OpenRouter MAI Image request failed",
    );
    const encodedImage = data.data?.[0]?.b64_json;
    if (!encodedImage) {
        throw buildOpenRouterNoImageError(data);
    }

    const usage = data.usage;
    const completionImageTokens =
        usage?.completion_tokens_details?.image_tokens;
    if (
        !isTokenCount(usage?.prompt_tokens) ||
        !isTokenCount(completionImageTokens) ||
        completionImageTokens === 0
    ) {
        // The image was delivered, so OpenRouter billed the generation;
        // settle every readable leg of the reported usage.
        const settle: Usage = {};
        if (isTokenCount(usage?.prompt_tokens) && usage.prompt_tokens > 0)
            settle[
                references.length > 0 ? "promptImageTokens" : "promptTextTokens"
            ] = usage.prompt_tokens;
        if (isTokenCount(completionImageTokens) && completionImageTokens > 0)
            settle.completionImageTokens = completionImageTokens;
        invalidOpenRouterImageUsage(
            usage,
            Object.keys(settle).length ? settle : undefined,
        );
    }
    logOps("MAI Image generation complete", {
        references: references.length,
        providerCost: usage.cost,
    });

    return {
        buffer: base64ToBuffer(encodedImage),
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                // OpenRouter reports one prompt count. With references it bills
                // all of it at the image-input rate (probe, 2026-10-24).
                [references.length > 0
                    ? "promptImageTokens"
                    : "promptTextTokens"]: usage.prompt_tokens,
                completionImageTokens,
            },
        },
    };
}

export async function callOpenRouterRecraftFlashAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    const aspectRatio = resolveRecraftAspectRatio(safeParams);
    const data = await postOpenRouterImage(
        apiKey,
        {
            model: RECRAFT_FLASH_MODEL,
            prompt,
            n: 1,
            aspect_ratio: aspectRatio,
            provider: {
                only: ["recraft"],
                allow_fallbacks: false,
            },
        },
        "OpenRouter Recraft Flash request failed",
    );
    const generatedImage = data.data?.[0];
    if (!generatedImage?.b64_json) {
        throw buildOpenRouterNoImageError(data);
    }
    logOps("Recraft Flash generation complete", {
        aspectRatio,
        providerCost: data.usage?.cost,
    });

    return {
        buffer: base64ToBuffer(generatedImage.b64_json),
        trackingData: {
            actualModel: safeParams.model,
            // OpenRouter bills this endpoint a fixed $0.007 per output image.
            usage: { completionImageTokens: 1 },
        },
    };
}

export async function callOpenRouterRecraftVectorAPI(
    prompt: string,
    safeParams: ImageParams,
    upstreamModel = RECRAFT_VECTOR_MODEL,
): Promise<ImageGenerationResult> {
    const apiKey = requireOpenRouterImageApiKey();
    const referenceImage = safeParams.image?.[0];
    const requestBody: Record<string, unknown> = {
        model: upstreamModel,
        prompt,
        n: 1,
        aspect_ratio: resolveRecraftAspectRatio(safeParams),
        provider: {
            only: ["recraft"],
            allow_fallbacks: false,
        },
    };

    if (referenceImage) {
        requestBody.input_references = [
            {
                type: "image_url",
                image_url: { url: referenceImage },
            },
        ];
    }

    let data: OpenRouterImageResponse;
    try {
        data = await postOpenRouterImage(
            apiKey,
            requestBody,
            "OpenRouter vector generation request failed",
        );
    } catch (error) {
        if (error instanceof UpstreamError && error.upstreamStatus === 429) {
            throw new UpstreamError(429, {
                ...error,
                message:
                    "Recraft vector generation is at capacity. Please retry shortly.",
                requestUrl: new URL(OPENROUTER_IMAGE_URL),
                upstreamStatus: 429,
                cause: error,
            });
        }
        throw error;
    }
    const generatedImage = data.data?.[0];
    if (!generatedImage?.b64_json) {
        throw UpstreamError.fromProvider(502, {
            message: "OpenRouter image API returned no vector",
            responseBody: JSON.stringify(data),
            requestUrl: new URL(OPENROUTER_IMAGE_URL),
        });
    }
    if (generatedImage.media_type !== SVG_MEDIA_TYPE) {
        throw UpstreamError.fromProvider(502, {
            message: `OpenRouter image API returned unsupported media type: ${generatedImage.media_type || "missing"}`,
            responseBody: JSON.stringify(data),
            requestUrl: new URL(OPENROUTER_IMAGE_URL),
            // The vector was delivered, so OpenRouter billed the fixed
            // per-image fee.
            billedUsage: { completionImageTokens: 1 },
        });
    }

    logOps("Recraft vector generation complete", {
        edit: Boolean(referenceImage),
        providerUsage: data.usage,
    });

    return {
        buffer: base64ToBuffer(generatedImage.b64_json),
        mimeType: SVG_MEDIA_TYPE,
        trackingData: {
            actualModel: safeParams.model,
            // Each Recraft vector model bills a fixed rate per SVG.
            usage: { completionImageTokens: 1 },
        },
    };
}

export async function callOpenRouterRecraftProVectorAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    return callOpenRouterRecraftVectorAPI(
        prompt,
        safeParams,
        RECRAFT_PRO_VECTOR_MODEL,
    );
}
