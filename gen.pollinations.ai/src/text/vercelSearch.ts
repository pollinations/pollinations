import { UpstreamError } from "@shared/error.ts";
import { openaiUsageToUsage } from "@shared/registry/usage-headers.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { createParser } from "eventsource-parser";
import { requireChatCompletionUsage } from "./chat/usage.ts";
import { genericOpenAIClient } from "./genericOpenAIClient.ts";
import type {
    ChatCompletion,
    ChatMessage,
    OpenAIClientConfig,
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
    // Vercel already charged the search step: every later failure must settle
    // it (plus whatever the formatting step reported), or the platform pays
    // both providers while the caller pays nothing.
    const billedSearchUsage = openaiUsageToUsage(
        searchUsage as Parameters<typeof openaiUsageToUsage>[0],
    );
    const settleSearchCharge = (
        error: unknown,
        formattedUsage?: unknown,
    ): UpstreamError => {
        const source =
            formattedUsage &&
            typeof formattedUsage === "object" &&
            "prompt_tokens" in formattedUsage
                ? sumUsage(
                      searchUsage,
                      formattedUsage as Record<string, unknown>,
                  )
                : searchUsage;
        let billedUsage = openaiUsageToUsage(
            source as Parameters<typeof openaiUsageToUsage>[0],
        );
        if (error instanceof UpstreamError && error.billedUsage) {
            // The formatting step already settled its own provider charge
            // (e.g. usage without content): add the search step on top.
            billedUsage = sumUsage(
                { ...error.billedUsage },
                { ...billedSearchUsage },
            ) as unknown as Usage;
        }
        if (error instanceof UpstreamError) {
            Object.assign(error, { billedUsage });
            return error;
        }
        return new UpstreamError(502, {
            message: error instanceof Error ? error.message : String(error),
            cause: error,
            billedUsage,
        });
    };
    const searchContent = search.choices?.[0]?.message?.content;
    if (typeof searchContent !== "string" || !searchContent.trim())
        throw new UpstreamError(502, {
            message: "Vercel search returned no answer to format",
            requestUrl: search.upstreamRequestUrl,
            billedUsage: billedSearchUsage,
        });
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
    } catch (error) {
        throw settleSearchCharge(error);
    }
    const metadata = search.choices?.[0]?.message?.provider_metadata;
    if (!result.stream) {
        try {
            result.usage = sumUsage(searchUsage, requireUsage(result));
        } catch (error) {
            throw settleSearchCharge(error, result.usage);
        }
        if (result.choices?.[0]?.message)
            result.choices[0].message.provider_metadata = metadata;
        return result;
    }

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let lastUsage: Record<string, unknown> | undefined;
    let sentMetadata = false;
    let usageErrorSent = false;
    let emit: (event: string) => void;
    // A usage/charge failure inside the transform must not tear the caller's
    // already-200'd stream: emit the same in-band error frame every sibling
    // layer emits (chat/usage.ts) and let the terminal gate see it.
    const emitUsageError = (message: string) => {
        if (usageErrorSent) return;
        usageErrorSent = true;
        emit(
            JSON.stringify({
                error: {
                    message,
                    type: "upstream_error",
                    code: "usage_missing",
                },
            }),
        );
    };
    const parser = createParser({
        onEvent(event) {
            if (event.data.trim() === "[DONE]") {
                try {
                    requireUsage({ usage: lastUsage });
                } catch (error) {
                    emitUsageError(
                        error instanceof Error
                            ? error.message
                            : "Vercel search omitted its terminal usage",
                    );
                    return;
                }
                emit("[DONE]");
                return;
            }
            let chunk: ChatCompletion;
            try {
                chunk = JSON.parse(event.data) as ChatCompletion;
            } catch {
                // Non-JSON keepalive or comment payloads carry nothing; pass
                // them through unchanged (chat/public.ts convention).
                emit(event.data);
                return;
            }
            if (!sentMetadata && chunk.choices?.[0]?.delta) {
                chunk.choices[0].delta.provider_metadata = metadata;
                sentMetadata = true;
            }
            if (chunk.usage) {
                if ("prompt_tokens" in chunk.usage) {
                    try {
                        requireChatCompletionUsage(chunk);
                    } catch {
                        // Invalid usage shape mid-stream: pass the frame
                        // through; the terminal usage gate decides.
                        emit(JSON.stringify(chunk));
                        return;
                    }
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
    result.responseStream = result.responseStream?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                emit = (data) =>
                    controller.enqueue(encoder.encode(`data: ${data}\n\n`));
                parser.feed(decoder.decode(chunk, { stream: true }));
            },
            flush(controller) {
                emit = (data) =>
                    controller.enqueue(encoder.encode(`data: ${data}\n\n`));
                parser.feed(`${decoder.decode()}\n\n`);
                parser.reset({ consume: true });
                try {
                    requireUsage({ usage: lastUsage });
                } catch (error) {
                    // Torn stream without terminal usage: the in-band error
                    // frame instead of a throw that aborts mid-answer.
                    emitUsageError(
                        error instanceof Error
                            ? error.message
                            : "Vercel search ended without terminal usage",
                    );
                }
            },
        }),
    );
    return result;
}
