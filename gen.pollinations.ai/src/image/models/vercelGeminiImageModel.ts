import { UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { base64ToBuffer, toDataUri } from "../utils/imageDownload.ts";
import {
    assertGeminiPngOutput,
    GEMINI_IMAGE_CONFIGS,
    type GeminiImageModel,
    geminiImageConfig,
    geminiMissingImageDiagnostic,
    geminiThinkingLevel,
    mapVertexGeminiImageUsage,
    type VertexGeminiImageUsage,
} from "./vertexAIGeminiImageModel.ts";

const ENDPOINT = "https://ai-gateway.vercel.sh/v1/chat/completions";

/**
 * Vercel routes for Google image models. Each pins the Google backend its
 * model's primary route does not use: AI Studio behind Vertex primaries,
 * Vertex behind Nano Banana 3's AI Studio primary.
 */
const ROUTES = {
    "google/gemini-nano-banana-2.1:vercel": {
        model: "google/gemini-nano-banana-2.1",
        backend: "google",
    },
    "google/gemini-nano-banana-3:vercel": {
        model: "google/gemini-nano-banana-3",
        backend: "vertex",
    },
    "google/gemini-2.5-flash-image:vercel": {
        model: "google/gemini-2.5-flash-image",
        backend: "google",
    },
    "google/gemini-3.1-flash-image:vercel": {
        model: "google/gemini-3.1-flash-image",
        backend: "google",
    },
    "google/gemini-3.1-flash-lite-image:vercel": {
        model: "google/gemini-3.1-flash-lite-image",
        backend: "google",
    },
    "google/gemini-3-pro-image:vercel": {
        model: "google/gemini-3-pro-image",
        backend: "google",
    },
} as const satisfies Record<
    string,
    { model: GeminiImageModel; backend: "google" | "vertex" }
>;

export function isVercelGeminiImageRoute(
    model: string,
): model is keyof typeof ROUTES {
    return model in ROUTES;
}

type GoogleMetadata = {
    usageMetadata?: VertexGeminiImageUsage;
    outputTokensByModality?: { image?: number };
};

type VercelImageResponse = {
    choices?: Array<{
        finish_reason?: string;
        message?: {
            images?: Array<{ image_url?: { url?: string } }>;
            provider_metadata?: { google?: GoogleMetadata };
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
    };
};

function invalidUsage(): never {
    throw UpstreamError.fromProvider(502, {
        diagnostic: "gemini_invalid_usage",
        message: "Vercel returned invalid image billing usage metadata",
    });
}

const isCount = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 0;

/** Usage from Google's own usageMetadata, which the AI Studio backend returns. */
function usageFromMetadata(
    google: VertexGeminiImageUsage,
    reported: NonNullable<VercelImageResponse["usage"]>,
    cachedInput: boolean,
): Usage {
    if (
        reported.prompt_tokens !== google.promptTokenCount ||
        reported.total_tokens !== google.totalTokenCount ||
        reported.completion_tokens !==
            (google.candidatesTokenCount ?? NaN) +
                (google.thoughtsTokenCount ?? 0)
    ) {
        invalidUsage();
    }
    // The gateway's standard image_tokens is zero. Google's details carry
    // image usage, but can omit text; candidatesTokenCount includes it.
    const details = [...(google.candidatesTokensDetails ?? [])];
    if (!details.some((detail) => detail.modality === "TEXT")) {
        details.push({
            modality: "TEXT",
            tokenCount:
                (google.candidatesTokenCount ?? NaN) -
                details.reduce(
                    (sum, detail) => sum + (detail.tokenCount ?? NaN),
                    0,
                ),
        });
    }
    return mapVertexGeminiImageUsage(
        { ...google, candidatesTokensDetails: details },
        cachedInput,
    );
}

/**
 * Usage from the gateway's totals and output image count, which is all the
 * Vertex backend returns. Input is not split by modality; every Google image
 * model prices text and image input the same, so it is billed as text.
 */
function usageFromTotals(
    reported: NonNullable<VercelImageResponse["usage"]>,
    imageTokens: number | undefined,
    cachedInput: boolean,
): Usage {
    const prompt = reported.prompt_tokens;
    const completion = reported.completion_tokens;
    const cached = cachedInput
        ? (reported.prompt_tokens_details?.cached_tokens ?? 0)
        : 0;
    const reasoning = reported.completion_tokens_details?.reasoning_tokens ?? 0;
    if (
        !isCount(prompt) ||
        !isCount(completion) ||
        !isCount(imageTokens) ||
        imageTokens === 0 ||
        !isCount(cached) ||
        !isCount(reasoning) ||
        reported.total_tokens !== prompt + completion ||
        cached > prompt ||
        imageTokens + reasoning > completion
    ) {
        invalidUsage();
    }
    const usage: Usage = {
        promptTextTokens: prompt - cached,
        promptCachedTokens: cached,
        completionImageTokens: imageTokens,
        completionReasoningTokens: reasoning,
        completionTextTokens: completion - imageTokens - reasoning,
    };
    return Object.fromEntries(
        Object.entries(usage).filter(([, amount]) => amount > 0),
    ) as Usage;
}

function mapUsage(
    google: GoogleMetadata | undefined,
    reported: VercelImageResponse["usage"],
    cachedInput: boolean,
): Usage {
    if (
        typeof reported?.cost !== "number" ||
        !Number.isFinite(reported.cost) ||
        reported.cost < 0
    ) {
        invalidUsage();
    }
    return google?.usageMetadata
        ? usageFromMetadata(google.usageMetadata, reported, cachedInput)
        : usageFromTotals(
              reported,
              google?.outputTokensByModality?.image,
              cachedInput,
          );
}

export async function callVercelGeminiImageAPI(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    if (!isVercelGeminiImageRoute(params.model)) {
        throw UpstreamError.fromProvider(400, {
            message: `Unsupported Vercel Gemini image route: ${params.model}`,
        });
    }
    const route = ROUTES[params.model];
    const config = GEMINI_IMAGE_CONFIGS[route.model];
    const imageConfig = geminiImageConfig(
        params,
        config.resolution,
        config.transparentOutput,
    );
    const thinkingLevel = geminiThinkingLevel(config, params);
    const apiKey = getImageEnv("AI_GATEWAY_API_KEY");
    if (!apiKey)
        throw new Error("AI_GATEWAY_API_KEY environment variable is required");
    const content: Array<unknown> = [{ type: "text", text: prompt }];
    for (const image of params.image) {
        content.push({
            type: "image_url",
            image_url: { url: await toDataUri(image) },
        });
    }
    const response = await fetchUpstream(ENDPOINT, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: route.model,
            messages: [{ role: "user", content }],
            modalities: ["text", "image"],
            ...(config.sampling !== false && {
                temperature: 0.7,
                top_p: 0.9,
                seed: params.seed,
            }),
            providerOptions: {
                gateway: { only: [route.backend] },
                // The gateway reads Gemini options under `google` on both backends.
                google: {
                    imageConfig,
                    ...(thinkingLevel && { thinkingConfig: { thinkingLevel } }),
                },
            },
        }),
    });
    try {
        const data = (await response.json()) as VercelImageResponse;
        const choice = data.choices?.[0];
        const image = choice?.message?.images?.[0]?.image_url?.url;
        if (!image?.startsWith("data:image/")) {
            throw UpstreamError.fromProvider(
                choice?.finish_reason === "content_filter" ? 400 : 502,
                {
                    message: "Vercel Google returned no image",
                    diagnostic: geminiMissingImageDiagnostic(
                        choice?.finish_reason,
                    ),
                    ...(choice?.finish_reason === "content_filter" && {
                        errorCode: "content_policy_violation",
                    }),
                },
            );
        }
        const imageBuffer = base64ToBuffer(image);
        assertGeminiPngOutput(imageBuffer, params, config.transparentOutput);
        const usage = mapUsage(
            choice?.message?.provider_metadata?.google,
            data.usage,
            config.cachedInput ?? false,
        );
        return {
            buffer: imageBuffer,
            trackingData: {
                actualModel: params.model,
                usage,
                providerBilling: {
                    units: data.usage?.cost as number,
                    unitCost: 1,
                },
            },
        };
    } catch (error) {
        const upstream = error instanceof UpstreamError ? error : undefined;
        throw UpstreamError.fromProvider(
            upstream?.upstreamStatus ?? upstream?.status ?? 502,
            {
                message:
                    error instanceof Error
                        ? error.message.replace("Vertex AI", "Vercel Google")
                        : "Invalid Vercel image response",
                requestUrl: new URL(ENDPOINT),
                diagnostic: upstream?.diagnostic,
                errorCode: upstream?.errorCode,
                cause: error,
            },
        );
    }
}
