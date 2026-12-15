import { createHash } from "node:crypto";
import {
    getRegistryModelDefinition,
    resolveModelName,
} from "@shared/registry/registry.ts";
import { inputIdKey, storedInputId } from "@shared/stored-input.ts";
import { JSONParser } from "@streamparser/json";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../env.ts";

export const MAX_LARGE_CHAT_BODY = 100 * 1024 * 1024;
const EXISTING_CHAT_BODY_LIMIT = 32 * 1024 * 1024;
// Validation and caching each copy the compact body.
const MAX_REWRITTEN_BODY = 16 * 1024 * 1024;
const MAX_MEDIA_DATA_URL = 20 * 1024 * 1024;
const ALLOWED_FILE_MIME =
    /^(?:application\/(?:json|pdf)|text\/(?:csv|markdown|plain))$/;
const ALLOWED_MEDIA_DATA_URL =
    /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_UNOFFLOADED_BYTES = MAX_REWRITTEN_BODY + MAX_MEDIA_DATA_URL;
const PARSE_CHUNK_SIZE = 64 * 1024;

type InlineMedia = {
    type: "image_url" | "video_url" | "file";
    container: Record<string, unknown>;
    field: string;
    dataUrl: string;
    removeField?: string;
};

type UploadAuth = {
    user?: {
        tierBalance?: number | null;
        packBalance?: number | null;
        questPollenRestricted?: boolean | null;
    } | null;
    apiKey?: {
        permissions?: Record<string, string[]>;
        pollenBalance?: number | null;
        questPollenOnly?: boolean;
    } | null;
    agentRun?: unknown;
};

/** Reject uploads the request could not pay for before reading the body. */
export function assertLargeChatUploadAllowed(auth: UploadAuth): void {
    if (auth.agentRun) {
        throw new HTTPException(403, {
            message: "Agent run tokens cannot upload large inline media",
        });
    }
    const models = auth.apiKey?.permissions?.models;
    if (Array.isArray(models) && models.length === 0) {
        throw new HTTPException(403, {
            message: "This API key allows no models",
        });
    }
    const balance = auth.apiKey?.pollenBalance;
    if (typeof balance === "number" && balance <= 0) {
        throw new HTTPException(402, {
            message: "This API key has no budget left for large inline media",
        });
    }
    const user = auth.user;
    if (!user) {
        throw new HTTPException(401, { message: "Authentication required" });
    }
    const spendable =
        (user.questPollenRestricted ? 0 : Math.max(0, user.tierBalance ?? 0)) +
        (auth.apiKey?.questPollenOnly ? 0 : Math.max(0, user.packBalance ?? 0));
    if (spendable <= 0) {
        throw new HTTPException(402, {
            message: "A positive balance is required for large inline media",
        });
    }
}

/** Validate and normalize an inline media data URL for offload. */
export function parseInlineMediaDataUrl(
    dataUrl: string,
    type: InlineMedia["type"],
): { contentType: string; bytes: Uint8Array<ArrayBuffer> } {
    const match = ALLOWED_MEDIA_DATA_URL.exec(dataUrl);
    if (!match) {
        throw new HTTPException(400, {
            message: "Invalid inline media data URL",
        });
    }
    const contentType = match[1].toLowerCase();
    const allowed =
        type === "image_url"
            ? /^image\/(?:jpeg|png|webp|gif)$/.test(contentType)
            : type === "video_url"
              ? contentType.startsWith("video/")
              : ALLOWED_FILE_MIME.test(contentType);
    if (!allowed) {
        throw new HTTPException(400, {
            message: "Invalid inline media data URL",
        });
    }
    const bytes = new Uint8Array(Buffer.from(match[2], "base64"));
    if (!bytes.byteLength) {
        throw new HTTPException(400, {
            message: "Invalid inline media data URL",
        });
    }
    return { contentType, bytes };
}

function inlineMedia(value: unknown): InlineMedia | undefined {
    if (typeof value !== "object" || value === null || !("type" in value))
        return;
    const record = value as Record<string, unknown>;
    const type = record.type;
    if (type !== "image_url" && type !== "video_url" && type !== "file") return;
    const container = record[type];
    if (typeof container !== "object" || container === null) return;
    if (type === "file") {
        const file = container as Record<string, unknown>;
        const data = file.file_data;
        if (
            typeof data === "string" &&
            data.length > MAX_REWRITTEN_BODY &&
            file.file_url === undefined
        ) {
            const dataUrl = data.startsWith("data:")
                ? data
                : typeof file.mime_type === "string" &&
                    file.mime_type.toLowerCase() === "application/pdf"
                  ? `data:application/pdf;base64,${data}`
                  : undefined;
            if (dataUrl?.startsWith("data:application/pdf;base64,")) {
                return {
                    type,
                    container: file,
                    field: "file_url",
                    dataUrl,
                    removeField: "file_data",
                };
            }
        }
    }
    const field = type === "file" ? "file_url" : "url";
    const dataUrl = (container as Record<string, unknown>)[field];
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return;
    return {
        type,
        container: container as Record<string, unknown>,
        field,
        dataUrl,
    };
}

export async function readLargeChatBody(
    stream: ReadableStream<Uint8Array>,
    uploadMedia: (
        dataUrl: string,
        type: InlineMedia["type"],
    ) => Promise<string>,
): Promise<string> {
    const parser = new JSONParser({
        paths: ["$.messages.*.content.*", "$"],
    });
    const pending: InlineMedia[] = [];
    let parsed: unknown;
    let totalBytes = 0;
    let parsedBytes = 0;
    let offloadedBytes = 0;
    let offloadedFileData = false;

    parser.onValue = ({ value, stack }) => {
        if (stack.length === 0) {
            parsed = value;
            return;
        }
        const media = inlineMedia(value);
        if (!media) return;
        if (media.dataUrl.length > MAX_MEDIA_DATA_URL) {
            throw new HTTPException(413, {
                message: "An inline media item exceeds the 20 MiB limit",
            });
        }
        media.container[media.field] = "";
        if (media.removeField) {
            delete media.container[media.removeField];
            offloadedFileData = true;
        }
        pending.push(media);
    };

    const reader = stream.getReader();
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_LARGE_CHAT_BODY) {
                throw new HTTPException(413, {
                    message: "Request body exceeds the 100 MiB limit",
                });
            }
            for (
                let offset = 0;
                offset < value.length;
                offset += PARSE_CHUNK_SIZE
            ) {
                const chunk = value.subarray(offset, offset + PARSE_CHUNK_SIZE);
                parsedBytes += chunk.byteLength;
                try {
                    parser.write(chunk);
                } catch (error) {
                    if (error instanceof HTTPException) throw error;
                    throw new HTTPException(400, {
                        message: "Invalid JSON body",
                    });
                }
                for (const {
                    type,
                    container,
                    field,
                    dataUrl,
                } of pending.splice(0)) {
                    container[field] = await uploadMedia(dataUrl, type);
                    offloadedBytes += dataUrl.length;
                }
                if (parsedBytes - offloadedBytes > MAX_UNOFFLOADED_BYTES) {
                    throw new HTTPException(413, {
                        message: `Request body exceeds the ${MAX_UNOFFLOADED_BYTES / 2 ** 20} MiB limit, excluding offloaded media`,
                    });
                }
            }
        }
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
    } finally {
        reader.releaseLock();
    }

    if (!parser.isEnded || typeof parsed !== "object" || parsed === null) {
        throw new HTTPException(400, { message: "Invalid JSON body" });
    }
    if (offloadedFileData) {
        const model = (parsed as Record<string, unknown>).model;
        let provider: string | undefined;
        if (typeof model === "string") {
            try {
                provider = getRegistryModelDefinition(
                    resolveModelName(model),
                ).provider;
            } catch {
                // The normal model resolver reports an unknown model.
            }
        }
        if (provider !== "openrouter") {
            throw new HTTPException(413, {
                message:
                    "Large inline PDF file_data requires an OpenRouter model",
            });
        }
    }
    const body = JSON.stringify(parsed);
    // UTF-8 bytes, not string length: non-Latin text is larger on the wire.
    if (Buffer.byteLength(body) > MAX_REWRITTEN_BODY) {
        throw new HTTPException(413, {
            message: `Requests over ${EXISTING_CHAT_BODY_LIMIT / 2 ** 20} MiB must shrink to ${MAX_REWRITTEN_BODY / 2 ** 20} MiB after media offload`,
        });
    }
    return body;
}

/** Large inline media become URLs before Hono or the provider constructs another JSON copy. */
export const largeChatBody = createMiddleware<Env>(async (c, next) => {
    const contentLength = Number(c.req.header("content-length"));
    if (
        !Number.isFinite(contentLength) ||
        contentLength <= EXISTING_CHAT_BODY_LIMIT
    ) {
        return next();
    }
    if (contentLength > MAX_LARGE_CHAT_BODY) {
        throw new HTTPException(413, {
            message: "Request body exceeds the 100 MiB limit",
        });
    }
    assertLargeChatUploadAllowed(c.var.auth);
    const stream = c.req.raw.body;
    if (!stream) return next();

    const body = await readLargeChatBody(stream, async (dataUrl, type) => {
        const user = c.var.auth.requireUser();
        const { contentType, bytes } = parseInlineMediaDataUrl(dataUrl, type);
        const id = storedInputId(
            inputIdKey(
                c.env.BETTER_AUTH_SECRET,
                user.id,
                c.var.auth.apiKey?.byopClientKeyId ?? null,
            ),
            contentType,
            createHash("sha256").update(bytes).digest("hex"),
        );
        return c.env.MEDIA.storeInput(
            id,
            new Blob([bytes]).stream(),
            bytes.byteLength,
            contentType,
        );
    });

    const headers = new Headers(c.req.raw.headers);
    headers.set(
        "content-length",
        String(new TextEncoder().encode(body).byteLength),
    );
    c.req.raw = new Request(c.req.raw, { body, headers });
    await next();
});
