import { UpstreamError } from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import type { Usage } from "@shared/registry/registry.ts";
import debug from "debug";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestByRatio } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    base64ToBuffer,
    downloadImageAsBase64,
} from "../utils/imageDownload.ts";
import { writeExifMetadata } from "../writeExifMetadata.ts";

const log = debug("pollinations:vertex-gemini-image:ops");
const logError = debug("pollinations:vertex-gemini-image:error");

const VERTEX_ASPECT_RATIOS = [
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

type VertexGeminiImageConfig = {
    model: string;
    generator: string;
    resolution: "none" | "tiered" | "tiered-2K" | "1K";
    reasoning: boolean;
    sampling?: boolean;
    cachedInput?: boolean;
    transparentOutput?: boolean;
};

const VERTEX_GEMINI_IMAGE_CONFIGS = {
    "google/gemini-nano-banana-2.1": {
        model: "gemini-nano-banana-2.1",
        generator: "Vertex AI Gemini Nano Banana 2.1",
        resolution: "tiered-2K",
        reasoning: false,
        sampling: false,
        cachedInput: true,
    },
    "google/gemini-2.5-flash-image": {
        model: "gemini-2.5-flash-image",
        generator: "Vertex AI Gemini 2.5 Flash Image",
        resolution: "none",
        reasoning: false,
    },
    "google/gemini-3.1-flash-image": {
        model: "gemini-3.1-flash-image",
        generator: "Vertex AI Gemini 3.1 Flash Image",
        resolution: "tiered",
        reasoning: true,
        cachedInput: true,
    },
    "google/gemini-3.1-flash-lite-image": {
        model: "gemini-3.1-flash-lite-image",
        generator: "Vertex AI Gemini 3.1 Flash-Lite Image",
        resolution: "1K",
        reasoning: true,
        cachedInput: true,
    },
    "google/gemini-3-pro-image": {
        model: "gemini-3-pro-image",
        generator: "Vertex AI Gemini 3 Pro Image",
        resolution: "tiered",
        reasoning: false,
        cachedInput: true,
    },
} as const satisfies Record<string, VertexGeminiImageConfig>;

const NANO_BANANA_3_CONFIG = {
    model: "gemini-nano-banana-3",
    generator: "Gemini API Nano Banana 3",
    resolution: "tiered",
    reasoning: false,
    sampling: false,
    cachedInput: true,
    transparentOutput: true,
} as const satisfies VertexGeminiImageConfig;

/** Request settings of every Google image model, whichever route serves it. */
export type GeminiImageModel =
    | keyof typeof VERTEX_GEMINI_IMAGE_CONFIGS
    | "google/gemini-nano-banana-3";
export const GEMINI_IMAGE_CONFIGS: Record<
    GeminiImageModel,
    VertexGeminiImageConfig
> = {
    ...VERTEX_GEMINI_IMAGE_CONFIGS,
    "google/gemini-nano-banana-3": NANO_BANANA_3_CONFIG,
};

/** Gemini's thinking level for the request, or undefined for the model default. */
export function geminiThinkingLevel(
    config: VertexGeminiImageConfig,
    params: ImageParams,
): "minimal" | "high" | undefined {
    if (!config.reasoning || params.reasoning === "balanced") return undefined;
    return params.reasoning === "fast" ? "minimal" : "high";
}

type VertexModality = "TEXT" | "IMAGE" | "AUDIO" | "VIDEO";

export type VertexGeminiImageUsage = {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
    cacheTokensDetails?: Array<{
        modality?: VertexModality;
        tokenCount?: number;
    }>;
    promptTokensDetails?: Array<{
        modality?: VertexModality;
        tokenCount?: number;
    }>;
    candidatesTokensDetails?: Array<{
        modality?: VertexModality;
        tokenCount?: number;
    }>;
};

type VertexResponse = {
    promptFeedback?: { blockReason?: string };
    candidates?: Array<{
        content?: {
            parts?: Array<{
                text?: string;
                thought?: boolean;
                inlineData?: { mimeType?: string; data?: string };
            }>;
        };
        finishReason?: string;
        safetyRatings?: Array<{
            blocked?: boolean;
            category?: string;
            probability?: string;
        }>;
    }>;
    usageMetadata?: VertexGeminiImageUsage;
};

const PROMPT_USAGE_KEYS: Partial<Record<VertexModality, keyof Usage>> = {
    TEXT: "promptTextTokens",
    IMAGE: "promptImageTokens",
};

const COMPLETION_USAGE_KEYS: Partial<Record<VertexModality, keyof Usage>> = {
    TEXT: "completionTextTokens",
    IMAGE: "completionImageTokens",
};

function isTokenCount(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

function invalidVertexUsage(usage: VertexGeminiImageUsage | undefined): never {
    logError("Vertex returned invalid image billing usage");
    throw UpstreamError.fromProvider(502, {
        diagnostic: "gemini_invalid_usage",
        message: "Vertex AI returned invalid image billing usage metadata",
        requestUrl: new URL("https://aiplatform.googleapis.com"),
        responseBody: JSON.stringify(usage),
    });
}

function addUsage(usage: Usage, key: keyof Usage, amount: number) {
    if (amount > 0) usage[key] = (usage[key] ?? 0) + amount;
}

function mapModalityDetails(
    mapped: Usage,
    details: NonNullable<VertexGeminiImageUsage["promptTokensDetails"]>,
    keys: Partial<Record<VertexModality, keyof Usage>>,
    providerUsage: VertexGeminiImageUsage,
): number {
    let total = 0;
    for (const detail of details) {
        const key = detail.modality && keys[detail.modality];
        if (!key || !isTokenCount(detail.tokenCount)) {
            invalidVertexUsage(providerUsage);
        }
        addUsage(mapped, key, detail.tokenCount);
        total += detail.tokenCount;
    }
    return total;
}

export function mapVertexGeminiImageUsage(
    usage: VertexGeminiImageUsage | undefined,
    cachedInput = false,
    hasTextOutput = false,
): Usage {
    if (
        !usage ||
        !isTokenCount(usage.promptTokenCount) ||
        !isTokenCount(usage.candidatesTokenCount) ||
        !isTokenCount(usage.totalTokenCount) ||
        (usage.thoughtsTokenCount !== undefined &&
            !isTokenCount(usage.thoughtsTokenCount)) ||
        !usage.promptTokensDetails?.length ||
        !usage.candidatesTokensDetails?.length
    ) {
        invalidVertexUsage(usage);
    }

    const mapped: Usage = {};
    const promptTokens = mapModalityDetails(
        mapped,
        usage.promptTokensDetails,
        PROMPT_USAGE_KEYS,
        usage,
    );
    // AI Studio can leave TEXT out of the details when the answer has text
    // parts; candidatesTokenCount still counts it. Without text parts a gap
    // stays invalid, since it could be an unlisted image.
    const candidateDetails =
        !hasTextOutput ||
        usage.candidatesTokensDetails.some(
            (detail) => detail.modality === "TEXT",
        )
            ? usage.candidatesTokensDetails
            : [
                  ...usage.candidatesTokensDetails,
                  {
                      modality: "TEXT" as const,
                      tokenCount:
                          usage.candidatesTokenCount -
                          usage.candidatesTokensDetails.reduce(
                              (sum, detail) => sum + (detail.tokenCount ?? NaN),
                              0,
                          ),
                  },
              ];
    const candidateTokens = mapModalityDetails(
        mapped,
        candidateDetails,
        COMPLETION_USAGE_KEYS,
        usage,
    );
    const thoughtsTokens = usage.thoughtsTokenCount ?? 0;
    addUsage(mapped, "completionReasoningTokens", thoughtsTokens);

    if (
        promptTokens !== usage.promptTokenCount ||
        candidateTokens !== usage.candidatesTokenCount ||
        !mapped.completionImageTokens ||
        promptTokens + candidateTokens + thoughtsTokens !==
            usage.totalTokenCount
    ) {
        invalidVertexUsage(usage);
    }

    if (cachedInput) {
        const cached = usage.cachedContentTokenCount ?? 0;
        const details: Usage = {};
        const cachedTotal = mapModalityDetails(
            details,
            usage.cacheTokensDetails ?? [],
            PROMPT_USAGE_KEYS,
            usage,
        );
        if (!isTokenCount(cached) || cachedTotal !== cached)
            invalidVertexUsage(usage);
        for (const key of ["promptTextTokens", "promptImageTokens"] as const) {
            const remaining = (mapped[key] ?? 0) - (details[key] ?? 0);
            if (remaining < 0) invalidVertexUsage(usage);
            if (remaining > 0) mapped[key] = remaining;
            else delete mapped[key];
        }
        addUsage(mapped, "promptCachedTokens", cached);
    }

    return mapped;
}

type GeminiImageConfig = {
    aspectRatio: string;
    imageSize?: "1K" | "2K" | "4K";
    background?: "TRANSPARENT";
    imageOutputOptions?: { mimeType: "image/png" };
};

export function geminiImageConfig(
    params: ImageParams,
    resolution: VertexGeminiImageConfig["resolution"],
    transparentOutput = false,
): GeminiImageConfig {
    const aspectRatio = closestByRatio(
        params.width,
        params.height,
        VERTEX_ASPECT_RATIOS,
    ).label;
    let imageConfig: GeminiImageConfig;
    if (resolution === "none") {
        imageConfig = { aspectRatio };
    } else if (resolution === "1K") {
        imageConfig = { aspectRatio, imageSize: "1K" };
    } else {
        const pixels = params.width * params.height;
        const tiers = [
            { name: "1K" as const, pixels: 1024 * 1024 },
            { name: "2K" as const, pixels: 1920 * 1080 },
            { name: "4K" as const, pixels: 3840 * 2160 },
        ];
        const imageSize = tiers.reduce((closest, tier) =>
            Math.abs(tier.pixels - pixels) < Math.abs(closest.pixels - pixels)
                ? tier
                : closest,
        ).name;
        if (resolution === "tiered-2K" && imageSize === "4K") {
            throw UpstreamError.fromProvider(400, {
                message:
                    "Nano Banana 2.1 supports output up to 2K on this route",
            });
        }
        imageConfig = { aspectRatio, imageSize };
    }
    if (transparentOutput) {
        if (params.transparent) imageConfig.background = "TRANSPARENT";
        if (params.transparent || params.output_format === "png") {
            imageConfig.imageOutputOptions = { mimeType: "image/png" };
        }
    }
    return imageConfig;
}

export function assertGeminiPngOutput(
    buffer: Uint8Array,
    params: ImageParams,
    transparentOutput = false,
): void {
    if (
        !transparentOutput ||
        !(params.transparent || params.output_format === "png") ||
        detectImageMimeType(buffer) === "image/png"
    ) {
        return;
    }
    throw UpstreamError.fromProvider(502, {
        message: "Gemini returned non-PNG output for a PNG request",
    });
}

// Gemini and the OpenAI-compatible gateway expose different finish reasons.
// Unknown values may contain user content. Only return literal labels.
export function geminiMissingImageDiagnostic(reason: unknown) {
    switch (reason) {
        case "STOP":
        case "stop":
            return "gemini_stop_without_image";
        case "MAX_TOKENS":
        case "length":
            return "gemini_max_tokens";
        case "NO_IMAGE":
            return "gemini_no_image";
        case "IMAGE_OTHER":
            return "gemini_image_other";
        case "RECITATION":
        case "IMAGE_RECITATION":
            return "gemini_recitation";
        case "SAFETY":
        case "IMAGE_SAFETY":
            return "gemini_safety";
        case "BLOCKLIST":
        case "SPII":
        case "PROHIBITED_CONTENT":
        case "IMAGE_PROHIBITED_CONTENT":
            return "gemini_prohibited_content";
        case "content_filter":
            return "gemini_content_filter";
        default:
            return "gemini_missing_image_unknown";
    }
}

function noImageError(
    response: VertexResponse,
    endpoint: string,
): UpstreamError {
    const candidate = response.candidates?.[0];
    const finishReason =
        typeof candidate?.finishReason === "string"
            ? candidate.finishReason.toUpperCase()
            : undefined;
    const explanation = candidate?.content?.parts
        ?.filter((part) => !part.thought)
        .map((part) => part.text)
        .filter((text): text is string => Boolean(text))
        .join("\n");
    const hasBlockedSafetyRating =
        candidate?.safetyRatings?.some((rating) => rating.blocked) ?? false;
    const blocked = candidate?.safetyRatings
        ?.filter((rating) => rating.blocked)
        .map((rating) => rating.category)
        .filter(Boolean)
        .join(", ");
    const contentRejection =
        hasBlockedSafetyRating ||
        [
            "SAFETY",
            "PROHIBITED_CONTENT",
            "SPII",
            "BLOCKLIST",
            "IMAGE_SAFETY",
            "IMAGE_PROHIBITED_CONTENT",
        ].includes(finishReason ?? "");

    return UpstreamError.fromProvider(contentRejection ? 400 : 502, {
        diagnostic: response.promptFeedback?.blockReason
            ? "gemini_prompt_blocked"
            : hasBlockedSafetyRating
              ? "gemini_safety"
              : geminiMissingImageDiagnostic(finishReason),
        requestUrl: new URL(endpoint),
        message:
            explanation ||
            blocked ||
            finishReason ||
            "Google returned no image",
        responseBody: JSON.stringify(response),
        ...(contentRejection && {
            errorCode: "content_policy_violation",
        }),
    });
}

export async function callVertexAIGeminiImageAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const config: VertexGeminiImageConfig | undefined =
        VERTEX_GEMINI_IMAGE_CONFIGS[
            params.model as keyof typeof VERTEX_GEMINI_IMAGE_CONFIGS
        ];
    if (!config) {
        throw UpstreamError.fromProvider(400, {
            message: `Unsupported Vertex Gemini image model: ${params.model}`,
        });
    }

    const projectId = getImageEnv("GOOGLE_PROJECT_ID");
    if (!projectId) {
        throw UpstreamError.fromProvider(500, {
            message: "GOOGLE_PROJECT_ID environment variable is required",
        });
    }
    const accessToken = await googleCloudAuth.getAccessToken();
    if (!accessToken) {
        throw UpstreamError.fromProvider(500, {
            message: "Failed to get Google Cloud access token",
        });
    }

    const endpoint = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/google/models/${config.model}:generateContent`;
    return callGoogleGeminiImageAPI(prompt, params, config, endpoint, {
        Authorization: `Bearer ${accessToken}`,
    });
}

export async function callNanoBanana3ImageAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const apiKey = getImageEnv("GEMINI_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "GEMINI_API_KEY environment variable is required",
        });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${NANO_BANANA_3_CONFIG.model}:generateContent`;
    return callGoogleGeminiImageAPI(
        prompt,
        params,
        NANO_BANANA_3_CONFIG,
        endpoint,
        { "x-goog-api-key": apiKey },
    );
}

async function callGoogleGeminiImageAPI(
    prompt: string,
    params: ImageParams,
    config: VertexGeminiImageConfig,
    endpoint: string,
    headers: Record<string, string>,
): Promise<ImageGenerationResult> {
    const imageConfig = geminiImageConfig(
        params,
        config.resolution,
        config.transparentOutput,
    );
    const parts: Array<{
        text?: string;
        inlineData?: { mimeType: string; data: string };
    }> = [{ text: prompt }];
    for (const image of params.image) {
        const downloaded = await downloadImageAsBase64(image);
        parts.push({
            inlineData: {
                mimeType: downloaded.mimeType,
                data: downloaded.base64,
            },
        });
    }

    const thinkingLevel = geminiThinkingLevel(config, params);
    const thinkingConfig = thinkingLevel
        ? { thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() } }
        : {};
    const requestBody = {
        contents: [{ role: "user", parts }],
        generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            ...(config.sampling !== false && {
                temperature: 0.7,
                topP: 0.9,
                seed: params.seed,
            }),
            imageConfig,
            ...thinkingConfig,
        },
        safetySettings: [
            "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_DANGEROUS_CONTENT",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            "HARM_CATEGORY_HARASSMENT",
        ].map((category) => ({
            category,
            threshold: params.safe
                ? "BLOCK_MEDIUM_AND_ABOVE"
                : "BLOCK_ONLY_HIGH",
        })),
    };

    const response = await fetchUpstream(endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        errorLabel: "Google Gemini image generation request failed",
    });
    const data = (await response.json()) as VertexResponse;
    const candidate = data.candidates?.[0];
    const imagePart = candidate?.content?.parts?.find(
        (part) => !part.thought && part.inlineData?.data,
    )?.inlineData;
    if (!imagePart?.data) throw noImageError(data, endpoint);

    const usage = mapVertexGeminiImageUsage(
        data.usageMetadata,
        config.cachedInput,
        candidate?.content?.parts?.some((part) => !part.thought && part.text),
    );
    const imageBuffer = base64ToBuffer(imagePart.data);
    assertGeminiPngOutput(imageBuffer, params, config.transparentOutput);
    let finalImageBuffer = imageBuffer;
    try {
        finalImageBuffer = await writeExifMetadata(
            imageBuffer,
            {
                prompt,
                model: params.model,
                width: params.width,
                height: params.height,
            },
            { generator: config.generator, usage },
        );
    } catch {
        logError("Failed to add Gemini image EXIF metadata");
    }

    log("Google Gemini image generation complete", {
        actualModel: params.model,
        referenceImages: params.image.length,
    });
    return {
        buffer: finalImageBuffer,
        trackingData: { actualModel: params.model, usage },
    };
}
