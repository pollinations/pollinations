import { UpstreamError } from "@shared/error.ts";
import {
    buildUsageHeaders,
    FALLBACK_TARGET_HEADER,
    hasExplicitPromptCacheHit,
    MODEL_USED_HEADER,
    PROMPT_CACHE_TYPE_HEADER,
    responsesUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import {
    type CreateResponseRequest,
    CreateResponseResponseSchema,
    type ResponseUsage,
} from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { withSafetyHeaders } from "@/middleware/safety.ts";
import type { StreamProtocol } from "@/middleware/track.ts";
import { fetchUserImage, MAX_IMAGE_SIZE, UserImageError } from "@/userImage.ts";
import { arrayBufferToBase64 } from "@/util.ts";
import {
    type FallbackCandidate,
    fallbackCandidates,
    formatFallbackTarget,
    isRetryableFallbackError,
    withModelFallback,
} from "../../fallback.ts";
import { textResponseStream } from "../../media/response-output.ts";
import { requireModelAttemptAccess } from "../../utils/generation-access.ts";
import { assertStreamContentType } from "../../utils/upstream-response.ts";
import { createPromptAgentResponsesClient } from "../agents/client.ts";
import { createCodeAgentResponsesClient } from "../agents/code-client.ts";
import { requireChatStreamUsage } from "../chat/usage.js";
import {
    communityEndpointFetch,
    communityEndpointModelConfig,
    limitCommunityBody,
} from "../communityEndpoint.js";
import { syncTextEnvironment } from "../environment.js";
import { textProviderRejection, throwTextError } from "../errors.js";
import {
    supportsTextRouteRequest,
    textCapabilityError,
} from "../fallbackCompatibility.js";
import { generateChatAttempt } from "../handler.ts";
import { mapInputParts } from "../omitOldestImages.ts";
import type { RequestData, ServiceError } from "../types.js";
import { isPlainObject } from "../utils/objectCleaners.js";
import {
    chatCompletionToResponse,
    chatStreamToResponsesStream,
    responsesToChatRequest,
} from "./adaptedChat.js";
import {
    callDirectResponses,
    type DirectResponsesTarget,
    invalidFunctionOutput,
    resolveDirectResponsesTarget,
    responsesTargetFromConfig,
} from "./client.js";
import { publicResponse, publicResponsesStream } from "./public.js";
import {
    limitInputImages,
    ResponsesInvalidRequestError,
    validateDirectResponsesRequest,
} from "./request.js";
import { applySafetyToResponseRequest } from "./safety.js";
import { requireResponsesStreamUsage, validFunctionOutput } from "./stream.js";
import { failureUsage, reportedFailure, responsesRefusal } from "./tracking.js";

type ResponsesContext = Context<Env>;

type DirectResponsesCandidate = FallbackCandidate & {
    responsesTarget?: DirectResponsesTarget;
    /** No Responses upstream: served through the Chat pipeline. */
    adapted?: true;
    originalIndex: number;
};

type DirectResponsesResult = Awaited<ReturnType<typeof callDirectResponses>> & {
    usage: ResponseUsage | null;
    failed?: boolean;
    /** Unfiltered body for billing. Adapted routes track the Chat body. */
    trackingBody?: ReadableStream | string;
};

function directResponsesCandidates(
    c: ResponsesContext,
    request: CreateResponseRequest,
): DirectResponsesCandidate[] {
    const targetFor = (
        candidate: FallbackCandidate,
    ): DirectResponsesTarget | null | undefined => {
        if (!candidate.communityEndpoint) {
            return resolveDirectResponsesTarget(candidate.id, request);
        }
        return candidate.communityEndpoint.api === "responses"
            ? undefined
            : null;
    };
    const supported: DirectResponsesCandidate[] = [];
    for (const [index, candidate] of fallbackCandidates(
        c.var.model,
    ).entries()) {
        if (
            !supportsTextRouteRequest(
                candidate.definition,
                request,
                index === 0,
            )
        ) {
            continue;
        }
        const target = targetFor(candidate);
        supported.push({
            ...candidate,
            ...(target ? { responsesTarget: target } : {}),
            ...(target === null ? { adapted: true as const } : {}),
            originalIndex: index,
        });
    }
    return supported;
}

async function responsesClientForAttempt(
    c: ResponsesContext,
    attempt: DirectResponsesCandidate,
): Promise<{ target: DirectResponsesTarget; fetcher?: typeof fetch }> {
    if (attempt.responsesTarget) return { target: attempt.responsesTarget };
    const endpoint = attempt.communityEndpoint;
    if (endpoint?.api !== "responses") {
        throw new ResponsesInvalidRequestError(
            `Model ${attempt.id} does not support the stateless Responses API`,
        );
    }
    const config = await communityEndpointModelConfig({
        endpoint,
        secret: c.env.BETTER_AUTH_SECRET,
        parentRequestId: c.get("requestId"),
        parentApiKeyId: c.var.auth?.apiKey?.id,
        parentRun: c.var.auth?.agentRun,
    });
    if (endpoint.type === "prompt_agent" || endpoint.type === "code_agent") {
        const apiKey = config.authKey;
        if (typeof apiKey !== "string" || !apiKey) {
            throw new Error("Managed agent request has no agent run token");
        }
        return endpoint.type === "prompt_agent"
            ? createPromptAgentResponsesClient(c, endpoint, apiKey)
            : createCodeAgentResponsesClient(c, endpoint, apiKey);
    }
    const target = responsesTargetFromConfig(endpoint.upstreamModel, config);
    if (!target) {
        throw new ResponsesInvalidRequestError(
            `Model ${attempt.id} does not support the stateless Responses API`,
        );
    }
    return { target, fetcher: communityEndpointFetch };
}

/**
 * Run one candidate through the Chat pipeline. Billing reads the validated
 * Chat output, exactly as on /v1/chat/completions; the client gets Responses.
 */
async function callAdaptedChat(
    c: ResponsesContext,
    request: CreateResponseRequest,
    chatRequest: RequestData,
    attempt: DirectResponsesCandidate,
    inlineFileBytes: number,
): Promise<DirectResponsesResult> {
    const completion = await generateChatAttempt(
        c,
        chatRequest,
        attempt,
        inlineFileBytes,
    );
    const requestUrl = completion.upstreamRequestUrl ?? new URL(c.req.url);
    const requestId = completion.upstreamRequestId;
    if (request.stream) {
        if (!completion.responseStream) {
            throw new UpstreamError(502, {
                message: "Text model returned an empty stream",
                requestUrl,
            });
        }
        const [client, tracking] = requireChatStreamUsage(
            completion.responseStream,
        ).tee();
        return {
            response: new Response(
                chatStreamToResponsesStream(client, request, attempt.id),
            ),
            requestUrl,
            requestId,
            usage: null,
            trackingBody: tracking,
        };
    }
    const data = chatCompletionToResponse(request, attempt.id, completion);
    return {
        response: Response.json(data),
        requestUrl,
        requestId,
        usage: data.usage,
        trackingBody: JSON.stringify(completion),
    };
}

/** Adapt only files this request uploaded. Keep the compact input intact for retries. */
async function prepareStoredMedia(
    c: ResponsesContext,
    request: CreateResponseRequest,
    attempt: DirectResponsesCandidate,
): Promise<{ prepared: CreateResponseRequest; inlineFileBytes: number }> {
    const unchanged = { prepared: request, inlineFileBytes: 0 };
    const stored = c.var.storedInputs;
    if (!stored || attempt.communityEndpoint || !Array.isArray(request.input))
        return unchanged;
    const provider = attempt.definition?.provider;
    if (provider === "openrouter") return unchanged;

    // Avoid reading tens of MiB from Media just to discover this route cannot
    // inline them. Each occurrence counts, even when the upload was deduplicated.
    let remaining = MAX_IMAGE_SIZE;
    if (
        attempt.responsesTarget?.imageConversionModel ||
        (attempt.adapted && provider === "aws")
    ) {
        mapInputParts(request.input, "input_image", (part) => {
            if (typeof part.image_url === "string")
                remaining -= stored.get(part.image_url)?.byteLength ?? 0;
            return part;
        });
    }
    const acceptsPdfUrl =
        !attempt.adapted &&
        (provider === "openai" ||
            (provider === "azure" &&
                !attempt.responsesTarget?.imageConversionModel));
    const files: { part: Record<string, unknown>; url: string }[] = [];
    let changed = false;
    const input = mapInputParts(request.input, "input_file", (original) => {
        const { file_url, ...part } = original;
        if (
            typeof file_url !== "string" ||
            stored.get(file_url)?.contentType !== "application/pdf"
        )
            return original;
        changed = true;
        if (acceptsPdfUrl) {
            // filename belongs to the inline file_data form.
            delete part.filename;
            return { ...part, file_url };
        }
        remaining -= stored.get(file_url)?.byteLength ?? 0;
        files.push({ part, url: file_url });
        return part;
    }) as unknown[];
    if (remaining < 0)
        throw new UserImageError(
            "This route requires inline media and can convert at most 20 MiB of decoded inputs.",
            "image_too_large",
        );
    if (!changed) return unchanged;
    // Linked images of unknown size must share this same limit at fetch time.
    let inlineFileBytes = 0;
    for (const { part, url } of files) {
        const { bytes } = await fetchUserImage(url, {
            maxBytes: stored.get(url)?.byteLength,
        });
        inlineFileBytes += bytes.byteLength;
        part.file_data = `data:application/pdf;base64,${arrayBufferToBase64(bytes)}`;
        part.filename ??= "document.pdf";
    }
    return { prepared: { ...request, input }, inlineFileBytes };
}

async function handleDirectResponse(
    c: ResponsesContext,
    request: CreateResponseRequest,
): Promise<Response> {
    syncTextEnvironment(c.env);

    try {
        const capabilityError = textCapabilityError(
            c.var.model.definition,
            request,
            c.var.model.communityEndpoint,
        );
        if (capabilityError)
            throw new ResponsesInvalidRequestError(capabilityError);
        validateDirectResponsesRequest(request);
        let candidates = directResponsesCandidates(c, request);
        let chatRequest: RequestData | undefined;
        if (candidates.some((candidate) => candidate.adapted)) {
            try {
                chatRequest = responsesToChatRequest(request);
            } catch (error) {
                // Chat cannot express this request: only native Responses
                // routes can serve it, even when the primary is adapted.
                const native = candidates.filter(
                    (candidate) => !candidate.adapted,
                );
                if (
                    !(error instanceof ResponsesInvalidRequestError) ||
                    native.length === 0
                ) {
                    throw error;
                }
                candidates = native;
            }
        }
        if (candidates.length === 0)
            throw new ResponsesInvalidRequestError(
                "No requested model supports this request",
            );
        const { result, candidate } = await withModelFallback(
            candidates,
            async (attempt): Promise<DirectResponsesResult> => {
                const { prepared, inlineFileBytes } = await prepareStoredMedia(
                    c,
                    request,
                    attempt,
                );
                if (attempt.adapted && chatRequest) {
                    return callAdaptedChat(
                        c,
                        request,
                        prepared === request
                            ? chatRequest
                            : responsesToChatRequest(prepared),
                        attempt,
                        inlineFileBytes,
                    );
                }
                // An upstream without SSE is asked for JSON, then its answer
                // is replayed as a stream.
                const buffered =
                    request.stream &&
                    attempt.definition?.supportsStreaming === false;
                const responsesClient = await responsesClientForAttempt(
                    c,
                    attempt,
                );
                const result = await callDirectResponses(
                    buffered ? { ...prepared, stream: false } : prepared,
                    responsesClient.target,
                    // Only community endpoints and agents bring a fetcher.
                    responsesClient.fetcher &&
                        limitCommunityBody(
                            responsesClient.fetcher,
                            request.stream === true && !buffered,
                        ),
                    inlineFileBytes,
                );
                if (request.stream && !buffered) {
                    assertStreamContentType(
                        c,
                        result.response,
                        result.requestUrl,
                    );
                    return { ...result, usage: null };
                }

                let trackingBody: string;
                let data: unknown;
                try {
                    trackingBody = await result.response.text();
                    data = JSON.parse(trackingBody);
                } catch (cause) {
                    throw new UpstreamError(502, {
                        message: "Responses provider returned invalid JSON",
                        requestUrl: result.requestUrl,
                        cause,
                    });
                }
                const parsed = CreateResponseResponseSchema.safeParse(data);
                if (!parsed.success) {
                    const failure =
                        isPlainObject(data) &&
                        (data.status === "failed" || data.error)
                            ? reportedFailure({ response: data })
                            : undefined;
                    throw Object.assign(
                        new Error(
                            "Responses provider returned an invalid response or omitted usage",
                        ),
                        {
                            status: 502,
                            requestUrl: result.requestUrl,
                            ...(isPlainObject(data) && {
                                unbilledUsage: failureUsage(data),
                                details: failure,
                            }),
                        },
                        // An incomplete envelope can still name the reason.
                        responsesRefusal(data) ??
                            textProviderRejection(failure ?? data),
                    );
                }
                if (
                    parsed.data.status !== "completed" &&
                    parsed.data.status !== "incomplete" &&
                    parsed.data.status !== "failed"
                ) {
                    throw new UpstreamError(502, {
                        message:
                            "Responses provider returned a non-terminal response",
                        requestUrl: result.requestUrl,
                    });
                }
                if (
                    parsed.data.status !== "failed" &&
                    !validFunctionOutput(parsed.data.output)
                ) {
                    throw invalidFunctionOutput(result.requestUrl, parsed.data);
                }
                if (buffered) {
                    // Billing reads usage from the replayed terminal event.
                    const response = new Response(
                        textResponseStream(parsed.data),
                        { headers: { "Content-Type": "text/event-stream" } },
                    );
                    return { ...result, response, usage: null };
                }
                const failed = parsed.data.status === "failed";
                return {
                    ...result,
                    response: Response.json(publicResponse(data)),
                    usage: failed
                        ? (failureUsage(parsed.data) ?? null)
                        : parsed.data.usage,
                    failed,
                    trackingBody,
                };
            },
            c.var.track?.attempts,
            (attempt) => requireModelAttemptAccess(c, attempt),
            // A backup's local conversion cap need not block the next route,
            // which may accept the original Media URLs directly.
            (error, attempt) =>
                isRetryableFallbackError(error) ||
                (!!c.var.storedInputs &&
                    attempt.definition?.fallbackOnly === true &&
                    error instanceof UserImageError &&
                    error.errorCode === "image_too_large"),
        );
        c.set("upstreamRequestUrl", result.requestUrl);
        c.set("upstreamRequestId", result.requestId);

        const headers = new Headers({
            "Content-Type": request.stream
                ? "text/event-stream; charset=utf-8"
                : "application/json; charset=utf-8",
            "Cache-Control": request.stream ? "no-cache" : "no-store",
            [MODEL_USED_HEADER]: candidate.id,
        });
        if (candidate.originalIndex > 0) {
            headers.set(
                FALLBACK_TARGET_HEADER,
                formatFallbackTarget(candidate.originalIndex),
            );
        }

        const trackingHeaders = new Headers(headers);
        // A failed response is not charged, so only tracking sees its usage.
        const usageHeaders = result.failed
            ? [trackingHeaders]
            : [headers, trackingHeaders];
        if (!request.stream && result.usage) {
            for (const [name, value] of Object.entries(
                buildUsageHeaders(
                    candidate.id,
                    responsesUsageToUsage(result.usage),
                ),
            )) {
                for (const target of usageHeaders) target.set(name, value);
            }
            if (hasExplicitPromptCacheHit(result.usage)) {
                for (const target of usageHeaders)
                    target.set(PROMPT_CACHE_TYPE_HEADER, "ephemeral");
            }
        }

        let responseBody = result.response.body;
        let trackingResponse = result.trackingBody
            ? new Response(result.trackingBody, { headers: trackingHeaders })
            : undefined;
        let streamProtocol: StreamProtocol | undefined;
        if (request.stream && responseBody && !trackingResponse) {
            // Client and billing must see the same validation errors.
            const [clientBody, trackingBody] =
                requireResponsesStreamUsage(responseBody).tee();
            responseBody = publicResponsesStream(clientBody);
            trackingResponse = new Response(trackingBody, { headers });
            streamProtocol = "responses";
        }
        const response = new Response(responseBody, { headers });
        c.var.track?.overrideResponseTracking(
            trackingResponse ?? response.clone(),
            streamProtocol,
        );
        return response;
    } catch (thrown) {
        if (thrown instanceof ResponsesInvalidRequestError) {
            return c.json(thrown.details, 400);
        }
        throwTextError(thrown as ServiceError);
    }
}

export async function generateCreateResponse(
    c: ResponsesContext,
): Promise<Response> {
    const requestBody = await applySafetyToResponseRequest(c, {
        ...(c.req.valid("json" as never) as CreateResponseRequest),
        model: c.var.model.resolved,
    });
    const response = await handleDirectResponse(
        c,
        limitInputImages(
            requestBody,
            c.var.model.definition?.maxReferenceImages,
        ),
    );
    return withSafetyHeaders(c, response);
}
