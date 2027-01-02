import {
    collectUpstreamHeaders,
    remapUpstreamStatus,
    UpstreamError,
    upstreamRequestId,
} from "@shared/error.ts";
import {
    type CreateResponseRequest,
    CreateResponseResponseSchema,
} from "@shared/schemas/openai.ts";
import { createParser } from "eventsource-parser";
import { CONTENT_POLICY_STATUS } from "../../image/utils/contentModeration.ts";
import {
    type BedrockCredentials,
    bedrockCredentials,
    signBedrockHeaders,
} from "../auth/bedrock.js";
import { findModelByName } from "../availableModels.js";
import { textProviderRejection } from "../errors.js";
import { imageUrlToBase64Transform } from "../transforms/imageUrlToBase64Transform.js";
import type { ChatMessage, ServiceError, TransformOptions } from "../types.js";
import { resolveModelConfig } from "../utils/modelResolver.js";
import { isPlainObject } from "../utils/objectCleaners.js";
import { buildDirectResponsesRequestBody } from "./request.js";
import { outputItemValidator, validFunctionOutput } from "./stream.js";
import {
    failureUsage,
    isRefusalEvent,
    RESPONSE_TERMINAL_EVENT_TYPES,
    reportedFailure,
    responsesRefusal,
} from "./tracking.js";
import { fetchVercelSonar } from "./vercelSonar.js";

type JsonObject = Record<string, unknown>;

export type DirectResponsesTarget = {
    authConfigured: boolean;
    /** Managed agents run on this gateway, so their statuses are already caller-facing. */
    callerFacingStatus?: true;
    disableReasoningForForcedTools?: true;
    endpoint: string;
    headers: Record<string, string>;
    aws?: BedrockCredentials;
    model: string;
    defaults: JsonObject;
    minOutputTokens?: number;
    outputTokenFloor?: number;
    serviceTier?: string;
    imageConversionModel?: string;
    reasoningEffortOverride?: string;
    /**
     * Ask for a stream even when the caller wants JSON. Cloudflare ends a
     * subrequest to Azure that has no response headers after ~125 s, and a
     * long JSON answer only sends them at the end.
     */
    streamUpstream?: true;
    vercelSonar?: true;
};

/** Build a Responses target from an already-resolved model configuration. */
export function responsesTargetFromConfig(
    model: string,
    config: Record<string, unknown>,
): DirectResponsesTarget | null {
    const endpoint = config.responsesEndpoint;
    if (typeof endpoint !== "string") return null;

    const authKey = config.authKey;
    const aws = bedrockCredentials(config);
    const authHeader: Record<string, string> =
        typeof authKey !== "string" || !authKey
            ? {}
            : config.responsesAuthHeader === "api-key"
              ? { "api-key": authKey }
              : { Authorization: `Bearer ${authKey}` };
    const chatDefaults = isPlainObject(config.defaultOptions)
        ? config.defaultOptions
        : {};

    return {
        authConfigured:
            !!aws || (typeof authKey === "string" && authKey.length > 0),
        ...(aws ? { aws } : {}),
        ...(config.responsesDisableReasoningForForcedTools === true
            ? { disableReasoningForForcedTools: true as const }
            : {}),
        endpoint,
        ...(typeof config.outputTokenFloor === "number"
            ? { outputTokenFloor: config.outputTokenFloor }
            : {}),
        ...(typeof config.minOutputTokens === "number"
            ? { minOutputTokens: config.minOutputTokens }
            : {}),
        ...(typeof config.serviceTier === "string"
            ? { serviceTier: config.serviceTier }
            : {}),
        headers: authHeader,
        ...(config.vercelSonar === true ? { vercelSonar: true } : {}),
        model,
        ...(config.requiresBase64ImageUrls === true
            ? { imageConversionModel: model }
            : {}),
        ...(config.responsesStreamUpstream === true
            ? { streamUpstream: true as const }
            : {}),
        defaults: {
            // Request fields the route always sends unless the caller sets them.
            ...(isPlainObject(config.responsesDefaults)
                ? config.responsesDefaults
                : {}),
            ...(chatDefaults.provider === undefined
                ? {}
                : { provider: chatDefaults.provider }),
            ...(chatDefaults.providerOptions === undefined
                ? {}
                : { providerOptions: chatDefaults.providerOptions }),
            ...(chatDefaults.max_tokens === undefined
                ? {}
                : { max_output_tokens: chatDefaults.max_tokens }),
        },
    };
}

function reasoningEffort(request: CreateResponseRequest): string | undefined {
    const effort = request.reasoning?.effort;
    return typeof effort === "string" ? effort : undefined;
}

/** Resolve a direct Responses target without ever falling back to Portkey. */
export function resolveDirectResponsesTarget(
    modelId: string,
    request: CreateResponseRequest,
): DirectResponsesTarget | null {
    const modelDef = findModelByName(modelId);
    if (!modelDef) return null;

    const effort = reasoningEffort(request);
    const options: TransformOptions = {
        model: modelId,
        reasoning_effort: effort,
    };
    const resolved = resolveModelConfig([], options).options;
    const config = resolved.modelConfig ?? {};
    const target = responsesTargetFromConfig(String(resolved.model), config);
    if (!target) return null;
    if (target.imageConversionModel) target.imageConversionModel = modelId;
    if (effort !== undefined && resolved.reasoning_effort !== effort) {
        target.reasoningEffortOverride = resolved.reasoning_effort;
    }
    return target;
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

function errorMessage(details: unknown, response: Response): string {
    if (details && typeof details === "object") {
        const nested = (details as { error?: unknown }).error;
        if (nested && typeof nested === "object") {
            const message = (nested as { message?: unknown }).message;
            if (typeof message === "string" && message) return message;
        }
        const message = (details as { message?: unknown }).message;
        if (typeof message === "string" && message) return message;
    }
    if (typeof details === "string" && details) return details;
    return `${response.status} ${response.statusText}`;
}

export function invalidFunctionOutput(
    requestUrl: URL,
    response: Record<string, unknown>,
) {
    return Object.assign(
        new Error("Responses provider returned malformed function items"),
        {
            status: 502,
            requestUrl,
            unbilledUsage: response.usage,
        },
        responsesRefusal(response),
    );
}

/** The response object carried by a Responses stream's terminal event. */
async function finalStreamResponse(
    response: Response,
    requestUrl: URL,
): Promise<unknown> {
    const validItem = outputItemValidator();
    let rejectedItem = false;
    let refused = false;
    let final: unknown;
    let failure: Record<string, unknown> | undefined;
    const parser = createParser({
        onEvent(message) {
            const event = parseJson(message.data);
            if (!isPlainObject(event)) return;
            const type = event.type ?? message.event;
            refused ||= isRefusalEvent(
                event,
                typeof type === "string" ? type : undefined,
            );
            if (type === "response.output_item.done" && !rejectedItem)
                rejectedItem = !validItem(event.item);
            if (
                type === "error" ||
                (type === "response.failed" && !event.response)
            )
                failure = event;
            if (RESPONSE_TERMINAL_EVENT_TYPES.has(String(type))) {
                final =
                    type === "response.failed" && isPlainObject(event.response)
                        ? {
                              ...event.response,
                              ...reportedFailure(event),
                              usage:
                                  failureUsage(event) ?? event.response.usage,
                          }
                        : event.response;
            }
        },
    });
    const decoder = new TextDecoder();
    let readError: unknown;
    try {
        const reader = response.body?.getReader();
        while (reader) {
            const { value, done } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
        }
    } catch (error) {
        readError = error;
    }
    // Match the streaming adapter: accept a final event closed by EOF.
    parser.feed(`${decoder.decode()}\n\n`);
    parser.reset({ consume: true });
    // A reset after the provider's verdict must not hide it, or a refusal
    // would look like a lost connection and try the backup.
    if (readError && !refused && final === undefined && !failure)
        throw readError;
    // The final event can omit a refusal that an earlier event announced.
    const answer = CreateResponseResponseSchema.safeParse(final).data;
    const usable =
        !rejectedItem &&
        (answer?.status === "completed" || answer?.status === "incomplete") &&
        !answer.error &&
        validFunctionOutput(answer.output);
    if (refused && !usable && !responsesRefusal(final)) {
        const details = { error: { code: "content_filter" } };
        const source = isPlainObject(final) ? final : failure;
        throw Object.assign(
            new Error("The model declined this request"),
            {
                requestUrl,
                details,
                upstreamHeaders: collectUpstreamHeaders(response.headers),
                unbilledUsage: source && failureUsage(source),
            },
            textProviderRejection(details),
        );
    }
    // Keep an explicit provider refusal authoritative. Reclassifying it as
    // malformed output would turn an unbilled policy failure into a retry.
    if (
        rejectedItem &&
        isPlainObject(final) &&
        final.status !== "failed" &&
        !final.error
    ) {
        throw invalidFunctionOutput(requestUrl, final);
    }
    if (final !== undefined) return final;
    const reported = failure && reportedFailure(failure);
    const error = new Error(
        reported
            ? errorMessage(reported, response)
            : "Responses provider stream ended without a final response",
    ) as ServiceError;
    error.status = 502;
    error.requestUrl = requestUrl;
    // Error bodies can be returned to callers. Keep accounting private.
    error.details = reported;
    error.upstreamHeaders = collectUpstreamHeaders(response.headers);
    throw Object.assign(
        error,
        { unbilledUsage: failure && failureUsage(failure) },
        textProviderRejection(reported),
    );
}

export async function callDirectResponses(
    request: CreateResponseRequest,
    target: DirectResponsesTarget,
    fetcher: typeof fetch = fetch,
    inlineFileBytes?: number,
): Promise<{ response: Response; requestUrl: URL; requestId?: string }> {
    const floor = target.outputTokenFloor;
    const limit = request.max_output_tokens;
    if (
        floor !== undefined &&
        limit != null &&
        Number.isInteger(limit) &&
        limit > 0 &&
        limit < floor
    ) {
        console.info("Raised output token limit", {
            model: target.model,
            limit,
            minimum: floor,
        });
        request = { ...request, max_output_tokens: floor };
    }
    const minimum = target.minOutputTokens ?? floor;
    if (
        minimum !== undefined &&
        request.max_output_tokens != null &&
        request.max_output_tokens < minimum
    ) {
        throw new UpstreamError(400, {
            message: `This route requires an output token limit of at least ${minimum}`,
            errorCode: "output_token_limit_exceeded",
        });
    }
    if (target.streamUpstream && !request.stream) {
        const result = await callDirectResponses(
            { ...request, stream: true },
            target,
            fetcher,
            inlineFileBytes,
        );
        const final = await finalStreamResponse(
            result.response,
            result.requestUrl,
        );
        return { ...result, response: Response.json(final) };
    }
    const requestUrl = new URL(target.endpoint);
    if (!target.authConfigured) {
        const error = new Error(
            `Responses credentials are not configured for model ${target.model}`,
        ) as ServiceError;
        error.status = 500;
        error.requestUrl = requestUrl;
        throw error;
    }

    if (target.imageConversionModel && Array.isArray(request.input)) {
        const transformed = await imageUrlToBase64Transform(
            request.input.filter(isPlainObject) as ChatMessage[],
            {
                requestedModel: target.imageConversionModel,
                modelConfig: { requiresBase64ImageUrls: true },
            },
            inlineFileBytes,
        );
        let index = 0;
        request = {
            ...request,
            input: request.input.map((item) =>
                isPlainObject(item) ? transformed.messages[index++] : item,
            ),
        };
    }

    const requestBody = buildDirectResponsesRequestBody(request, target);
    let response: Response;
    try {
        const body = JSON.stringify(requestBody);
        let headers: Record<string, string> = {
            "Content-Type": "application/json",
            ...target.headers,
        };
        if (target.aws) {
            headers = await signBedrockHeaders(
                requestUrl,
                body,
                headers,
                target.aws,
            );
        }
        response = target.vercelSonar
            ? await fetchVercelSonar(request, requestBody, target, fetcher)
            : await fetcher(target.endpoint, {
                  method: "POST",
                  redirect: "manual",
                  headers,
                  body,
              });
    } catch (thrown) {
        const error =
            thrown instanceof Error
                ? (thrown as ServiceError)
                : (new Error(String(thrown)) as ServiceError);
        error.status ??= 502;
        error.requestUrl = requestUrl;
        throw error;
    }

    if (!response.ok) {
        const text = await response.text();
        const details = parseJson(text);
        const failure = isPlainObject(details)
            ? reportedFailure(details, response.status)
            : details;
        const error = new Error(
            errorMessage(details, response),
        ) as ServiceError;
        error.status = target.callerFacingStatus
            ? response.status
            : remapUpstreamStatus(response.status);
        error.upstreamStatus = response.status;
        error.details = failure;
        error.responseBody = text;
        if (isPlainObject(details)) {
            const receipt = failureUsage(details) ?? details.usage;
            if (receipt) Object.assign(error, { unbilledUsage: receipt });
            // Preserve provider diagnostics byte-for-byte when no usage was sent.
            // Malformed receipts must stay out of public errors too.
            let hasUsage = false;
            const publicBody = JSON.stringify(details, (key, value) => {
                if (key !== "usage" && key !== "unbilledUsage") return value;
                hasUsage = true;
                return undefined;
            });
            if (hasUsage) error.responseBody = publicBody;
        }
        error.requestUrl = requestUrl;
        error.upstreamHeaders = collectUpstreamHeaders(response.headers);
        const rejection =
            textProviderRejection(failure, response.status) ??
            textProviderRejection(details, response.status);
        // Agent statuses are already public, but a refusal still needs its code.
        if (
            !target.callerFacingStatus ||
            rejection?.status === CONTENT_POLICY_STATUS
        )
            Object.assign(error, rejection);
        throw error;
    }
    if (request.stream && !response.body) {
        const error = new Error(
            "Responses provider returned an empty stream",
        ) as ServiceError;
        error.status = 502;
        error.requestUrl = requestUrl;
        throw error;
    }
    return {
        response,
        requestUrl,
        requestId: upstreamRequestId(response.headers),
    };
}
