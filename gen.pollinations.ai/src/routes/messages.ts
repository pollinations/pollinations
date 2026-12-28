import { SAFETY_HEADER_NAME } from "@shared/schemas/safety.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import { CreateChatCompletionResponseSchema } from "@shared/schemas/openai.ts";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import { requestedModelIds } from "../middleware/model.ts";
import { edgeRateLimit } from "../middleware/rate-limit-edge.ts";
import { getGenerationModelRegistry } from "../model-registry.ts";
import {
    type CreateMessageRequest,
    CreateMessageRequestSchema,
    CreateMessageResponseSchema,
    MessagesErrorSchema,
} from "../text/messages/schema.ts";
import { chatToMessagesStream } from "../text/messages/stream.ts";
import {
    chatToMessagesResponse,
    MessagesRequestError,
    messagesError,
    messagesToChatRequest,
} from "../text/messages/translate.ts";
import { textBodyLimit } from "./generation-handlers.ts";

type Dispatch = (
    request: Request,
    c: Context<Env>,
) => Response | Promise<Response>;

function errorResponse(status: number, message: string, headers?: Headers) {
    const responseHeaders = new Headers(headers);
    responseHeaders.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(messagesError(status, message)), {
        status,
        headers: responseHeaders,
    });
}

/**
 * Names an unknown block type the way Anthropic does. Claude Code turns off
 * the feature that sent a block when the rejection names its tag (for
 * example `Input tag 'tool_addition'`), but zod reports an unknown tag inside
 * a string-or-blocks union only as "Invalid input".
 */
function unknownBlockType(
    issues: readonly z.core.$ZodIssue[],
    body: unknown,
    prefix: PropertyKey[] = [],
): string | undefined {
    for (const issue of issues) {
        if (issue.code !== "invalid_union") continue;
        const path = [...prefix, ...issue.path];
        if (issue.discriminator && "options" in issue) {
            const tag = path.reduce<unknown>(
                (value, key) => (value as Record<PropertyKey, unknown>)?.[key],
                body,
            );
            if (typeof tag !== "string") continue;
            const expected = issue.options?.map(
                (option) => `'${String(option)}'`,
            );
            return `${path.slice(0, -1).join(".")}: Input tag '${tag}' found using '${issue.discriminator}' does not match any of the expected tags: ${expected?.join(", ")}`;
        }
        for (const option of issue.errors) {
            const message = unknownBlockType(option, body, path);
            if (message) return message;
        }
    }
}

async function upstreamErrorMessage(response: Response): Promise<string> {
    const text = await response.text();
    try {
        return JSON.parse(text).error?.message ?? text;
    } catch {
        return text;
    }
}

/**
 * Anthropic Messages API. Each request runs as a Chat Completions request
 * through the whole chat route, so auth, balance, rate limits, caching,
 * deduplication, tracking and billing are exactly those of chat.
 */
export function createMessagesRoutes(dispatch: Dispatch) {
    const app = new Hono<Env>().onError((error) =>
        errorResponse(
            error instanceof HTTPException ? error.status : 500,
            error instanceof HTTPException
                ? error.message || "Request failed"
                : "Internal server error",
        ),
    );
    return app.post(
        "/v1/messages",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Create Message (Anthropic-compatible)",
            description: [
                "Anthropic Messages API for Claude Code, the Anthropic SDKs, and other Messages clients. Point the client's base URL at `https://gen.pollinations.ai` and authenticate with `Authorization: Bearer`.",
                "JSON request bodies may be up to 32 MiB, including inline images.",
                "",
                "Runs every model that lists `/v1/messages` in `supported_endpoints`. These are the same text models as Chat Completions, with the same balance checks, key permissions, rate limits, caching, and billing. Supports streaming, tools, images, PDF documents (base64), system prompts, stop sequences (ignored by models that reject them), `cache_control`, and thinking. Thinking maps to `reasoning_effort`; provider reasoning returns as `thinking` blocks.",
                "",
                "When a conversation holds more images than the model's `max_reference_images`, the oldest images, including those in tool results, are each replaced with the text `[image omitted: over the N-image limit]`. Images are replaced in blocks of one fifth of the limit (at most 10), so the prompt prefix stays the same between cuts and prompt caching keeps working. Images after the last assistant message are replaced only when they alone exceed the limit.",
                "",
                "Errors use Anthropic's error shape. Authenticate with a bearer token or `x-api-key`; `count_tokens`, batches, files, and server tools are not supported.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Message JSON or Messages SSE stream",
                    content: {
                        "application/json": {
                            schema: resolver(CreateMessageResponseSchema),
                        },
                        "text/event-stream": {
                            schema: resolver(
                                z.string().meta({
                                    description:
                                        "Messages events from message_start to message_stop, with ping keepalives. A failed stream ends with an error event.",
                                }),
                            ),
                        },
                    },
                },
                default: {
                    description: "Anthropic-shaped error",
                    content: {
                        "application/json": {
                            schema: resolver(MessagesErrorSchema),
                        },
                    },
                },
            },
        }),
        // Mounted before proxyRoutes, so refuse floods before the parse as
        // /v1/chat/completions does.
        edgeRateLimit,
        textBodyLimit,
        validator("json", CreateMessageRequestSchema, (result) => {
            if (!result.success) {
                const issue = result.error[0];
                return errorResponse(
                    400,
                    unknownBlockType(
                        result.error as z.core.$ZodIssue[],
                        result.data,
                    ) ??
                        `${issue?.path?.join(".") || "body"}: ${issue?.message ?? "Invalid request"}`,
                );
            }
        }),
        async (c) => {
            const request = c.req.valid("json") as CreateMessageRequest;
            // Media models also accept chat requests; they have no Messages form.
            // A model list is one kind, so its first model stands for it.
            const entry = (await getGenerationModelRegistry(c.env)).resolve(
                requestedModelIds(request.model)[0],
            );
            if (
                entry?.visible &&
                !entry.supportedEndpoints.includes("/v1/messages")
            ) {
                return errorResponse(
                    400,
                    `Model "${request.model}" cannot be used on /v1/messages. Supported endpoints: ${entry.supportedEndpoints.join(", ")}.`,
                );
            }
            let chatRequest: ReturnType<typeof messagesToChatRequest>;
            try {
                chatRequest = messagesToChatRequest(
                    request,
                    entry?.definition.maxReferenceImages,
                );
            } catch (error) {
                if (error instanceof MessagesRequestError) {
                    return errorResponse(400, error.message);
                }
                throw error;
            }

            const headers = new Headers(c.req.raw.headers);
            headers.delete("content-length");
            headers.set("Content-Type", "application/json");
            // /v1/messages re-dispatches to /v1/chat/completions without the
            // URL query, so carry a query-string `safe` in the header the
            // chat route also accepts; body `safe` is forwarded by the
            // translator instead.
            if (request.safe === undefined) {
                const querySafe = new URL(c.req.url).searchParams.get("safe");
                if (querySafe) {
                    headers.set(SAFETY_HEADER_NAME, querySafe);
                }
            }
            const response = await dispatch(
                new Request(new URL("/v1/chat/completions", c.req.url), {
                    method: "POST",
                    headers,
                    body: JSON.stringify(chatRequest),
                    signal: c.req.raw.signal,
                }),
                c,
            );

            const responseHeaders = new Headers(response.headers);
            responseHeaders.delete("content-length");
            if (!response.ok) {
                return errorResponse(
                    response.status,
                    await upstreamErrorMessage(response),
                    responseHeaders,
                );
            }
            if (request.stream && response.body) {
                responseHeaders.set(
                    "Content-Type",
                    "text/event-stream; charset=utf-8",
                );
                return new Response(
                    chatToMessagesStream(response.body, request.model),
                    { headers: responseHeaders },
                );
            }
            const raw = await response.json().catch(() => null);
            const finishError = chatCompletionChoiceError(raw);
            if (finishError)
                return errorResponse(502, finishError, responseHeaders);
            const completion =
                CreateChatCompletionResponseSchema.safeParse(raw);
            if (!completion.success) {
                return errorResponse(
                    502,
                    "Provider returned an invalid response or omitted usage",
                    responseHeaders,
                );
            }
            responseHeaders.set(
                "Content-Type",
                "application/json; charset=utf-8",
            );
            try {
                return new Response(
                    JSON.stringify(
                        chatToMessagesResponse(completion.data, request.model),
                    ),
                    { headers: responseHeaders },
                );
            } catch {
                return errorResponse(
                    502,
                    "Provider returned invalid tool arguments",
                    responseHeaders,
                );
            }
        },
    );
}
