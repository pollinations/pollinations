import { UpstreamError } from "@shared/error.ts";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import {
    buildUsageHeaders,
    FALLBACK_TARGET_HEADER,
    hasExplicitPromptCacheHit,
    MODEL_USED_HEADER,
    openaiUsageToUsage,
    PROMPT_CACHE_TYPE_HEADER,
} from "@shared/registry/usage-headers.ts";
import type { CreateChatCompletionRequest } from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import {
    attachFallbackTarget,
    type FallbackCandidate,
    fallbackCandidates,
    withModelFallback,
} from "../fallback.ts";
import { fixWavHeader } from "../routes/audio.js";
import type { GenerateTextRequestQueryParams } from "../schemas/text.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { createPromptAgentResponsesClient } from "./agents/client.ts";
import { createCodeAgentResponsesClient } from "./agents/code-client.ts";
import {
    hasReasoningText,
    publicChatChoices,
    publicChatStream,
    publicUsage,
    withoutPayg,
} from "./chat/public.ts";
import { completionToChatStream } from "./chat/stream.ts";
import {
    emptyChatDiagnostic,
    emptyChatError,
    hasChatOutput,
    requireChatCompletionUsage,
    requireChatStreamUsage,
} from "./chat/usage.js";
import { communityEndpointGatewayContext } from "./communityEndpoint.ts";
import { syncTextEnvironment } from "./environment.js";
import { throwTextError } from "./errors.js";
import {
    supportsTextFallbackRequest,
    textCapabilityError,
} from "./fallbackCompatibility.js";
import { generateTextPortkey } from "./generateTextPortkey.js";
import {
    getChatRequestData,
    getSimpleTextRequestData,
    withoutAudioParams,
    withoutCallerMetadata,
} from "./requestUtils.js";
import type {
    ChatCompletion,
    RequestData,
    ServiceError,
    TransformOptions,
} from "./types.js";

type TextContext = Context<Env>;

function generatePollinationsId(): string {
    return `pllns_${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * How to reach one candidate's provider.
 *
 * Built per attempt rather than once up front, so a delegating fallback mints
 * its own run token and no attempt ever carries another endpoint's credential.
 */
async function gatewayContext(
    c: TextContext,
    requestData: RequestData,
    candidate: FallbackCandidate,
): Promise<TransformOptions> {
    const { communityEndpoint, definition } = candidate;
    // A fallback must resolve transforms from the model that will actually run.
    const candidateRequest = candidate.entry
        ? { ...requestData, model: candidate.id }
        : requestData;
    // Agent metadata is part of the agent contract; static and proxy providers
    // reject the field.
    const providerRequest =
        communityEndpoint && communityEndpoint.type !== "proxy"
            ? candidateRequest
            : withoutCallerMetadata(candidateRequest);
    // Paired by fallbackCandidates: a community endpoint always arrives with the
    // definition that prices it. Anything else is a static model, whose provider
    // config the gateway resolves from the model id.
    if (!communityEndpoint || !definition) {
        return withGatewayContext(c, providerRequest);
    }
    const context = await communityEndpointGatewayContext({
        endpoint: communityEndpoint,
        modelDefinition: definition,
        requestData: providerRequest,
        secret: c.env.BETTER_AUTH_SECRET,
        portkeyGatewayUrl: c.env.PORTKEY_GATEWAY_URL,
        userApiKey: c.var.auth?.apiKey?.rawKey || "",
        parentRequestId: c.get("requestId"),
        parentApiKeyId: c.var.auth?.apiKey?.id,
        parentRun: c.var.auth?.agentRun,
    });
    if (
        communityEndpoint.type !== "prompt_agent" &&
        communityEndpoint.type !== "code_agent"
    )
        return context;

    const apiKey = context.modelConfig?.authKey;
    if (typeof apiKey !== "string" || !apiKey) {
        throw new Error("Managed agent request has no agent run token");
    }
    const client =
        communityEndpoint.type === "prompt_agent"
            ? await createPromptAgentResponsesClient(
                  c,
                  communityEndpoint,
                  apiKey,
              )
            : createCodeAgentResponsesClient(c, communityEndpoint, apiKey);
    return {
        ...context,
        responsesFetcher: client.fetcher,
        modelConfig: {
            ...context.modelConfig,
            responsesEndpoint: client.target.endpoint,
        },
    };
}

/**
 * Whether the request asked the provider to stop on a sequence. A completion
 * truncated by one of these is valid even when no text survives.
 */
function hasStopSequences(stop: unknown): boolean {
    if (typeof stop === "string") return stop.length > 0;
    return Array.isArray(stop) && stop.length > 0;
}

/** One Chat provider call for one candidate, shared by Chat and adapted Responses. */
// Gemini can finish normally with no text when a blank image has nothing to
// transcribe. Both Vertex routes report an explicit stop.
function isBlankImageTranscription(
    candidateId: string | undefined,
    messages: RequestData["messages"],
): boolean {
    const lastUserContent = messages.findLast(
        ({ role }) => role === "user",
    )?.content;
    return (
        (candidateId === "google/gemini-3.8-flash" ||
            candidateId ===
                "google/gemini-3.8-flash:openrouter:vertex-global") &&
        Array.isArray(lastUserContent) &&
        lastUserContent.some(
            (part) =>
                part &&
                typeof part === "object" &&
                "type" in part &&
                part.type === "image_url",
        )
    );
}

export async function generateChatAttempt(
    c: TextContext,
    requestData: RequestData,
    candidate: FallbackCandidate,
): Promise<ChatCompletion> {
    const portkey = c.env.PORTKEY;
    // An upstream without SSE is asked for JSON, then its answer is replayed
    // as a stream.
    const buffered =
        requestData.stream === true &&
        candidate.definition?.supportsStreaming === false;
    let attemptData = buffered
        ? { ...requestData, stream: false }
        : requestData;
    // models that cannot speak reject `modalities`/`audio` even when the
    // caller only asks for the default text modality.
    if (!candidate.definition?.outputModalities?.includes("audio")) {
        attemptData = withoutAudioParams(attemptData);
    }
    const result = await generateTextPortkey(
        attemptData.messages,
        await gatewayContext(c, attemptData, candidate),
        portkey ? (input, init) => portkey.fetch(input, init) : undefined,
    );
    if (!attemptData.stream) {
        const usage = requireChatCompletionUsage(result);
        // A stop sequence can truncate the answer to nothing. That is the
        // completion the caller asked for, not a provider failure, so it must
        // not be reported as an empty response.
        const stopsOnRequest = hasStopSequences(attemptData.stop);
        // Reasoning is not an answer. Tool calls, refusals and media can be
        // valid without text, but a blank completion must never become a cache hit.
        const emptyChoices = (result.choices ?? []).filter(
            ({ message, finish_reason }) =>
                finish_reason !== "content_filter" && !hasChatOutput(message),
        );
        if (
            !result.choices?.length ||
            emptyChoices.length === result.choices.length
        ) {
            if (
                emptyChoices.length > 0 &&
                emptyChoices.every(
                    ({ message, finish_reason }) =>
                        message?.role === "assistant" &&
                        finish_reason === "stop",
                ) &&
                isBlankImageTranscription(candidate.id, attemptData.messages)
            ) {
                for (const { message } of emptyChoices) {
                    if (message) message.content = "";
                }
                c.set("generationCacheSkipWrite", true);
                return buffered ? completionToChatStream(result) : result;
            }
            if (
                stopsOnRequest &&
                emptyChoices.some(
                    ({ message, finish_reason }) =>
                        message && finish_reason === "stop",
                )
            ) {
                return buffered ? completionToChatStream(result) : result;
            }
            const { status, ...details } = emptyChatError(
                requestData,
                emptyChoices.length > 0 &&
                    emptyChoices.every(
                        ({ finish_reason }) => finish_reason === "length",
                    ),
                candidate.id,
                usage,
                emptyChoices.some(({ message }) => hasReasoningText(message)),
            );
            throw new UpstreamError(status, {
                ...details,
                diagnostic:
                    status === 502
                        ? emptyChatDiagnostic(emptyChoices)
                        : undefined,
                requestUrl: result.upstreamRequestUrl,
                billedUsage: openaiUsageToUsage(
                    result.usage as Parameters<typeof openaiUsageToUsage>[0],
                ),
                billedOutput: result,
            });
        }
    }
    return buffered ? completionToChatStream(result) : result;
}

function withGatewayContext(c: TextContext, requestData: RequestData) {
    const { messages: _messages, ...requestDataWithoutMessages } = requestData;

    return {
        ...requestDataWithoutMessages,
        userApiKey: c.var.auth?.apiKey?.rawKey || "",
        portkeyGatewayUrl: c.env.PORTKEY_GATEWAY_URL,
    };
}

/**
 * `servedModelId` is our id for the model that ran, and it wins over the name
 * the provider reports for itself. A community endpoint answers with its
 * upstream's name — "gemini-2.0-flash" for what we and its owner both call
 * "alice/pro" — which names something nobody can act on, and after a fallback
 * names the wrong party's model.
 */
function usageHeaders(
    completion: ChatCompletion,
    servedModelId?: string,
): Headers {
    const headers = new Headers();
    const modelUsed = servedModelId || completion?.model;
    if (modelUsed) {
        const usage = completion?.usage;
        const normalizedUsage = usage
            ? openaiUsageToUsage(
                  usage as unknown as Parameters<typeof openaiUsageToUsage>[0],
              )
            : undefined;
        for (const [key, value] of Object.entries(
            buildUsageHeaders(modelUsed, normalizedUsage),
        )) {
            headers.set(key, String(value));
        }
        if (hasExplicitPromptCacheHit(usage)) {
            headers.set(PROMPT_CACHE_TYPE_HEADER, "ephemeral");
        }
    }
    if (completion?.fallbackTarget) {
        headers.set(FALLBACK_TARGET_HEADER, completion.fallbackTarget);
    }
    return headers;
}

function publicChatCompletion(completion: ChatCompletion): ChatCompletion {
    // InferencePort also attaches its `payg_*` ledger to the top level of
    // non-streaming responses; the stream path strips it in public.ts.
    const publicCompletion = withoutPayg({
        ...completion,
        usage: publicUsage(completion.usage),
        choices: publicChatChoices(completion.choices),
    });
    if (completion.fallbackTarget !== undefined) {
        Object.defineProperty(publicCompletion, "fallbackTarget", {
            value: completion.fallbackTarget,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return publicCompletion;
}

function sendOpenAIResponse(
    completion: ChatCompletion,
    servedModelId?: string,
): Response {
    const headers = usageHeaders(completion, servedModelId);
    headers.set("Content-Type", "application/json; charset=utf-8");

    return new Response(
        JSON.stringify({
            ...completion,
            id: completion.id || generatePollinationsId(),
            object: completion.object || "chat.completion",
            created: completion.created || Math.floor(Date.now() / 1000),
        }),
        { headers },
    );
}

function sendTextContentResponse(
    completion: ChatCompletion,
    servedModelId: string | undefined,
    upstreamRequestUrl: URL | undefined,
): Response {
    const headers = usageHeaders(completion, servedModelId);
    headers.set("Cache-Control", IMMUTABLE_CACHE_CONTROL);

    if (!completion.choices?.[0]) {
        throw new UpstreamError(502, {
            message: "Unrecognized response format from text model",
            requestUrl: upstreamRequestUrl,
            responseBody: JSON.stringify(completion),
        });
    }

    const message = completion.choices[0].message;

    if (typeof message !== "object" || !message) {
        headers.set("Content-Type", "text/plain; charset=utf-8");
        return new Response(String(message), { headers });
    }

    const audio = message.audio as Record<string, unknown> | undefined;
    if (typeof audio?.data === "string") {
        const buffer = base64ToArrayBuffer(audio.data);
        const isWav =
            buffer.byteLength >= 12 &&
            new Uint8Array(buffer, 0, 4).reduce(
                (s, b) => s + String.fromCharCode(b),
                "",
            ) === "RIFF";
        if (isWav) {
            fixWavHeader(buffer);
            headers.set("Content-Type", "audio/wav");
        } else {
            headers.set("Content-Type", "audio/mpeg");
        }
        return new Response(buffer, { headers });
    }

    if (message.content !== undefined && message.content !== null) {
        let content = String(message.content);
        if (completion.citations?.length) {
            content += "\n\n---\nSources:\n";
            content += completion.citations
                .map((url: string, i: number) => `[${i + 1}] ${url}`)
                .join("\n");
            content += "\n";
        }
        headers.set("Content-Type", "text/plain; charset=utf-8");
        return new Response(content, { headers });
    }

    if (Object.keys(message).length > 0) {
        headers.set("Content-Type", "application/json; charset=utf-8");
        return new Response(JSON.stringify(message), { headers });
    }

    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("", { headers });
}

function sendTextStreamResponse(
    completion: ChatCompletion,
    servedModelId?: string,
): Response {
    const headers = new Headers({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
    // sendTextStreamResponse bypasses usageHeaders(), so set what tracking
    // reads off the worker response for streams here instead. Without the
    // model header a streamed generation is attributed to whatever name the
    // provider puts in its chunks, which after a rescue is the wrong owner's.
    if (servedModelId) {
        headers.set(MODEL_USED_HEADER, servedModelId);
    }
    if (completion.fallbackTarget) {
        headers.set(FALLBACK_TARGET_HEADER, completion.fallbackTarget);
    }

    if (!completion.responseStream) {
        throw new UpstreamError(502, {
            message: "Text model returned an empty stream",
            requestUrl: completion.upstreamRequestUrl,
        });
    }
    return new Response(completion.responseStream, { headers });
}

function base64ToArrayBuffer(value: string): ArrayBuffer {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

async function generateTextResponse(
    c: TextContext,
    requestData: RequestData,
    contentResponse: boolean,
): Promise<Response> {
    syncTextEnvironment(c.env);

    try {
        const capabilityError = textCapabilityError(
            c.var.model?.definition,
            requestData,
            c.var.model?.communityEndpoint,
        );
        if (capabilityError)
            throw new UpstreamError(400, { message: capabilityError });
        const candidates = fallbackCandidates(c.var.model)
            .map((candidate, originalIndex) => ({
                ...candidate,
                originalIndex,
            }))
            .filter(
                (candidate) =>
                    candidate.originalIndex === 0 ||
                    supportsTextFallbackRequest(
                        candidate.definition,
                        requestData,
                    ),
            );
        const { result: completion, candidate } = await withModelFallback(
            candidates,
            async (attempt) => {
                const completion = await generateChatAttempt(
                    c,
                    requestData,
                    attempt,
                );
                const finishError = chatCompletionChoiceError(completion);
                if (finishError) {
                    throw new UpstreamError(502, {
                        message: finishError,
                        requestUrl: completion.upstreamRequestUrl,
                        responseBody: JSON.stringify(
                            publicChatCompletion(completion),
                        ),
                    });
                }
                return completion;
            },
            c.var.track?.attempts,
            (attempt) => requireModelAttemptAccess(c, attempt),
        );
        c.set("upstreamRequestUrl", completion.upstreamRequestUrl);
        c.set("upstreamRequestId", completion.upstreamRequestId);
        completion.id = completion.id || generatePollinationsId();
        // Keep the internal "config.targets[N]" marker stable for response
        // headers and cached tracking data. Non-enumerable so JSON.stringify /
        // R2 cache snapshots never leak the field.
        attachFallbackTarget(completion, candidate.originalIndex);

        // The successful candidate always carries the canonical registry id,
        // including aliases, community models, and fallback targets.
        const servedModelId = candidate.id || undefined;
        if (requestData.stream) {
            if (!completion.responseStream) {
                return sendTextStreamResponse(completion, servedModelId);
            }
            // Tracking can read ahead of the client. Only the public stream
            // knows whether it forwarded reasoning before closing or cancellation.
            const reasoning = Promise.withResolvers<boolean>();
            const [clientBody, trackingBody] = requireChatStreamUsage(
                completion.responseStream,
                (finishes, sawReasoning, usage) => {
                    const endedOnLength = finishes.every(
                        ({ finish_reason }) => finish_reason === "length",
                    );
                    // An empty stop can be the requested answer, as in the
                    // non-streaming path above.
                    if (
                        (hasStopSequences(requestData.stop) &&
                            finishes.some(
                                ({ finish_reason }) => finish_reason === "stop",
                            )) ||
                        (finishes.every(
                            ({ finish_reason }) => finish_reason === "stop",
                        ) &&
                            isBlankImageTranscription(
                                candidate.id,
                                requestData.messages,
                            ))
                    ) {
                        return undefined;
                    }
                    // Only an empty length finish can be billed for forwarded
                    // reasoning; with none, an unread client cannot change settlement.
                    if (!sawReasoning || !endedOnLength)
                        reasoning.resolve(false);
                    const error = emptyChatError(
                        requestData,
                        endedOnLength,
                        candidate.id,
                        usage,
                        sawReasoning,
                    );
                    if (c.var.track)
                        c.var.track.emptyChatError = {
                            ...error,
                            diagnostic: emptyChatDiagnostic(finishes),
                            endedOnLength,
                            reasoningForwarded: reasoning.promise,
                        };
                    return error;
                },
            ).tee();
            completion.responseStream = publicChatStream(
                clientBody,
                reasoning.resolve,
            );
            const response = sendTextStreamResponse(completion, servedModelId);
            c.var.track?.overrideResponseTracking(
                new Response(trackingBody, { headers: response.headers }),
            );
            return response;
        }
        // Provider-reported cost is read post-response in track (clamp-and-alert
        // in the registry) — malformed/absent cost never fails the request.
        const trackingResponse = sendOpenAIResponse(completion, servedModelId);
        const publicCompletion = publicChatCompletion(completion);
        if (contentResponse) {
            c.var.track?.overrideResponseTracking(trackingResponse.clone());
            return sendTextContentResponse(
                publicCompletion,
                servedModelId,
                c.var.upstreamRequestUrl,
            );
        }
        c.var.track?.overrideResponseTracking(trackingResponse.clone());
        return sendOpenAIResponse(publicCompletion, servedModelId);
    } catch (thrown: unknown) {
        throwTextError(thrown as ServiceError);
    }
}

export async function handleChatCompletionLocal(
    c: TextContext,
    body: CreateChatCompletionRequest,
): Promise<Response> {
    return generateTextResponse(c, getChatRequestData(body), false);
}

export async function handleTextContentLocal(
    c: TextContext,
    body: CreateChatCompletionRequest,
): Promise<Response> {
    return generateTextResponse(c, getChatRequestData(body), true);
}

export async function handleSimpleTextLocal(
    c: TextContext,
    prompt: string,
    model: string,
    query: GenerateTextRequestQueryParams,
): Promise<Response> {
    return generateTextResponse(
        c,
        getSimpleTextRequestData(prompt, model, query),
        true,
    );
}
