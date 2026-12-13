import { collectUpstreamHeaders, UpstreamError } from "@shared/error.ts";
import debug from "debug";
import type {
    AuthResult,
    ImageGenerationResult,
} from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sanitizeString } from "../util.ts";
import {
    analyzeImageSafety,
    requireSafePrompt,
} from "../utils/azureContentSafety.ts";
import { logGptImageError } from "../utils/gptImageLogger.ts";
import { base64ToBuffer, downloadUserImage } from "../utils/imageDownload.ts";

const logCloudflare = debug("pollinations:cloudflare");

const INFERENCEPORT_BASE_URL = "https://api.inferenceport.ai/v1/images";
const INFERENCEPORT_UPSTREAM_MODEL = "lightning-image-turbo";
const INFERENCEPORT_TITLE = "Lightning Image Turbo";
const INFERENCEPORT_IMAGE_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

async function readBoundedErrorBody(
    response: Response,
): Promise<string | undefined> {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < MAX_ERROR_BODY_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            const remaining = MAX_ERROR_BODY_BYTES - total;
            chunks.push(
                value.byteLength > remaining
                    ? value.subarray(0, remaining)
                    : value,
            );
            total += Math.min(value.byteLength, remaining);
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
}

type InferencePortResponse = {
    data?: Array<{ b64_json?: string; url?: string }>;
    usage?: { image_count?: number; payg_credits_charged?: number };
};

async function downloadAndSafetyCheck(
    imageUrl: string,
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
): Promise<{ buffer: Buffer; mimeType: string }> {
    const { buffer, mimeType } = await downloadUserImage(imageUrl);
    const imageSafetyResult = await analyzeImageSafety(buffer);
    if (!imageSafetyResult.safe) {
        const error = UpstreamError.fromProvider(400, {
            message: `Input image contains unsafe content: ${imageSafetyResult.formattedViolations}`,
        });
        await logGptImageError(
            prompt,
            safeParams,
            userInfo,
            error,
            imageSafetyResult,
        );
        throw error;
    }
    return { buffer, mimeType };
}

export async function callInferencePortImage(
    prompt: string,
    safeParams: ImageParams,
    userInfo: AuthResult,
): Promise<ImageGenerationResult> {
    // Lightning Image Turbo only outputs 1024x1024; other sizes are ignored.
    const apiKey = getImageEnv("INFERENCEPORT_API_KEY");
    if (!apiKey) {
        throw new Error(
            "INFERENCEPORT_API_KEY not found in environment variables",
        );
    }

    await requireSafePrompt(prompt, safeParams, userInfo);

    const endpoint = `${INFERENCEPORT_BASE_URL}/generations`;
    const imageUrls: string[] = [];
    for (const imageUrl of safeParams.image) {
        const { buffer, mimeType } = await downloadAndSafetyCheck(
            imageUrl,
            prompt,
            safeParams,
            userInfo,
        );
        imageUrls.push(`data:${mimeType};base64,${buffer.toString("base64")}`);
    }
    logCloudflare(`Calling InferencePort ${INFERENCEPORT_TITLE}`);
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model: INFERENCEPORT_UPSTREAM_MODEL,
            prompt: sanitizeString(prompt),
            n: 1,
            ...(imageUrls.length ? { image_urls: imageUrls } : {}),
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(INFERENCEPORT_IMAGE_TIMEOUT_MS),
    }).catch((cause: unknown) => {
        throw new UpstreamError(502, {
            message: `InferencePort ${INFERENCEPORT_TITLE} request failed`,
            requestUrl: new URL(endpoint),
            cause,
        });
    });

    if (!response.ok) {
        let responseBody: string | undefined;
        try {
            responseBody = await readBoundedErrorBody(response);
        } catch {}
        throw UpstreamError.fromProvider(response.status, {
            message: `InferencePort ${INFERENCEPORT_TITLE} returned ${response.status}`,
            requestUrl: new URL(endpoint),
            upstreamStatus: response.status,
            responseBody,
            upstreamHeaders: collectUpstreamHeaders(response.headers),
        });
    }

    const data = (await response.json()) as InferencePortResponse;
    const encodedImage = data.data?.[0]?.b64_json;
    const imageUrl = data.data?.[0]?.url;
    const responseSummary = JSON.stringify({
        responseKeys: Object.keys(data).sort(),
        dataCount: Array.isArray(data.data) ? data.data.length : undefined,
    });

    let buffer: Buffer;
    if (encodedImage) {
        buffer = base64ToBuffer(encodedImage);
    } else if (imageUrl) {
        buffer = (await downloadUserImage(imageUrl)).buffer;
    } else {
        throw new UpstreamError(502, {
            message: `InferencePort ${INFERENCEPORT_TITLE} returned no image`,
            requestUrl: new URL(endpoint),
            upstreamStatus: response.status,
            responseBody: responseSummary,
            upstreamHeaders: collectUpstreamHeaders(response.headers),
        });
    }

    const imageCount = data.usage?.image_count;
    if (!Number.isInteger(imageCount) || !imageCount || imageCount < 0) {
        throw new UpstreamError(502, {
            message: "InferencePort returned no valid image usage",
            requestUrl: new URL(endpoint),
            upstreamStatus: response.status,
        });
    }
    // payg_credits_charged is the total for these images, not an extra fee.
    return {
        buffer,
        trackingData: {
            actualModel: safeParams.model,
            usage: {
                completionImageTokens: imageCount,
                totalTokenCount: imageCount,
            },
        },
    };
}
