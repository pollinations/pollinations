import { UpstreamError } from "@shared/error.ts";
import { HTTPException } from "hono/http-exception";
import { downloadImageAsBase64 } from "@/image/utils/imageDownload.ts";
import { fetchUserImage, UserImageError } from "@/userImage.ts";
import { MAX_EMBEDDING_BATCH_SIZE } from "./limits.ts";
import type {
    ContentPart,
    EmbeddingRequest,
    GeminiPart,
    GeminiTaskType,
} from "./types.ts";

const GEMINI_TASK_PREFIXES: Record<GeminiTaskType, string> = {
    SEMANTIC_SIMILARITY: "task: sentence similarity | query: ",
    CLASSIFICATION: "task: classification | query: ",
    CLUSTERING: "task: clustering | query: ",
    RETRIEVAL_DOCUMENT: "title: none | text: ",
    RETRIEVAL_QUERY: "task: search result | query: ",
    CODE_RETRIEVAL_QUERY: "task: code retrieval | query: ",
    QUESTION_ANSWERING: "task: question answering | query: ",
    FACT_VERIFICATION: "task: fact checking | query: ",
};

export function badRequest(message: string): never {
    throw new HTTPException(400, { message });
}

/**
 * A rejected user-media fetch, carried with its code and diagnostics the way
 * the image funnel does — an HTTPException would flatten it to a generic
 * BAD_REQUEST and lose the reason the URL was refused.
 */
function toUserMediaError(error: unknown): unknown {
    if (error instanceof UserImageError) {
        return new UpstreamError(400, {
            message: error.message,
            errorCode: error.errorCode,
            requestUrl: error.requestUrl,
            upstreamStatus: error.upstreamStatus,
        });
    }
    return error;
}

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } {
    // Only the first comma separates the media type from the payload; a
    // non-base64 payload may contain more of them.
    const comma = dataUrl.indexOf(",");
    if (!dataUrl.startsWith("data:") || comma === -1) {
        badRequest("Invalid data URL");
    }
    const meta = dataUrl.slice(0, comma);
    const payload = dataUrl.slice(comma + 1);
    if (!payload) {
        badRequest("Invalid data URL");
    }
    const mimeType =
        meta.slice(5).split(";", 1)[0] || "application/octet-stream";
    if (meta.includes(";base64")) return { mimeType, data: payload };
    let decoded: string;
    try {
        decoded = decodeURIComponent(payload);
    } catch {
        badRequest("Invalid data URL");
    }
    return {
        mimeType,
        data: Buffer.from(decoded, "utf8").toString("base64"),
    };
}

const EMBEDDING_VIDEO_TYPES = ["video/mp4", "video/mpeg"];

async function urlToInlineData(
    url: string,
    mimeOverride?: string,
): Promise<GeminiPart> {
    if (url.startsWith("data:")) {
        const { mimeType, data } = parseDataUrl(url);
        return { inlineData: { mimeType: mimeOverride || mimeType, data } };
    }
    // Every user-supplied media fetch goes through the shared guard: the URL
    // policy (HTTP(S) only; credentialed, loopback, and literal-IP hosts
    // refused) and the 20 MiB streaming cap. Buffering a raw response here
    // instead would let one URL exhaust the worker's memory.
    try {
        const { bytes, mimeType } = await fetchUserImage(url);
        return {
            inlineData: {
                mimeType: mimeOverride || mimeType,
                data: Buffer.from(bytes).toString("base64"),
            },
        };
    } catch (error) {
        throw toUserMediaError(error);
    }
}

async function imageUrlToInlineData(url: string): Promise<GeminiPart> {
    if (url.startsWith("data:")) return urlToInlineData(url);
    try {
        const { base64, mimeType } = await downloadImageAsBase64(url);
        return { inlineData: { mimeType, data: base64 } };
    } catch (error) {
        // Carries the code through, the way the image and text funnels do —
        // an HTTPException would flatten it back to a generic BAD_REQUEST.
        if (error instanceof UserImageError) throw toUserMediaError(error);
        if (error instanceof UpstreamError) badRequest(error.message);
        throw error;
    }
}

export async function inputToGeminiParts(
    input: string | ContentPart | ContentPart[],
): Promise<GeminiPart[]> {
    if (typeof input === "string") return [{ text: input }];
    const items = Array.isArray(input) ? input : [input];
    const parts: GeminiPart[] = [];
    for (const part of items) {
        if (typeof part === "string") {
            parts.push({ text: part });
        } else if (part.type === "text") {
            parts.push({ text: part.text });
        } else if (part.type === "image_url") {
            parts.push(await imageUrlToInlineData(part.image_url.url));
        } else if (part.type === "input_audio") {
            parts.push({
                inlineData: {
                    mimeType: `audio/${part.input_audio.format}`,
                    data: part.input_audio.data,
                },
            });
        } else if (part.type === "video_url") {
            const video = await urlToInlineData(
                part.video_url.url,
                part.video_url.mime_type,
            );
            const mimeType = video.inlineData?.mimeType
                .split(";")[0]
                .trim()
                .toLowerCase();
            if (!mimeType || !EMBEDDING_VIDEO_TYPES.includes(mimeType)) {
                badRequest(
                    `Unsupported video type. Send mp4 or mpeg, or set video_url.mime_type to one of: ${EMBEDDING_VIDEO_TYPES.join(", ")}`,
                );
            }
            parts.push(video);
        }
    }
    return parts;
}

export function applyGeminiTaskInstruction(
    parts: GeminiPart[],
    taskType?: GeminiTaskType,
): GeminiPart[] {
    if (!taskType) return parts;
    if (parts.some((part) => part.inlineData)) {
        badRequest("task_type is only supported for Gemini text input");
    }

    const prefix = GEMINI_TASK_PREFIXES[taskType];
    const firstTextIndex = parts.findIndex((part) => part.text !== undefined);
    if (firstTextIndex === -1) {
        badRequest("task_type requires non-empty Gemini text input");
    }

    return parts.map((part, index) =>
        index === firstTextIndex
            ? { ...part, text: `${prefix}${part.text}` }
            : part,
    );
}

export type CohereImageInput = {
    image: string;
    text?: string;
};

export async function inputToCohereImage(
    input: string | ContentPart | ContentPart[],
): Promise<CohereImageInput | undefined> {
    if (typeof input === "string") return undefined;

    const parts = Array.isArray(input) ? input : [input];
    const textParts: string[] = [];
    let image: string | undefined;

    for (const part of parts) {
        if (part.type === "text") {
            textParts.push(part.text);
            continue;
        }
        if (part.type !== "image_url") {
            badRequest(
                "Cohere embedding models support text and image input only",
            );
        }
        if (image) {
            badRequest("Cohere embedding models support one image per input");
        }
        const { inlineData } = await imageUrlToInlineData(part.image_url.url);
        if (!inlineData) {
            throw new Error("Image conversion did not produce inline data");
        }
        image = `data:${inlineData.mimeType};base64,${inlineData.data}`;
    }

    if (!image) return undefined;
    return {
        image,
        ...(textParts.length > 0 ? { text: textParts.join("\n") } : {}),
    };
}

export function inputToText(
    input: string | ContentPart | ContentPart[],
): string {
    if (typeof input === "string") {
        return input;
    }

    const parts = Array.isArray(input) ? input : [input];
    const textParts: string[] = [];

    for (const part of parts) {
        if (part.type !== "text") {
            badRequest("Model supports text input only");
        }

        textParts.push(part.text);
    }

    return textParts.join("\n");
}

export function hasImageInput(input: EmbeddingRequest["input"]): boolean {
    return normalizeInputs(input).some(
        (item) =>
            typeof item !== "string" &&
            item.some((part) => part.type === "image_url"),
    );
}

export function normalizeInputs(
    input: EmbeddingRequest["input"],
): (string | ContentPart[])[] {
    if (typeof input === "string") return [input];
    if (!Array.isArray(input)) return [[input]];
    if (input.length === 0) return [];
    if (typeof input[0] === "string") {
        if (input.length > MAX_EMBEDDING_BATCH_SIZE) {
            badRequest(
                `Embedding batch size exceeds ${MAX_EMBEDDING_BATCH_SIZE} inputs`,
            );
        }
        return input as string[];
    }
    return [input as ContentPart[]];
}
