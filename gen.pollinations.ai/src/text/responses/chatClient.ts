import {
    checkStreamStart,
    withUpstreamRequestUrl,
} from "../genericOpenAIClient.js";
import type {
    ChatCompletion,
    ChatMessage,
    ServiceError,
    TransformOptions,
} from "../types.js";
import { isPlainObject } from "../utils/objectCleaners.js";
import { chatToResponsesRequest } from "./chatRequest.js";
import {
    responsesToChatCompletion,
    streamingChatCompletion,
} from "./chatResponse.js";
import { callDirectResponses, responsesTargetFromConfig } from "./client.js";

function clientError(
    message: string,
    status = 500,
    requestUrl?: URL,
): ServiceError {
    const error = new Error(message) as ServiceError;
    error.status = status;
    error.requestUrl = requestUrl;
    return error;
}

/** Call a native Responses provider while preserving the public Chat contract. */
export async function callChatViaResponses(
    messages: ChatMessage[],
    options: TransformOptions,
    fetcher: typeof fetch = fetch,
): Promise<ChatCompletion> {
    const model = options.model;
    if (!model) throw clientError("Model is required");

    const target = responsesTargetFromConfig(model, options.modelConfig ?? {});
    if (!target) {
        throw clientError(
            `Responses endpoint is not configured for model ${model}`,
        );
    }

    // Only managed agents use this internal transport. Their errors already target the caller.
    if (options.responsesFetcher) target.callerFacingStatus = true;

    const request = chatToResponsesRequest(messages, options);
    const { response, requestUrl, requestId } = await callDirectResponses(
        request,
        target,
        fetcher,
    );

    if (request.stream) {
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream")) {
            throw clientError(
                `Responses provider returned non-stream content-type: ${contentType}`,
                502,
                requestUrl,
            );
        }
        const completion = streamingChatCompletion(
            response.body as ReadableStream<Uint8Array<ArrayBuffer>>,
            model,
            requestUrl,
        );
        // Providers accept the request, then can fail it seconds later. The
        // converted stream stays silent until the first output, so a failure
        // before that is still an error the fallback loop can act on.
        completion.responseStream = await checkStreamStart(
            completion.responseStream as ReadableStream<Uint8Array>,
            response,
            model,
            requestUrl,
        ).catch((error: ServiceError) => {
            // The agent sent HTTP 200 before the nested request was rejected.
            // Chat still has time to return the caller's status before first output.
            const status = error.upstreamStatus;
            const details = error.details;
            if (
                target.callerFacingStatus &&
                isPlainObject(details) &&
                details.code === "agent_error" &&
                (status === 400 || status === 402 || status === 429)
            ) {
                error.status = status;
                if (status === 429 && typeof details.retry_after === "string")
                    error.upstreamHeaders = {
                        ...error.upstreamHeaders,
                        "retry-after": details.retry_after,
                    };
            }
            throw error;
        });
        return withUpstreamRequestUrl(completion, requestUrl, requestId);
    }

    let data: unknown;
    try {
        data = await response.json();
    } catch (cause) {
        const error = clientError(
            "Responses provider returned invalid JSON",
            502,
            requestUrl,
        );
        error.details = cause;
        throw error;
    }
    return withUpstreamRequestUrl(
        responsesToChatCompletion(data, model, requestUrl),
        requestUrl,
        requestId,
    );
}
