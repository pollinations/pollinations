import { createParser } from "eventsource-parser";
import { useEffect, useRef, useState } from "react";
import { DEFAULT_BASE_URL } from "../client.js";
import { pollinationsErrorFromResponse } from "../error-response.js";
import { PollinationsError } from "../types.js";
import { useAuth } from "./hooks.js";

/** A `useChat` message. Structural, so the optional `ai` peer is not imported. */
export interface ChatMessage {
    role: string;
    /** Text parts, and `file` parts (`url`, `mediaType`, `filename`) for attachments. */
    parts: {
        type: string;
        text?: string;
        url?: string;
        mediaType?: string;
        filename?: string;
    }[];
    metadata?: unknown;
}

/** The UI message chunks this transport emits (a subset of `ai`'s `UIMessageChunk`). */
export type PollinationsChatChunk =
    | { type: "start" }
    | { type: "text-start" | "text-end"; id: string }
    | { type: "text-delta"; id: string; delta: string }
    | {
          type: "tool-input-start";
          toolCallId: string;
          toolName: string;
          dynamic: true;
          providerExecuted: true;
      }
    | {
          type: "tool-input-available";
          toolCallId: string;
          toolName: string;
          input: unknown;
          dynamic: true;
          providerExecuted: true;
      }
    | {
          type: "tool-output-available";
          toolCallId: string;
          output: unknown;
          dynamic: true;
          providerExecuted: true;
      }
    | {
          type: "tool-output-error";
          toolCallId: string;
          errorText: string;
          dynamic: true;
          providerExecuted: true;
      }
    | { type: "error"; errorText: string }
    | {
          type: "finish";
          finishReason: "stop" | "length" | "content-filter";
          messageMetadata: { usage: unknown; output?: unknown[] };
      };

interface TransportSettings {
    apiKey: string | null;
    model?: string;
}

/** `/v1/responses` events this transport reads. */
type ResponsesEvent = {
    type?: string;
    item_id?: string;
    content_index?: number;
    delta?: string;
    message?: string;
    item?: ResponseItem;
    response?: {
        usage?: unknown;
        output?: unknown[];
        error?: { message?: string } | null;
        incomplete_details?: { reason?: string } | null;
    };
};

type ResponseItem = {
    type?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    output?: string | { text?: string }[];
};

/** Result of a server-run MCP tool, as the agent stream encodes it. */
type ToolResult = { isError?: boolean; content?: { text?: string }[] };

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/** Replay assistant output unchanged so later turns retain server tool results. */
/** Keep only safe assistant messages and paired server-run MCP tool items. */
export function sanitizeAssistantOutput(output: unknown): unknown[] {
    if (!Array.isArray(output)) return [];
    const allowedCallIds = new Set<string>();
    for (const item of output) {
        if (
            item &&
            typeof item === "object" &&
            (item as { type?: unknown }).type === "function_call" &&
            typeof (item as { name?: unknown }).name === "string" &&
            (item as { name: string }).name.startsWith("mcp__") &&
            typeof (item as { call_id?: unknown }).call_id === "string"
        ) {
            allowedCallIds.add((item as { call_id: string }).call_id);
        }
    }
    return output.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const record = item as {
            type?: unknown;
            role?: unknown;
            name?: unknown;
            call_id?: unknown;
        };
        if (record.type === "message") {
            return record.role === "assistant";
        }
        if (record.type === "function_call") {
            return (
                typeof record.name === "string" &&
                record.name.startsWith("mcp__")
            );
        }
        if (record.type === "function_call_output") {
            return (
                typeof record.call_id === "string" &&
                allowedCallIds.has(record.call_id)
            );
        }
        return false;
    });
}

function toResponsesInput(messages: ChatMessage[]): unknown[] {
    return messages.flatMap(({ role, parts, metadata }): unknown[] => {
        const rawOutput = (metadata as { output?: unknown[] } | undefined)
            ?.output;
        const output = sanitizeAssistantOutput(rawOutput);
        if (role === "assistant" && output.length) return output;
        const content = parts
            .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
            .join("");
        const files =
            role === "user"
                ? parts.filter((part) => part.type === "file" && part.url)
                : [];
        if (files.length) {
            return [
                {
                    role,
                    content: [
                        ...(content
                            ? [{ type: "input_text", text: content }]
                            : []),
                        ...files.map(({ mediaType, url, filename }) => {
                            if (mediaType?.startsWith("image/"))
                                return { type: "input_image", image_url: url };
                            if (
                                !url ||
                                !URL.canParse(url) ||
                                new URL(url).protocol !== "https:"
                            ) {
                                throw new PollinationsError(
                                    "Upload non-image attachments first and provide a public HTTPS URL.",
                                    "INVALID_FILE_URL",
                                    400,
                                );
                            }
                            return {
                                type: "input_file",
                                file_url: url,
                                ...(filename ? { filename } : {}),
                            };
                        }),
                    ],
                },
            ];
        }
        return content ? [{ role, content }] : [];
    });
}

/**
 * Tool chunks for one completed output item of a server-run tool: the call
 * and its result. Some agents report calls and never a result. Calls to the
 * caller's own `tools` are not supported and produce no chunks.
 */
function functionItemChunks(
    item: ResponseItem | undefined,
    callerTools: ReadonlySet<string>,
): PollinationsChatChunk[] {
    const toolCallId = item?.call_id ?? "";
    if (item?.type === "function_call") {
        if (!item.name || callerTools.has(item.name)) return [];
        return [
            {
                type: "tool-input-available",
                toolCallId,
                toolName: item.name,
                input: parseJson(item.arguments ?? "{}"),
                dynamic: true,
                providerExecuted: true,
            },
        ];
    }
    if (item?.type === "function_call_output") {
        const output = item.output;
        const text =
            typeof output === "string"
                ? output
                : (output ?? []).map((part) => part.text ?? "").join("");
        const result = parseJson(text) as ToolResult;
        if (result?.isError) {
            const errorText = (result.content ?? [])
                .map((part) => part.text ?? "")
                .join("\n");
            return [
                {
                    type: "tool-output-error",
                    toolCallId,
                    errorText: errorText || "Tool failed",
                    dynamic: true,
                    providerExecuted: true,
                },
            ];
        }
        return [
            {
                type: "tool-output-available",
                toolCallId,
                output: result,
                dynamic: true,
                providerExecuted: true,
            },
        ];
    }
    return [];
}

/**
 * Map one Responses event to UI chunks. `terminal` ends the stream. Gen sends
 * `error` and then `response.failed` for one failure, so only the first counts.
 */
function responseEventChunks(
    event: ResponsesEvent,
    openText: Set<string>,
    callerTools: ReadonlySet<string>,
): { chunks: PollinationsChatChunk[]; terminal: boolean } {
    switch (event.type) {
        // A call can run for a long time before its item is done.
        case "response.output_item.added": {
            const { type, name, call_id } = event.item ?? {};
            const running =
                type === "function_call" && name && !callerTools.has(name);
            return {
                chunks: running
                    ? [
                          {
                              type: "tool-input-start",
                              toolCallId: call_id ?? "",
                              toolName: name,
                              dynamic: true,
                              providerExecuted: true,
                          },
                      ]
                    : [],
                terminal: false,
            };
        }
        // A refusal explains why the model did not answer; show it as text.
        case "response.refusal.delta":
        case "response.output_text.delta": {
            const id = `${event.item_id ?? "text"}:${event.content_index ?? 0}`;
            const chunks: PollinationsChatChunk[] = openText.has(id)
                ? []
                : [{ type: "text-start", id }];
            openText.add(id);
            chunks.push({ type: "text-delta", id, delta: event.delta ?? "" });
            return { chunks, terminal: false };
        }
        case "response.output_item.done":
            return {
                chunks: functionItemChunks(event.item, callerTools),
                terminal: false,
            };
        case "response.completed":
        case "response.incomplete": {
            const ends = [...openText].map(
                (id): PollinationsChatChunk => ({ type: "text-end", id }),
            );
            const contentFilter =
                event.response?.incomplete_details?.reason === "content_filter";
            const finishReason =
                event.type === "response.completed"
                    ? "stop"
                    : contentFilter
                      ? "content-filter"
                      : "length";
            return {
                chunks: [
                    ...ends,
                    {
                        type: "finish",
                        finishReason,
                        messageMetadata: (() => {
                            const output = sanitizeAssistantOutput(
                                event.response?.output,
                            );
                            return {
                                usage: event.response?.usage ?? null,
                                ...(output.length > 0 ? { output } : {}),
                            };
                        })(),
                    },
                ],
                terminal: true,
            };
        }
        case "error":
            return {
                chunks: [
                    {
                        type: "error",
                        errorText: event.message ?? "Responses stream failed",
                    },
                ],
                terminal: true,
            };
        case "response.failed":
            return {
                chunks: [
                    {
                        type: "error",
                        errorText:
                            event.response?.error?.message ??
                            "Responses stream failed",
                    },
                ],
                terminal: true,
            };
        default:
            return { chunks: [], terminal: false };
    }
}

/** Read the SSE body into UI chunks. The request is aborted when the stream is cancelled. */
function responseChunks(
    body: ReadableStream<Uint8Array>,
    request: AbortController,
    release: () => void,
    callerTools: ReadonlySet<string>,
): ReadableStream<PollinationsChatChunk> {
    return new ReadableStream<PollinationsChatChunk>({
        async start(controller) {
            controller.enqueue({ type: "start" });
            const reader = body.getReader();
            const decoder = new TextDecoder();
            const openText = new Set<string>();
            let finished = false;
            const parser = createParser({
                onEvent({ data }) {
                    if (finished || data === "[DONE]") return;
                    const result = responseEventChunks(
                        JSON.parse(data) as ResponsesEvent,
                        openText,
                        callerTools,
                    );
                    for (const chunk of result.chunks)
                        controller.enqueue(chunk);
                    finished = result.terminal;
                },
            });
            try {
                while (!finished) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    parser.feed(decoder.decode(value, { stream: true }));
                }
                if (!finished) {
                    controller.enqueue({
                        type: "error",
                        errorText: "Responses stream ended before completion",
                    });
                }
                controller.close();
            } catch (err) {
                // Aborts surface as AbortError, which useChat treats as a stop.
                if (request.signal.aborted) throw err;
                controller.enqueue({
                    type: "error",
                    errorText: err instanceof Error ? err.message : String(err),
                });
                controller.close();
            } finally {
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
                release();
            }
        },
        cancel() {
            request.abort();
        },
    });
}

/**
 * A `useChat` transport that streams `/v1/responses` from the browser. Each
 * send reads `readSettings()`, so the transport keeps its identity while the
 * key changes. `abort()` stops every stream still in flight.
 */
export function createResponsesTransport(
    readSettings: () => TransportSettings,
) {
    const inFlight = new Set<AbortController>();
    return {
        async sendMessages({
            messages,
            abortSignal,
            body,
        }: {
            messages: ChatMessage[];
            abortSignal?: AbortSignal;
            body?: object;
        }): Promise<ReadableStream<PollinationsChatChunk>> {
            abortSignal?.throwIfAborted();
            const { apiKey, model } = readSettings();
            if (!apiKey) {
                throw new PollinationsError(
                    "Log in to Pollinations to chat",
                    "API_KEY",
                    401,
                );
            }
            const request = new AbortController();
            const forwardAbort = () => request.abort();
            const release = () => {
                inFlight.delete(request);
                abortSignal?.removeEventListener("abort", forwardAbort);
            };
            inFlight.add(request);
            abortSignal?.addEventListener("abort", forwardAbort);
            try {
                const response = await fetch(
                    `${DEFAULT_BASE_URL}/v1/responses`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization: `Bearer ${apiKey}`,
                        },
                        body: JSON.stringify({
                            model,
                            ...body,
                            input: toResponsesInput(messages),
                            stream: true,
                        }),
                        signal: request.signal,
                    },
                );
                if (!response.ok) {
                    throw await pollinationsErrorFromResponse(response);
                }
                if (!response.body) {
                    throw new PollinationsError(
                        "Empty response stream",
                        "NO_BODY",
                        502,
                    );
                }
                const tools =
                    (body as { tools?: { name?: string }[] } | undefined)
                        ?.tools ?? [];
                return responseChunks(
                    response.body,
                    request,
                    release,
                    new Set(tools.map((tool) => tool.name ?? "")),
                );
            } catch (err) {
                release();
                throw err;
            }
        },
        abort() {
            for (const request of [...inFlight]) request.abort();
        },
        async reconnectToStream() {
            return null;
        },
    };
}

export type ResponsesTransport = ReturnType<typeof createResponsesTransport>;

/**
 * `useChat` transport that sends `/v1/responses` with the signed-in user's key.
 * Non-image attachments require a public HTTPS URL. The transport does not upload files.
 * Pass `model` to choose the text model. Sends fail until the user logs in,
 * and a key change or unmount aborts the streams still in flight.
 *
 * @example
 * ```tsx
 * const transport = usePollinationsChatTransport({ model: "openai" });
 * const chat = useChat({ transport });
 * ```
 */
export function usePollinationsChatTransport(
    options: { model?: string } = {},
): ResponsesTransport {
    const { apiKey } = useAuth();
    const { model } = options;
    const settings = useRef<TransportSettings>({ apiKey, model });
    useEffect(() => {
        settings.current = { apiKey, model };
    }, [apiKey, model]);
    const [transport] = useState(() =>
        createResponsesTransport(() => settings.current),
    );
    // A key change aborts the streams of the previous key.
    useEffect(() => () => transport.abort(), [apiKey, transport]);
    return transport;
}
