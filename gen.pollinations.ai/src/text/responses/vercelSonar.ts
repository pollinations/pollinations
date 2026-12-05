import type { CreateResponseRequest } from "@shared/schemas/openai.ts";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { chatMessages, messageText } from "./adaptedChat.ts";
import type { DirectResponsesTarget } from "./client.ts";
import { RESPONSE_TERMINAL_EVENT_TYPES } from "./tracking.ts";

// The gateway's OpenAI-compatible endpoint drops source URLs. Its native
// stream carries the original Perplexity Responses events, including the
// ordered search results and the final provider usage.
export async function fetchVercelSonar(
    request: CreateResponseRequest,
    body: Record<string, unknown>,
    target: DirectResponsesTarget,
    fetcher: typeof fetch,
): Promise<Response> {
    const prompt = chatMessages({ ...request, instructions: undefined }).map(
        ({ role, content }) => {
            const text = messageText(content) ?? "";
            return role === "system" || role === "developer"
                ? { role: "system", content: text }
                : { role, content: [{ type: "text", text }] };
        },
    );
    const format = request.text?.format;
    const upstream = await fetcher(target.endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
            ...target.headers,
            "Content-Type": "application/json",
            "ai-gateway-protocol-version": "0.0.1",
            "ai-language-model-specification-version": "4",
            "ai-language-model-id": target.model,
            "ai-language-model-streaming": "true",
        },
        body: JSON.stringify({
            prompt,
            includeRawChunks: true,
            maxOutputTokens: request.max_output_tokens,
            temperature: request.temperature,
            topP: request.top_p,
            ...(format?.type === "json_schema"
                ? {
                      responseFormat: {
                          type: "json",
                          name: format.name,
                          schema: format.schema,
                          description: format.description,
                      },
                  }
                : {}),
            providerOptions: {
                gateway: { only: ["perplexity"] },
                perplexity: {
                    instructions: body.instructions,
                    tools: body.tools,
                    tool_choice: body.tool_choice,
                    reasoning: request.reasoning,
                    max_tool_calls: request.max_tool_calls,
                    store: false,
                },
            },
        }),
    });
    if (
        !upstream.ok ||
        !upstream.body ||
        !upstream.headers.get("content-type")?.includes("text/event-stream")
    )
        return upstream;
    let terminal: Record<string, unknown> | undefined;
    const stream = upstream.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream())
        .pipeThrough(
            new TransformStream({
                transform(event, controller) {
                    if (event.data === "[DONE]") return;
                    const part = JSON.parse(event.data);
                    let raw = part.rawValue;
                    if (part.type === "error")
                        throw new Error("Vercel Sonar stream failed");
                    if (part.type === "finish" && terminal) {
                        raw = terminal;
                        terminal = undefined;
                        const response = raw.response;
                        const charge = part.providerMetadata?.gateway?.cost;
                        if (response?.usage) {
                            if (
                                (typeof charge !== "number" &&
                                    typeof charge !== "string") ||
                                String(charge).trim() === "" ||
                                !Number.isFinite(Number(charge)) ||
                                Number(charge) < 0
                            )
                                throw new Error(
                                    "Vercel Sonar omitted its gateway charge",
                                );
                            response.usage.cost = {
                                ...response.usage.cost,
                                total_cost: Number(charge),
                            };
                        }
                    } else if (part.type !== "raw") return;
                    else if (RESPONSE_TERMINAL_EVENT_TYPES.has(raw.type)) {
                        terminal = raw;
                        return;
                    }
                    controller.enqueue(
                        `event: ${raw.type}\ndata: ${JSON.stringify(raw)}\n\n`,
                    );
                },
                flush() {
                    if (terminal)
                        throw new Error(
                            "Vercel Sonar stream ended before gateway usage",
                        );
                },
            }),
        )
        .pipeThrough(new TextEncoderStream());
    return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
    });
}
