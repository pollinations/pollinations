import type { CreateResponseRequest } from "@shared/schemas/openai.ts";
import { omitOldestImages } from "../omitOldestImages.ts";
import {
    cleanNullAndUndefined,
    isPlainObject,
} from "../utils/objectCleaners.js";
import type { DirectResponsesTarget } from "./client.js";

export class ResponsesInvalidRequestError extends Error {
    readonly details: {
        error: {
            message: string;
            type: "invalid_request_error";
            code: "unsupported_parameter";
            param: string | null;
        };
    };

    constructor(message: string, param: string | null = "model") {
        super(message);
        this.details = {
            error: {
                message,
                type: "invalid_request_error",
                code: "unsupported_parameter",
                param,
            },
        };
    }
}

function validateBreakpoint(
    item: Record<string, unknown>,
    param: string,
): void {
    const breakpoint = item.prompt_cache_breakpoint;
    if (
        isPlainObject(breakpoint) &&
        breakpoint.ttl !== undefined &&
        breakpoint.ttl !== "30m"
    ) {
        throw new ResponsesInvalidRequestError(
            "Only a 30m prompt cache breakpoint TTL is supported",
            param,
        );
    }
}

export function validateDirectResponsesRequest(
    request: CreateResponseRequest,
): void {
    for (const tool of request.tools ?? []) {
        validateBreakpoint(tool, "tools");
    }
    const pending: unknown[] = [request.input];
    while (pending.length > 0) {
        const value = pending.pop();
        if (Array.isArray(value)) {
            pending.push(...value);
            continue;
        }
        if (!value || typeof value !== "object") continue;
        const item = value as Record<string, unknown>;
        validateBreakpoint(item, "input");
        if (item.type === "item_reference") {
            throw new ResponsesInvalidRequestError(
                "Stored response items are not supported by the stateless Responses endpoint",
                "input",
            );
        }
        pending.push(...Object.values(item));
    }
}

/** Assistant messages, reasoning, compaction and tool calls; not tool outputs. */
function isModelOutput(item: unknown): boolean {
    if (!isPlainObject(item)) return false;
    return (
        item.role === "assistant" ||
        item.type === "reasoning" ||
        item.type === "compaction" ||
        (typeof item.type === "string" && item.type.endsWith("_call"))
    );
}

/**
 * Keeps a resent conversation within the model's image limit. Everything after
 * the last model output is new input, which is never dropped: if it exceeds
 * the limit by itself, the request is still over it and gets rejected.
 */
export function limitInputImages<T extends { input?: unknown }>(
    request: T,
    maxImages: number | undefined,
): T {
    if (maxImages === undefined || !Array.isArray(request.input))
        return request;
    return {
        ...request,
        input: omitOldestImages(request.input, maxImages, {
            image: "input_image",
            text: "input_text",
            newestFrom: request.input.findLastIndex(isModelOutput) + 1,
        }),
    };
}

export function buildDirectResponsesRequestBody(
    request: CreateResponseRequest,
    target: DirectResponsesTarget,
): Record<string, unknown> {
    const body: Record<string, unknown> = {
        ...target.defaults,
        ...request,
        model: target.model,
        // Only the route sets a processing tier; a caller's would change
        // what the provider charges us.
        service_tier: target.serviceTier,
        store: false,
    };
    delete body.safe;
    delete body.client_metadata;

    // A route's default effort applies even when the caller sends other
    // reasoning fields.
    const defaultReasoning = target.defaults.reasoning;
    const effort =
        target.reasoningEffortOverride ??
        request.reasoning?.effort ??
        (isPlainObject(defaultReasoning) ? defaultReasoning.effort : undefined);
    if (effort !== undefined) {
        body.reasoning = { ...request.reasoning, effort };
    }

    const toolChoice = body.tool_choice;
    if (
        target.disableReasoningForForcedTools &&
        (toolChoice === "required" || isPlainObject(toolChoice))
    ) {
        body.reasoning = {
            ...(isPlainObject(body.reasoning) ? body.reasoning : {}),
            effort: "none",
        };
    }

    // SDKs often serialize inert state fields. Do not forward them because
    // this endpoint has no Pollinations or provider-side response state.
    if (body.background === false) delete body.background;
    if (Array.isArray(body.include) && body.include.length === 0)
        delete body.include;
    if (
        Array.isArray(body.context_management) &&
        body.context_management.length === 0
    )
        delete body.context_management;
    if (!body.stream) delete body.stream_options;
    return cleanNullAndUndefined(body) as Record<string, unknown>;
}
