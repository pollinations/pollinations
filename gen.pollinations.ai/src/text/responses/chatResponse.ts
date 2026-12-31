import {
    type ResponseUsage,
    ResponseUsageSchema,
} from "@shared/schemas/openai.ts";
import {
    completedFunctionCalls,
    type ResponseFunctionCall,
    ResponseFunctionCallOutputSchema,
    ResponseFunctionCallSchema,
} from "@shared/schemas/response-function-items.ts";
import {
    type EventSourceMessage,
    EventSourceParserStream,
} from "eventsource-parser/stream";
import {
    formatFunctionCall,
    formatMcpCall,
    McpCallSchema,
} from "../agents/mcp.ts";
import { textProviderRejection } from "../errors.js";
import type { ChatCompletion, ChatMessage, ServiceError } from "../types.js";
import { createResponsesStreamUsageValidator } from "./stream.js";
import {
    failureUsage,
    isRefusalEvent,
    RESPONSE_TERMINAL_EVENT_TYPES,
    reportedFailure,
    responsesRefusal,
} from "./tracking.js";

type JsonObject = Record<string, unknown>;
type TextDeltaKind = "content" | "refusal" | "reasoning_content";

type ResponseItem = JsonObject & {
    type?: string;
    id?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    content?: JsonObject[];
    summary?: JsonObject[];
};

type ResponsesData = JsonObject & {
    id?: string;
    created_at?: number;
    model?: string;
    status?: string;
    incomplete_details?: { reason?: string };
    output?: ResponseItem[];
    usage?: unknown;
    error?: { code?: string; message?: string; status?: number };
};

function serviceError(
    message: string,
    requestUrl: URL,
    details?: unknown,
): ServiceError {
    const error = new Error(message) as ServiceError;
    error.status = 502;
    error.requestUrl = requestUrl;
    error.details = details;
    return error;
}

function positiveCount(value: unknown): number | undefined {
    return typeof value === "number" && Number.isInteger(value) && value > 0
        ? value
        : undefined;
}

function chatUsage(usage: ResponseUsage): JsonObject {
    const inputDetails = usage.input_tokens_details;
    const outputDetails = usage.output_tokens_details;
    // Perplexity reports built-in search calls here; Chat carries the count in
    // OpenRouter's usage field so billing reads one shape.
    const webSearches = positiveCount(
        (usage.tool_calls_details as JsonObject | undefined)?.search_web &&
            ((usage.tool_calls_details as JsonObject).search_web as JsonObject)
                .invocation,
    );
    return {
        ...(isObject(usage.cost) && typeof usage.cost.total_cost === "number"
            ? { cost: usage.cost.total_cost }
            : {}),
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        ...(inputDetails
            ? {
                  prompt_tokens_details: {
                      cached_tokens: inputDetails.cached_tokens ?? 0,
                      cache_write_tokens:
                          inputDetails.cache_write_tokens ??
                          positiveCount(
                              inputDetails.cache_creation_input_tokens,
                          ) ??
                          0,
                      ...(typeof inputDetails.cache_type === "string"
                          ? { cache_type: inputDetails.cache_type }
                          : {}),
                      audio_tokens: inputDetails.audio_tokens ?? 0,
                      image_tokens: inputDetails.image_tokens ?? 0,
                      video_tokens: inputDetails.video_tokens ?? 0,
                  },
              }
            : {}),
        ...(outputDetails
            ? {
                  completion_tokens_details: {
                      reasoning_tokens: outputDetails.reasoning_tokens ?? 0,
                      audio_tokens: outputDetails.audio_tokens ?? 0,
                      image_tokens: outputDetails.image_tokens ?? 0,
                      accepted_prediction_tokens:
                          outputDetails.accepted_prediction_tokens ?? 0,
                      rejected_prediction_tokens:
                          outputDetails.rejected_prediction_tokens ?? 0,
                  },
              }
            : {}),
        ...(webSearches
            ? { server_tool_use_details: { web_search_requests: webSearches } }
            : {}),
    };
}

/**
 * Chat `citations` and `search_results` from provider search items
 * (Perplexity), ordered by result ID so an inline [n] is `citations[n - 1]`.
 */
function searchSources(output: ResponseItem[]): JsonObject {
    const results = output
        .filter((item) => item.type === "search_results")
        .flatMap((item) => (Array.isArray(item.results) ? item.results : []))
        .filter(
            (result): result is JsonObject =>
                isObject(result) && typeof result.url === "string",
        )
        .sort((a, b) => Number(a.id) - Number(b.id));
    if (!results.length) return {};
    return {
        citations: results.map((result) => result.url),
        search_results: results.map(({ id: _id, ...result }) => result),
    };
}

function isObject(value: unknown): value is JsonObject {
    return Boolean(value) && typeof value === "object";
}

function finishReason(data: ResponsesData, hasToolCalls: boolean): string {
    if (data.status === "incomplete") {
        if (data.incomplete_details?.reason === "max_output_tokens") {
            return "length";
        }
        if (data.incomplete_details?.reason === "content_filter") {
            return "content_filter";
        }
        return "length";
    }
    return hasToolCalls ? "tool_calls" : "stop";
}

function responseMessage(output: ResponseItem[], requestUrl: URL): ChatMessage {
    const text: string[] = [];
    const refusals: string[] = [];
    const reasoning: string[] = [];
    const toolCalls: JsonObject[] = [];
    const seenUrls = new Set<string>();
    let functions: ReturnType<typeof completedFunctionCalls>;
    try {
        functions = completedFunctionCalls(output);
    } catch (error) {
        throw serviceError(
            "Responses provider returned malformed function items",
            requestUrl,
            error,
        );
    }

    for (const item of output) {
        if (item.type === "mcp_call") {
            const call = McpCallSchema.safeParse(item);
            if (!call.success) {
                throw serviceError(
                    "Responses provider returned a malformed MCP call",
                    requestUrl,
                );
            }
            if (
                call.data.status === "completed" ||
                call.data.status === "failed"
            )
                text.push(formatMcpCall(call.data, seenUrls));
            continue;
        }
        if (item.type === "reasoning") {
            for (const part of [
                ...(item.summary ?? []),
                ...(item.content ?? []),
            ]) {
                if (typeof part.text === "string") reasoning.push(part.text);
            }
            continue;
        }
        if (item.type === "message") {
            for (const part of item.content ?? []) {
                if (
                    part.type === "output_text" &&
                    typeof part.text === "string"
                ) {
                    text.push(part.text);
                } else if (
                    part.type === "refusal" &&
                    typeof part.refusal === "string"
                ) {
                    refusals.push(part.refusal);
                }
            }
            continue;
        }
        if (item.type === "function_call") {
            const call = functions.calls.get(item.call_id ?? "");
            if (!call || functions.results.has(call.call_id)) continue;
            toolCalls.push({
                id: call.call_id,
                type: "function",
                function: {
                    name: call.name,
                    arguments: call.arguments,
                },
            });
        } else if (item.type === "function_call_output") {
            const call = functions.calls.get(item.call_id ?? "");
            const result = functions.results.get(item.call_id ?? "");
            if (call && result)
                text.push(formatFunctionCall(call, result, seenUrls));
        }
    }

    return {
        role: "assistant",
        content: text.length ? text.join("") : null,
        ...(refusals.length ? { refusal: refusals.join("") } : {}),
        ...(reasoning.length
            ? { reasoning_content: reasoning.join("\n") }
            : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    };
}

export function responsesToChatCompletion(
    value: unknown,
    requestedModel: string,
    requestUrl: URL,
    options: { requireUsage?: boolean } = {},
): ChatCompletion {
    if (!value || typeof value !== "object") {
        throw serviceError(
            "Responses provider returned invalid JSON",
            requestUrl,
        );
    }
    const data = value as ResponsesData;
    if (data.status === "failed" || data.error) {
        // Error bodies can be returned to callers. Keep accounting private.
        const reported = reportedFailure({ response: data });
        throw Object.assign(
            serviceError(
                reported.error.message ??
                    "Responses provider failed the request",
                requestUrl,
                reported,
            ),
            { unbilledUsage: failureUsage({ response: data }) },
            responsesRefusal(data) ?? textProviderRejection(reported),
        );
    }
    if (
        !Array.isArray(data.output) ||
        !["completed", "incomplete"].includes(data.status ?? "")
    ) {
        throw Object.assign(
            serviceError(
                "Responses provider returned an invalid terminal response",
                requestUrl,
            ),
            { unbilledUsage: data.usage },
            responsesRefusal(data),
        );
    }
    const usage = ResponseUsageSchema.nullish().safeParse(data.usage);
    if (!usage.success || (options.requireUsage !== false && !usage.data)) {
        throw Object.assign(
            serviceError(
                "Responses provider returned an invalid response or omitted usage",
                requestUrl,
            ),
            responsesRefusal(data),
        );
    }

    let message: ChatMessage;
    try {
        message = responseMessage(data.output, requestUrl);
    } catch (error) {
        if (error instanceof Error)
            Object.assign(
                error,
                { unbilledUsage: usage.data },
                responsesRefusal(data),
            );
        throw error;
    }
    return withUpstreamRequestUrl(
        {
            id: data.id ?? `chatcmpl-${crypto.randomUUID()}`,
            object: "chat.completion",
            created: data.created_at ?? Math.floor(Date.now() / 1000),
            model: data.model ?? requestedModel,
            choices: [
                {
                    index: 0,
                    message,
                    finish_reason: finishReason(
                        data,
                        Boolean(message.tool_calls?.length),
                    ),
                },
            ],
            ...(usage.data ? { usage: chatUsage(usage.data) } : {}),
            ...searchSources(data.output),
        },
        requestUrl,
    );
}

function dataEvent(value: unknown): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
        `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`,
    );
}

function withUpstreamRequestUrl(
    completion: ChatCompletion,
    requestUrl: URL,
): ChatCompletion {
    Object.defineProperty(completion, "upstreamRequestUrl", {
        value: requestUrl,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return completion;
}

/**
 * How long a stream may stay silent so a failure before any output can still
 * reach the fallback loop. Cloudflare ends a subrequest that has no response
 * headers after ~125 s, so a long reasoning phase must open its stream first.
 */
const OPENING_HOLD_MS = 60_000;

export function responsesToChatStream(
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
    requestedModel: string,
    options: { requireUsage?: boolean } = {},
): ReadableStream<Uint8Array<ArrayBuffer>> {
    let id = `chatcmpl-${crypto.randomUUID()}`;
    let created = Math.floor(Date.now() / 1000);
    let model = requestedModel;
    let roleSent = false;
    let opening: ReturnType<typeof setTimeout> | undefined;
    let terminal = false;
    let processingItem = false;
    let rejectedItem: string | undefined;
    let refused = false;
    // A terminal answer may still fail validation while converting its tools.
    let terminalUsage: ResponseUsage | null | undefined;
    const functionCalls = new Map<string, ResponseFunctionCall>();
    const functionResultsSent = new Set<string>();
    const mcpCallsSent = new Set<string>();
    const seenUrls = new Set<string>();
    const textSent: Record<TextDeltaKind, Map<string, string>> = {
        content: new Map(),
        refusal: new Map(),
        reasoning_content: new Map(),
    };

    const chunk = (delta: JsonObject, finishReason: string | null = null) =>
        dataEvent({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
            usage: null,
        });
    const ensureRole = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
    ) => {
        if (roleSent) return;
        clearTimeout(opening);
        controller.enqueue(chunk({ role: "assistant", content: "" }));
        roleSent = true;
    };
    const fail = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        message: string,
        code = "upstream_error",
        status?: number,
        reportedUsage: unknown = terminalUsage,
        errorType?: string,
        retryAfter?: string,
    ) => {
        if (terminal) return;
        // An output item can fail before the provider reports its usage.
        if (processingItem) {
            rejectedItem = message;
            return;
        }
        clearTimeout(opening);
        // Nothing was sent yet, so this error decides whether to fall back.
        if (refused && !roleSent) {
            message = "The model declined this request";
            code = "content_filter";
        }
        const usage = ResponseUsageSchema.safeParse(reportedUsage);
        controller.enqueue(
            dataEvent({
                error: {
                    message,
                    type: "upstream_error",
                    code,
                    status,
                    error_type: errorType,
                    retry_after: retryAfter,
                },
                ...(usage.success && { unbilledUsage: chatUsage(usage.data) }),
            }),
        );
        terminal = true;
    };
    const emitTextDelta = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        kind: TextDeltaKind,
        key: string,
        delta: string,
    ) => {
        if (!delta) return;
        ensureRole(controller);
        controller.enqueue(chunk({ [kind]: delta }));
        textSent[kind].set(key, (textSent[kind].get(key) ?? "") + delta);
    };
    const emitTextDone = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        kind: TextDeltaKind,
        key: string,
        full: unknown,
    ) => {
        if (typeof full !== "string") return;
        const sent = textSent[kind].get(key) ?? "";
        if (full.startsWith(sent)) {
            emitTextDelta(controller, kind, key, full.slice(sent.length));
        }
    };
    const recordToolCall = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        item: ResponseItem,
    ) => {
        const call = ResponseFunctionCallSchema.safeParse(item);
        if (!call.success || functionCalls.has(call.data.call_id)) {
            fail(
                controller,
                "Responses provider returned a malformed function call",
            );
            return;
        }
        functionCalls.set(call.data.call_id, call.data);
    };
    const emitFunctionResult = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        item: ResponseItem,
    ) => {
        const result = ResponseFunctionCallOutputSchema.safeParse(item);
        const call = result.success
            ? functionCalls.get(result.data.call_id)
            : undefined;
        if (
            !result.success ||
            !call ||
            (result.data.status && result.data.status !== "completed") ||
            (call.status && call.status !== "completed")
        ) {
            fail(
                controller,
                "Responses provider returned an invalid or unmatched function result",
            );
            return;
        }
        if (functionResultsSent.has(result.data.call_id)) return;
        functionResultsSent.add(result.data.call_id);
        ensureRole(controller);
        controller.enqueue(
            chunk({ content: formatFunctionCall(call, result.data, seenUrls) }),
        );
    };
    const emitMcpCall = (
        controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
        item: ResponseItem,
    ) => {
        const call = McpCallSchema.safeParse(item);
        if (!call.success) {
            fail(
                controller,
                "Responses provider returned a malformed MCP call",
            );
            return;
        }
        if (
            !["completed", "failed"].includes(call.data.status) ||
            mcpCallsSent.has(call.data.id)
        )
            return;
        mcpCallsSent.add(call.data.id);
        ensureRole(controller);
        controller.enqueue(
            chunk({ content: formatMcpCall(call.data, seenUrls) }),
        );
    };
    return source
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(
            new TransformStream<string, string>({
                transform(data, controller) {
                    controller.enqueue(data);
                },
                flush(controller) {
                    controller.enqueue("\n\n");
                },
            }),
        )
        .pipeThrough(new EventSourceParserStream())
        .pipeThrough(
            new TransformStream<EventSourceMessage, Uint8Array<ArrayBuffer>>({
                start(controller) {
                    opening = setTimeout(() => {
                        try {
                            ensureRole(controller);
                        } catch {
                            // The stream was cancelled or reset meanwhile.
                        }
                    }, OPENING_HOLD_MS);
                },
                // Runs on a cancelled reader and on an upstream reset.
                cancel() {
                    clearTimeout(opening);
                },
                transform(event, controller) {
                    if (terminal || event.data === "[DONE]") return;
                    let payload: JsonObject;
                    try {
                        payload = JSON.parse(event.data) as JsonObject;
                    } catch {
                        if (event.event?.startsWith("response.")) {
                            fail(
                                controller,
                                "Responses provider returned malformed SSE",
                            );
                        }
                        return;
                    }
                    const type =
                        typeof payload.type === "string"
                            ? payload.type
                            : event.event;

                    refused ||= isRefusalEvent(payload, type);
                    // The provider's own failure outranks a malformed item.
                    const failed =
                        type === "response.failed" || type === "error";
                    if (rejectedItem && !failed) {
                        if (type && RESPONSE_TERMINAL_EVENT_TYPES.has(type)) {
                            fail(
                                controller,
                                rejectedItem,
                                "upstream_error",
                                undefined,
                                failureUsage(payload),
                            );
                        }
                        return;
                    }
                    if (type === "response.created") {
                        const response = (payload.response ??
                            {}) as ResponsesData;
                        id = response.id ?? id;
                        created = response.created_at ?? created;
                        model = response.model ?? model;
                        return;
                    }
                    if (type === "response.output_text.delta") {
                        if (typeof payload.delta === "string") {
                            emitTextDelta(
                                controller,
                                "content",
                                `${String(payload.item_id ?? "")}:${String(payload.content_index ?? 0)}`,
                                payload.delta,
                            );
                        }
                        return;
                    }
                    if (type === "response.output_text.done") {
                        emitTextDone(
                            controller,
                            "content",
                            `${String(payload.item_id ?? "")}:${String(payload.content_index ?? 0)}`,
                            payload.text,
                        );
                        return;
                    }
                    if (type === "response.refusal.delta") {
                        if (typeof payload.delta === "string") {
                            emitTextDelta(
                                controller,
                                "refusal",
                                `${String(payload.item_id ?? "")}:${String(payload.content_index ?? 0)}`,
                                payload.delta,
                            );
                        }
                        return;
                    }
                    if (type === "response.refusal.done") {
                        emitTextDone(
                            controller,
                            "refusal",
                            `${String(payload.item_id ?? "")}:${String(payload.content_index ?? 0)}`,
                            payload.refusal,
                        );
                        return;
                    }
                    if (
                        type === "response.reasoning_text.delta" ||
                        type === "response.reasoning_summary_text.delta"
                    ) {
                        if (typeof payload.delta === "string") {
                            const summary = type.includes("summary");
                            emitTextDelta(
                                controller,
                                "reasoning_content",
                                `${String(payload.item_id ?? "")}:${summary ? "s" : "r"}${String(summary ? (payload.summary_index ?? 0) : (payload.content_index ?? 0))}`,
                                payload.delta,
                            );
                        }
                        return;
                    }
                    if (
                        type === "response.reasoning_text.done" ||
                        type === "response.reasoning_summary_text.done"
                    ) {
                        const summary = type.includes("summary");
                        emitTextDone(
                            controller,
                            "reasoning_content",
                            `${String(payload.item_id ?? "")}:${summary ? "s" : "r"}${String(summary ? (payload.summary_index ?? 0) : (payload.content_index ?? 0))}`,
                            payload.text,
                        );
                        return;
                    }
                    if (type === "response.output_item.done") {
                        processingItem = true;
                        const item = (payload.item ?? {}) as ResponseItem;
                        if (item.type === "mcp_call") {
                            emitMcpCall(controller, item);
                        } else if (item.type === "function_call") {
                            recordToolCall(controller, item);
                        } else if (item.type === "function_call_output") {
                            emitFunctionResult(controller, item);
                        } else if (item.type === "message") {
                            for (const [index, part] of (
                                item.content ?? []
                            ).entries()) {
                                if (part.type === "output_text") {
                                    emitTextDone(
                                        controller,
                                        "content",
                                        `${item.id ?? ""}:${index}`,
                                        part.text,
                                    );
                                } else if (part.type === "refusal") {
                                    emitTextDone(
                                        controller,
                                        "refusal",
                                        `${item.id ?? ""}:${index}`,
                                        part.refusal,
                                    );
                                }
                            }
                        }
                        processingItem = false;
                        return;
                    }
                    if (failed) {
                        const { error, error_type } = reportedFailure(payload);
                        fail(
                            controller,
                            error.message ?? "The model request failed",
                            error.code ?? "upstream_error",
                            typeof payload.status === "number"
                                ? payload.status
                                : undefined,
                            failureUsage(payload),
                            error_type,
                            typeof payload.retry_after === "string" &&
                                /^\d+$/.test(payload.retry_after)
                                ? payload.retry_after
                                : undefined,
                        );
                        return;
                    }
                    if (
                        type !== "response.completed" &&
                        type !== "response.incomplete"
                    ) {
                        return;
                    }

                    const response = (payload.response ?? {}) as ResponsesData;
                    const usage = ResponseUsageSchema.nullish().safeParse(
                        response.usage,
                    );
                    if (
                        !payload.response ||
                        !usage.success ||
                        (options.requireUsage !== false && !usage.data)
                    ) {
                        fail(
                            controller,
                            "Responses provider omitted valid terminal usage",
                            "usage_missing",
                        );
                        return;
                    }
                    terminalUsage = usage.data;
                    id = response.id ?? id;
                    created = response.created_at ?? created;
                    model = response.model ?? model;
                    let functions: ReturnType<typeof completedFunctionCalls>;
                    try {
                        functions = completedFunctionCalls(
                            response.output ?? [],
                        );
                    } catch {
                        fail(
                            controller,
                            "Responses provider returned malformed function items",
                        );
                        return;
                    }
                    for (const call of functions.calls.values()) {
                        functionCalls.set(call.call_id, call);
                    }
                    for (const item of response.output ?? []) {
                        if (!item || typeof item !== "object") continue;
                        if (item.type === "mcp_call") {
                            emitMcpCall(controller, item);
                            if (terminal) return;
                            continue;
                        }
                        if (item.type === "function_call_output") {
                            emitFunctionResult(controller, item);
                            if (terminal) return;
                            continue;
                        }
                        if (item.type === "message") {
                            for (const [index, part] of (
                                item.content ?? []
                            ).entries()) {
                                if (part.type === "output_text") {
                                    emitTextDone(
                                        controller,
                                        "content",
                                        `${item.id ?? ""}:${index}`,
                                        part.text,
                                    );
                                } else if (part.type === "refusal") {
                                    emitTextDone(
                                        controller,
                                        "refusal",
                                        `${item.id ?? ""}:${index}`,
                                        part.refusal,
                                    );
                                }
                            }
                            continue;
                        }
                        if (item.type === "reasoning") {
                            for (const [index, part] of (
                                item.summary ?? []
                            ).entries()) {
                                emitTextDone(
                                    controller,
                                    "reasoning_content",
                                    `${item.id ?? ""}:s${index}`,
                                    part.text,
                                );
                            }
                            for (const [index, part] of (
                                item.content ?? []
                            ).entries()) {
                                emitTextDone(
                                    controller,
                                    "reasoning_content",
                                    `${item.id ?? ""}:r${index}`,
                                    part.text,
                                );
                            }
                        }
                    }
                    ensureRole(controller);
                    // A later result turns a function call into server-executed
                    // history. Do not expose it to a client before we know.
                    let toolIndex = 0;
                    for (const call of functions.calls.values()) {
                        if (functionResultsSent.has(call.call_id)) continue;
                        controller.enqueue(
                            chunk({
                                tool_calls: [
                                    {
                                        index: toolIndex++,
                                        id: call.call_id,
                                        type: "function",
                                        function: {
                                            name: call.name,
                                            arguments: call.arguments,
                                        },
                                    },
                                ],
                            }),
                        );
                    }
                    controller.enqueue(
                        dataEvent({
                            id,
                            object: "chat.completion.chunk",
                            created,
                            model,
                            choices: [
                                {
                                    index: 0,
                                    delta: {},
                                    finish_reason: finishReason(
                                        response,
                                        toolIndex > 0,
                                    ),
                                },
                            ],
                            ...searchSources(response.output ?? []),
                        }),
                    );
                    if (usage.data)
                        controller.enqueue(
                            dataEvent({
                                id,
                                object: "chat.completion.chunk",
                                created,
                                model,
                                choices: [],
                                usage: chatUsage(usage.data),
                            }),
                        );
                    controller.enqueue(dataEvent("[DONE]"));
                    terminal = true;
                },
                flush(controller) {
                    if (!terminal) {
                        fail(
                            controller,
                            rejectedItem ??
                                "Responses provider ended unexpectedly before completion",
                        );
                    }
                },
            }),
        );
}

/**
 * Close instead of erroring when the provider resets after its terminal
 * event: an error would discard converted events not yet read, [DONE] among
 * them. A reset after a refusal also closes, so the converter reports the
 * refusal and not a lost connection, which would try the backup. Bytes pass
 * through unchanged; the converter still judges every event and reports its
 * own errors.
 */
function endAfterTerminal(
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const validator = createResponsesStreamUsageValidator();
    const reader = source.getReader();
    const observe = (chunk: Uint8Array) => {
        try {
            validator.feed(chunk);
        } catch {}
    };
    let endsWithCR = false;
    return new ReadableStream({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (!done) {
                    observe(value);
                    endsWithCR = value.at(-1) === 13;
                    controller.enqueue(value);
                    return;
                }
                reader.releaseLock();
                controller.close();
            } catch (error) {
                reader.releaseLock();
                // The input has ended, so a final CR is a whole line end.
                if (endsWithCR) observe(new Uint8Array([10]));
                if (!validator.ended && !validator.suppressOutput) {
                    // Inspect the tail for a failure even without a separator.
                    // A reset cannot turn an unfinished success into billable usage.
                    observe(new TextEncoder().encode("\n\n"));
                    if (!validator.failed) {
                        if (!validator.refused) throw error;
                        if (validator.ended) {
                            throw Object.assign(
                                new Error("The model declined this request"),
                                textProviderRejection({
                                    code: "content_filter",
                                }),
                            );
                        }
                    }
                }
                controller.close();
            }
        },
        async cancel(reason) {
            // Nothing is left to stop when the provider has already reset.
            await reader.cancel(reason).catch(() => {});
            reader.releaseLock();
        },
    });
}

export function streamingChatCompletion(
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
    model: string,
    requestUrl: URL,
): ChatCompletion {
    return withUpstreamRequestUrl(
        {
            id: `chatcmpl-${crypto.randomUUID()}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            stream: true,
            responseStream: responsesToChatStream(
                endAfterTerminal(source),
                model,
            ),
            choices: [{ index: 0, delta: {}, finish_reason: null }],
        },
        requestUrl,
    );
}
