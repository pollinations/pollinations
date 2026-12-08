import { collectUpstreamHeaders, remapUpstreamStatus } from "@shared/error.ts";
import type { CreateResponseRequest } from "@shared/schemas/openai.ts";
import { createParser } from "eventsource-parser";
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
import { RESPONSE_TERMINAL_EVENT_TYPES } from "./tracking.js";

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
    serviceTier?: string;
    imageConversionModel?: string;
    reasoningEffortOverride?: string;
    /**
     * The reasoning effort the model's own transform maps the caller's value
     * to — the same remap the Chat pipeline applies (#19789) but which this
     * native path used to skip, so providers received the rejected levels
     * raw. `null` means the transform strips the parameter entirely (the
     * deployment 500s on it); `undefined` leaves the request untouched (the
     * caller sent no effort, or the model has no transform).
     */
    reasoningEffort?: string | null;
    /**
     * Ask for a stream even when the caller wants JSON. Cloudflare ends a
     * subrequest to Azure that has no response headers after ~125 s, and a
     * long JSON answer only sends them at the end.
     */
    streamUpstream?: true;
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
        ...(typeof config.serviceTier === "string"
            ? { serviceTier: config.serviceTier }
            : {}),
        headers: authHeader,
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

/**
 * The reasoning effort the model's own transform maps the caller's value to —
 * the same remap the Chat pipeline applies before its provider call
 * (#19789) but which the native Responses path used to skip entirely, so
 * the effort levels providers reject reached these same deployments raw.
 * `null` means the transform strips the parameter entirely (the deployment
 * 500s on it); `undefined` means leave the request untouched (the caller
 * sent no effort, or the model has no transform).
 */
export async function responsesReasoningEffortRemap(
    modelId: string,
    request: CreateResponseRequest,
): Promise<string | null | undefined> {
    const effort = reasoningEffort(request);
    if (effort === undefined) return undefined;
    const modelDef = findModelByName(modelId);
    if (!modelDef) return undefined;
    // Resolve through the full model machinery first — the declarative
    // reasoningEffortMap field the #19789 family moved to (reading the raw
    // transform alone would echo the caller's raw level for map-remapped
    // models)…
    const resolved = resolveModelConfig([], {
        model: modelId,
        reasoning_effort: effort,
    }).options;
    let value: string | undefined =
        typeof resolved.reasoning_effort === "string"
            ? resolved.reasoning_effort
            : undefined;
    // …then the model's own transform (stripReasoning / capability caps on
    // models that still encode the policy there).
    if (modelDef.transform) {
        const transformed = await modelDef.transform([], {
            model: modelId,
            reasoning_effort: value,
        });
        value =
            typeof transformed.options.reasoning_effort === "string"
                ? transformed.options.reasoning_effort
                : undefined;
    }
    if (value === effort) return undefined;
    return value === undefined ? null : value;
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

/** The response object carried by a Responses stream's terminal event. */
async function finalStreamResponse(
    response: Response,
    requestUrl: URL,
): Promise<unknown> {
    let final: unknown;
    let failure: Record<string, unknown> | undefined;
    const parser = createParser({
        onEvent(message) {
            const event = parseJson(message.data);
            if (!isPlainObject(event)) return;
            const type = event.type ?? message.event;
            if (type === "error") failure = event;
            if (RESPONSE_TERMINAL_EVENT_TYPES.has(String(type))) {
                final = event.response;
            }
        },
    });
    parser.feed(await response.text());
    if (final !== undefined) return final;
    const error = new Error(
        failure
            ? errorMessage(failure, response)
            : "Responses provider stream ended without a final response",
    ) as ServiceError;
    error.status = 502;
    error.requestUrl = requestUrl;
    error.details = failure;
    error.upstreamHeaders = collectUpstreamHeaders(response.headers);
    throw Object.assign(error, textProviderRejection(failure));
}

export async function callDirectResponses(
    request: CreateResponseRequest,
    target: DirectResponsesTarget,
    fetcher: typeof fetch = fetch,
): Promise<{ response: Response; requestUrl: URL }> {
    if (target.streamUpstream && !request.stream) {
        const result = await callDirectResponses(
            { ...request, stream: true },
            target,
            fetcher,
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
        );
        let index = 0;
        request = {
            ...request,
            input: request.input.map((item) =>
                isPlainObject(item) ? transformed.messages[index++] : item,
            ),
        };
    }

    let response: Response;
    try {
        const body = JSON.stringify(
            buildDirectResponsesRequestBody(request, target),
        );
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
        response = await fetcher(target.endpoint, {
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
        const error = new Error(
            errorMessage(details, response),
        ) as ServiceError;
        error.status = target.callerFacingStatus
            ? response.status
            : remapUpstreamStatus(response.status);
        error.upstreamStatus = response.status;
        error.details = details;
        error.responseBody = text;
        error.requestUrl = requestUrl;
        error.upstreamHeaders = collectUpstreamHeaders(response.headers);
        if (!target.callerFacingStatus)
            Object.assign(error, textProviderRejection(details));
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
    return { response, requestUrl };
}
