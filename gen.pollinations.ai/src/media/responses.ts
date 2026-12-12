import type { SafeValue } from "@shared/schemas/safety.ts";
import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import { deduplicateGeneration } from "@/middleware/generation-deduplication.ts";
import {
    audioCache,
    imageCache,
    model3dCache,
} from "@/middleware/media-cache.ts";
import { requestedModelIds, resolveModel } from "@/middleware/model.ts";
import { track } from "@/middleware/track.ts";
import {
    responsesToChatCompletion,
    responsesToChatStream,
} from "@/text/responses/chatResponse.ts";
import { generationAccess } from "@/utils/generation-access.ts";
import { getGenerationModelRegistry } from "../model-registry.ts";
import { prepareImageEditRequest } from "../routes/images.ts";
import { mediaPromptRoute } from "./prompt-route.ts";
import { createMediaResponse, textResponseStream } from "./response-output.ts";

type MediaProtocol = "responses" | "chat/completions";

type MediaInput = { prompt: string; images: string[] };

/** Chat `image_url` and Responses `input_image` parts, as URLs or data URIs. */
function imagePart(part: { type?: unknown; image_url?: unknown }) {
    if (part.type !== "image_url" && part.type !== "input_image") return;
    const url =
        typeof part.image_url === "string"
            ? part.image_url
            : (part.image_url as { url?: unknown } | undefined)?.url;
    return typeof url === "string" ? url : undefined;
}

/** Earlier conversation is context for text models, not a media prompt. */
export function mediaPrompt(input: unknown): MediaInput {
    let content: unknown = input;
    const images: string[] = [];
    if (Array.isArray(input)) {
        content = input.findLast((item) => item?.role === "user")?.content;
    }
    if (Array.isArray(content)) {
        const texts: string[] = [];
        for (const part of content) {
            const image = part && imagePart(part);
            if (image) {
                images.push(image);
            } else if (
                part &&
                ["text", "input_text"].includes(part.type) &&
                typeof part.text === "string"
            ) {
                texts.push(part.text);
            } else {
                throw new HTTPException(400, {
                    message:
                        "Media generation accepts text and image parts only; use the native media endpoints for other attachments.",
                });
            }
        }
        content = texts.join("\n");
    }
    if (typeof content !== "string" || !content.trim()) {
        throw new HTTPException(400, {
            message: "Media generation requires text in the last user message.",
        });
    }
    if (!content.isWellFormed()) {
        throw new HTTPException(400, {
            message: "Media prompt contains invalid Unicode.",
        });
    }
    // URL normalization would remove these native-route path segments.
    if (content === "." || content === "..") {
        throw new HTTPException(400, {
            message: "Media prompt cannot be only '.' or '..'.",
        });
    }
    return { prompt: content, images };
}

/** Generate through the native durable pipeline, then only change presentation. */
export function mediaResponses(protocol: MediaProtocol) {
    return createMiddleware<Env>(async (c, next) => {
        const body = c.req.valid("json" as never) as Record<string, unknown>;
        const registry = await getGenerationModelRegistry(c.env);
        const entry =
            typeof body.model === "string"
                ? registry.resolve(requestedModelIds(body.model)[0])
                : null;
        const route = entry && mediaPromptRoute(entry);
        if (!entry || !route) return next();
        // The storefront prices media on its own routes; a chat request
        // carries none of the options that price depends on.
        if (c.req.header("zc-service")) {
            throw new HTTPException(400, {
                message:
                    "Media models are sold on their own routes through ZeroClick: /image, /video, /audio, /3d or /v1/images.",
            });
        }

        const cache =
            entry.definition.category === "audio"
                ? audioCache
                : entry.definition.category === "3d"
                  ? model3dCache
                  : imageCache;
        await every(
            resolveModel(entry.eventType, {
                supportedEndpoint: `/v1/${protocol}`,
            }),
            track(entry.eventType),
            createMiddleware<Env>(async (ctx, proceed) => {
                const { prompt, images } = mediaPrompt(
                    protocol === "responses" ? body.input : body.messages,
                );
                if (images.length === 0) {
                    const url = new URL(
                        `${route}${encodeURIComponent(prompt)}`,
                        ctx.req.url,
                    );
                    url.searchParams.set(
                        "model",
                        ctx.var.model.requested.includes(",")
                            ? ctx.var.model.requested
                            : entry.id,
                    );
                    if (body.safe !== undefined)
                        url.searchParams.set("safe", String(body.safe));
                    ctx.set("generationRequestUrl", url);
                    ctx.set("generationRequestMethod", "GET");
                    return proceed();
                }
                // The edits executor runs image and video (start frame)
                // models; 3D has its own handler.
                // A caller's list may start at a later model the key may use.
                const model = ctx.var.model;
                if (
                    route !== "/image/" ||
                    !model.definition.inputModalities?.includes("image")
                )
                    throw new HTTPException(400, {
                        message: `Model "${model.resolved}" does not accept image input on this endpoint.`,
                    });
                await prepareImageEditRequest(ctx, {
                    prompt,
                    imageUrls: images,
                    safe: body.safe as SafeValue,
                    extra: {},
                });
                ctx.set(
                    "generationRequestUrl",
                    new URL("/v1/images/edits", ctx.req.url),
                );
                ctx.set("generationRequestMethod", "POST");
                await proceed();
            }),
            cache,
            generationAccess,
            deduplicateGeneration,
        )(c, async () => {
            throw new Error(
                "Media generation must finish in the durable executor",
            );
        });

        const media = c.res;
        if (!media.ok) return media;
        const mediaUrl = media.headers
            .get("Link")
            ?.match(/^<([^>]+)>; rel="enclosure"$/)?.[1];
        if (!mediaUrl)
            throw new HTTPException(502, {
                message: "Media generation returned no public file URL",
            });
        // The file is already stored; this response only needs its URL.
        await media.body?.cancel();
        const response = createMediaResponse(
            c.var.model.requested.includes(",")
                ? (media.headers.get("x-model-used") ?? c.var.model.resolved)
                : entry.id,
            mediaUrl,
            media.headers.get("content-type") ?? "",
        );
        // Hono preserves the previous response's headers when replacing it.
        const headers = media.headers;
        for (const name of [
            "content-length",
            "content-disposition",
            "content-encoding",
        ])
            headers.delete(name);
        // The file is immutable, not the per-request protocol envelope.
        headers.set(
            "Cache-Control",
            c.var.model.requested.includes(",")
                ? "private, no-store"
                : "no-cache",
        );
        if (body.stream === true) {
            const stream = textResponseStream(response);
            headers.set("Content-Type", "text/event-stream; charset=utf-8");
            c.res = new Response(
                protocol === "responses"
                    ? stream
                    : responsesToChatStream(stream, entry.id, {
                          requireUsage: false,
                      }),
                { headers },
            );
            return;
        }
        headers.set("Content-Type", "application/json; charset=utf-8");
        c.res = Response.json(
            protocol === "responses"
                ? response
                : responsesToChatCompletion(
                      response,
                      entry.id,
                      new URL(c.req.url),
                      { requireUsage: false },
                  ),
            { headers },
        );
    });
}
