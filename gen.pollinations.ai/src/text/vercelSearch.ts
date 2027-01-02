import { UpstreamError } from "@shared/error.ts";
import { openaiUsageToUsage } from "@shared/registry/usage-headers.ts";
import { createParser } from "eventsource-parser";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "../image/utils/contentModeration.ts";
import {
    CONTENT_FILTERED_MESSAGE,
    requireChatCompletionUsage,
} from "./chat/usage.ts";
import { throwTextError } from "./errors.ts";
import { genericOpenAIClient } from "./genericOpenAIClient.ts";
import type {
    ChatCompletion,
    ChatMessage,
    OpenAIClientConfig,
    ServiceError,
    TransformOptions,
} from "./types.ts";

function requireUsage(completion: ChatCompletion) {
    requireChatCompletionUsage(completion);
    const cost = completion.usage?.cost;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
        throw new UpstreamError(502, {
            message: "Vercel search omitted its provider charge",
        });
    return completion.usage as Record<string, unknown>;
}

// Both generations are one public request. Sum provider counters and dollars,
// including cached/reasoning tokens, without charging search a second time.
function sumUsage(
    a: Record<string, unknown>,
    b: Record<string, unknown>,
): Record<string, unknown> {
    const result = { ...a, ...b };
    for (const [key, value] of Object.entries(a)) {
        if (typeof value === "number" && typeof b[key] === "number")
            result[key] = value + b[key];
        else if (
            value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            b[key] &&
            typeof b[key] === "object" &&
            !Array.isArray(b[key])
        )
            result[key] = sumUsage(
                value as Record<string, unknown>,
                b[key] as Record<string, unknown>,
            );
    }
    return result;
}

/** Gemini 2.5 cannot combine tools with controlled JSON generation. */
export async function callVercelSearch(
    messages: ChatMessage[],
    options: TransformOptions,
    config: OpenAIClientConfig,
): Promise<ChatCompletion> {
    if (
        !options.response_format ||
        options.response_format.type === "text" ||
        !options.tools?.length ||
        options.tool_choice === "none"
    )
        return genericOpenAIClient(messages, options, config);

    const search = await genericOpenAIClient(
        [
            ...messages,
            {
                role: "user",
                content: `Search and collect the facts needed for the preceding request and this JSON format: ${JSON.stringify(options.response_format)}. Include the full source URLs in your answer.`,
            },
        ],
        {
            ...options,
            response_format: undefined,
            stream: false,
            stream_options: undefined,
            // The caller's limit is for the answer they receive, not this hidden step.
            max_tokens: undefined,
            max_completion_tokens: undefined,
        },
        config,
    );
    const searchUsage = requireUsage(search);
    // Vercel has charged the search step, so a failure from here on bills it
    // at the charge Vercel reported.
    const searchCharge = {
        billedUsage: openaiUsageToUsage(
            searchUsage as Parameters<typeof openaiUsageToUsage>[0],
        ),
        billedOutput: search,
    };
    const searchContent = search.choices?.[0]?.message?.content;
    if (typeof searchContent !== "string" || !searchContent.trim()) {
        // A blocked search is the provider's refusal, not a model failure.
        const filtered =
            search.choices?.[0]?.finish_reason === "content_filter";
        throw new UpstreamError(filtered ? CONTENT_POLICY_STATUS : 502, {
            message: filtered
                ? CONTENT_FILTERED_MESSAGE
                : "Vercel search returned no answer to format",
            ...(filtered && { errorCode: CONTENT_POLICY_ERROR_CODE }),
            requestUrl: search.upstreamRequestUrl,
            ...searchCharge,
        });
    }
    let result: ChatCompletion;
    try {
        result = await genericOpenAIClient(
            [
                ...messages,
                {
                    role: "user",
                    content: `Format this search answer as JSON for the requested format. Preserve its facts and source URLs; do not invent facts or sources.\n${searchContent}`,
                },
            ],
            { ...options, tools: undefined, tool_choice: undefined },
            config,
        );
        if (!result.stream)
            result.usage = sumUsage(searchUsage, requireUsage(result));
    } catch (thrown) {
        throwTextError(thrown as ServiceError, searchCharge);
    }
    const metadata = search.choices?.[0]?.message?.provider_metadata;
    if (!result.stream) {
        if (result.choices?.[0]?.message)
            result.choices[0].message.provider_metadata = metadata;
        return result;
    }

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let lastUsage: Record<string, unknown> | undefined;
    let sentMetadata = false;
    // Set once the client has the final event: an error or [DONE].
    let ended = false;
    let emit: (event: string) => void;
    const failureUsage = () =>
        lastUsage ? sumUsage(searchUsage, lastUsage) : searchUsage;
    const parser = createParser({
        onEvent(event) {
            if (event.data.trim() === "[DONE]") {
                if (!ended) requireUsage({ usage: lastUsage });
                emit("[DONE]");
                ended = true;
                return;
            }
            const chunk = JSON.parse(event.data) as ChatCompletion;
            if (chunk.error) {
                ended = true;
                chunk.unbilledUsage = failureUsage();
            }
            if (!sentMetadata && chunk.choices?.[0]?.delta) {
                chunk.choices[0].delta.provider_metadata = metadata;
                sentMetadata = true;
            }
            if (chunk.usage) {
                if ("prompt_tokens" in chunk.usage) {
                    requireChatCompletionUsage(chunk);
                    lastUsage = chunk.usage;
                } else if (lastUsage)
                    lastUsage = { ...lastUsage, ...chunk.usage };
                // Never synthesize terminal usage from the first call alone.
                if (lastUsage) {
                    chunk.usage = sumUsage(searchUsage, lastUsage);
                }
            }
            emit(JSON.stringify(chunk));
        },
    });
    const reader = result.responseStream?.getReader();
    if (!reader) return result;
    result.responseStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            let emitted = false;
            emit = (data) => {
                controller.enqueue(encoder.encode(`data: ${data}\n\n`));
                emitted = true;
            };
            try {
                while (!emitted) {
                    const { done, value } = await reader.read();
                    parser.feed(
                        done
                            ? `${decoder.decode()}\n\n`
                            : decoder.decode(value, { stream: true }),
                    );
                    if (done) {
                        if (!ended) requireUsage({ usage: lastUsage });
                        controller.close();
                        return;
                    }
                }
            } catch (error) {
                // A cut connection would lose the search charge, so end with
                // an error event that carries it for tracking.
                if (!ended)
                    emit(
                        JSON.stringify({
                            error: {
                                message:
                                    error instanceof UpstreamError
                                        ? error.message
                                        : "Vercel search stream failed",
                                type: "upstream_error",
                                code: "upstream_stream_error",
                            },
                            unbilledUsage: failureUsage(),
                        }),
                    );
                controller.close();
                await reader.cancel(error).catch(() => {});
            }
        },
        cancel: (reason) => reader.cancel(reason),
    });
    return result;
}
