import { createHash } from "node:crypto";
import { getAvailableBalance } from "@shared/billing/balance.ts";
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
// Validation and caching each copy the compact body.
const MAX_REWRITTEN_BODY = 16 * 1024 * 1024;
const MAX_MEDIA_DATA_URL = 20 * 1024 * 1024;
const MAX_UNOFFLOADED_BYTES = MAX_REWRITTEN_BODY + MAX_MEDIA_DATA_URL;
const PARSE_CHUNK_SIZE = 64 * 1024;

type InlineMedia = {
    type: "image_url" | "video_url" | "file";
    container: Record<string, unknown>;
    field: string;
    dataUrl: string;
    removeField?: string;
};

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
                : file.mime_type === "application/pdf"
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
                message:
                    "An inline media item exceeds the 20 MiB limit. Pass it as a URL: upload it with `polli upload <file>` or POST https://media.pollinations.ai/upload.",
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
            message: `Request body exceeds the ${MAX_REWRITTEN_BODY / 2 ** 20} MiB limit after media offload. Pass large images, audio or files as URLs: upload them with \`polli upload <file>\` or POST https://media.pollinations.ai/upload.`,
        });
    }
    return body;
}

/** Large inline media become URLs before Hono or the provider constructs another JSON copy. */
export const largeChatBody = createMiddleware<Env>(async (c, next) => {
    // Validation and caching copy bodies Hono reads whole, so larger ones stream.
    // Bodies without Content-Length (internal /v1/messages and coordinator
    // replays) keep the 32 MiB body limit.
    const contentLength = Number(c.req.header("content-length"));
    if (
        !Number.isFinite(contentLength) ||
        contentLength <= MAX_REWRITTEN_BODY
    ) {
        return next();
    }
    if (contentLength > MAX_LARGE_CHAT_BODY) {
        throw new HTTPException(413, {
            message: "Request body exceeds the 100 MiB limit",
        });
    }
    const stream = c.req.raw.body;
    if (!stream) return next();

    const auth = c.var.auth;
    const apiKey = auth?.apiKey;
    if (!apiKey || auth?.agentRun) {
        throw new HTTPException(403, {
            message:
                "Large chat uploads require an API key, not an agent run token.",
        });
    }
    const allowedModels = apiKey.permissions?.models;
    if (Array.isArray(allowedModels) && allowedModels.length === 0) {
        throw new HTTPException(403, {
            message: "This API key does not allow any models.",
        });
    }
    if (typeof apiKey.pollenBalance === "number" && apiKey.pollenBalance <= 0) {
        throw new HTTPException(402, {
            message: "This API key has no budget left.",
        });
    }
    const user = auth.requireUser();
    const balance = await c.var.balance.getBalance(user.id);
    const spendable = apiKey.questPollenOnly
        ? Math.max(0, balance.packBalance)
        : getAvailableBalance(balance);
    if (spendable <= 0) {
        throw new HTTPException(402, {
            message: "No spendable balance for this request.",
        });
    }

    const body = await readLargeChatBody(stream, async (dataUrl, type) => {
        const match =
            /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
                dataUrl,
            );
        const mimeType = match?.[1].toLowerCase();
        if (
            !match ||
            !mimeType ||
            (type === "image_url" &&
                !/^image\/(?:jpeg|png|webp|gif)$/.test(mimeType)) ||
            (type === "video_url" && !mimeType.startsWith("video/")) ||
            (type === "file" &&
                ![
                    "application/pdf",
                    "text/plain",
                    "text/markdown",
                    "text/csv",
                    "application/json",
                ].includes(mimeType))
        ) {
            throw new HTTPException(400, {
                message: "Invalid inline media data URL",
            });
        }
        const bytes = Buffer.from(match[2], "base64");
        if (!bytes.byteLength)
            throw new HTTPException(400, {
                message: "Invalid inline media data URL",
            });
        const id = storedInputId(
            inputIdKey(
                c.env.BETTER_AUTH_SECRET,
                user.id,
                c.var.auth.apiKey?.byopClientKeyId ?? null,
            ),
            mimeType,
            createHash("sha256").update(bytes).digest("hex"),
        );
        return c.env.MEDIA.storeInput(
            id,
            new Blob([bytes]).stream(),
            bytes.byteLength,
            mimeType,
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
