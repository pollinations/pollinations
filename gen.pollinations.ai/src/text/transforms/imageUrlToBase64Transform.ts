import type { ModelDefinition } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import debug from "debug";
import { fetchUserImage, MAX_IMAGE_SIZE, UserImageError } from "@/userImage.ts";
import { arrayBufferToBase64 } from "@/util.ts";
import type {
    ChatMessage,
    TransformOptions,
    TransformResult,
} from "../types.js";

const log = debug("pollinations:transforms:imageUrl");

/** Cap for models that don't declare how many images they accept. */
const DEFAULT_MAX_IMAGES = 8;

/**
 * The model's advertised image limit, which the request already passed, so
 * conversion never rejects what the capability check accepted.
 */
function maxImageUrls(requestedModel: string | undefined): number {
    const definition = requestedModel
        ? (TEXT_SERVICES as Record<string, ModelDefinition | undefined>)[
              requestedModel
          ]
        : undefined;
    return definition?.maxReferenceImages ?? DEFAULT_MAX_IMAGES;
}

/** Inlines one image URL from a chat message. */
async function fetchImageAsBase64(
    url: string,
    maxBytes: number,
): Promise<{ dataUrl: string; byteLength: number }> {
    const { bytes, mimeType } = await fetchUserImage(url, { maxBytes });
    if (!mimeType.startsWith("image/")) {
        throw new UserImageError(
            `Unsupported image format from ${url}: expected image content, received ${mimeType}.`,
            "unsupported_image_media_type",
        );
    }
    const base64 = arrayBufferToBase64(bytes);
    log(`Converted image to base64: ${mimeType}, ${base64.length} chars`);
    return {
        dataUrl: `data:${mimeType};base64,${base64}`,
        byteLength: bytes.byteLength,
    };
}

/**
 * Returns true if the URL is an HTTP(S) URL that needs base64 conversion.
 * Data URLs and GCS URLs are already supported natively.
 */
function needsConversion(url: string | undefined): boolean {
    if (!url) return false;
    if (url.startsWith("data:")) return false;
    if (url.startsWith("gs://")) return false;
    return true;
}

interface ContentPart {
    type: string;
    image_url?: string | { url: string; [key: string]: unknown };
    [key: string]: unknown;
}

type ImageConversionContext = {
    imageCount: number;
    totalBytes: number;
    maxImages: number;
};

async function processContentPart(
    part: ContentPart,
    context: ImageConversionContext,
): Promise<ContentPart> {
    const url =
        part?.type === "input_image" && typeof part.image_url === "string"
            ? part.image_url
            : part?.type === "image_url" &&
                part.image_url &&
                typeof part.image_url === "object"
              ? part.image_url.url
              : undefined;
    if (!url || !needsConversion(url)) {
        return part;
    }

    context.imageCount += 1;
    if (context.imageCount > context.maxImages) {
        throw new UserImageError(
            `Too many image URLs in request (max ${context.maxImages}).`,
            "image_too_large",
        );
    }

    const remainingBytes = MAX_IMAGE_SIZE - context.totalBytes;
    const { dataUrl, byteLength } = await fetchImageAsBase64(
        url,
        remainingBytes,
    );
    context.totalBytes += byteLength;
    return {
        ...part,
        image_url:
            typeof part.image_url === "string"
                ? dataUrl
                : { ...part.image_url, url: dataUrl },
    };
}

async function processMessageContent(
    content: ContentPart[],
    context: ImageConversionContext,
): Promise<ContentPart[]> {
    const processed: ContentPart[] = [];
    for (const part of content) {
        processed.push(await processContentPart(part, context));
    }
    return processed;
}

/**
 * Creates a transform that converts HTTP image URLs to base64 data URLs
 * for providers/models that require inline image data.
 */
export async function imageUrlToBase64Transform(
    messages: ChatMessage[],
    options: TransformOptions,
    inlineFileBytes = 0,
): Promise<TransformResult> {
    const config = options?.modelConfig as Record<string, unknown> | undefined;
    const provider = config?.provider as string | undefined;
    const requiresBase64ImageUrls = config?.requiresBase64ImageUrls === true;

    if (!requiresBase64ImageUrls) {
        return { messages, options };
    }

    const providerInfo = provider ?? "base64-required";
    log(`Processing messages for ${providerInfo} image URL conversion`);

    const context: ImageConversionContext = {
        imageCount: 0,
        totalBytes: inlineFileBytes,
        maxImages: maxImageUrls(options?.requestedModel),
    };
    const processedMessages = [];
    for (const message of messages) {
        // Responses function results carry screenshots in output, sharing
        // the same count and byte limits as ordinary message content.
        const field =
            message.type === "function_call_output" ? "output" : "content";
        const parts = message[field];
        if (!Array.isArray(parts)) {
            processedMessages.push(message);
            continue;
        }
        const processedContent = await processMessageContent(parts, context);
        processedMessages.push({ ...message, [field]: processedContent });
    }

    log("Image URL conversion complete");
    return { messages: processedMessages, options };
}
