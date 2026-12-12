import { UpstreamError } from "@shared/error.ts";
import { EventSourceParserStream } from "eventsource-parser/stream";
import type { ChatCompletion } from "./types.ts";
import { isPlainObject } from "./utils/objectCleaners.ts";

// OpenRouter sends a separate annotation for each numbered source. Preserve
// the provider's order, including repeated URLs corresponding to distinct IDs.
export function openRouterSonarSources(
    completion: ChatCompletion,
): ChatCompletion {
    const results: { url: string; title?: string }[] = [];
    let receivedCharge = false;
    function requireCharge() {
        if (!receivedCharge)
            throw new UpstreamError(502, {
                message: "OpenRouter Sonar omitted its provider charge",
                requestUrl: completion.upstreamRequestUrl,
            });
    }
    function collect(chunk: ChatCompletion) {
        const choice = chunk.choices?.[0];
        const annotations = (choice?.message ?? choice?.delta)?.annotations;
        if (Array.isArray(annotations)) {
            for (const annotation of annotations) {
                const source = annotation?.url_citation;
                if (
                    annotation?.type === "url_citation" &&
                    typeof source?.url === "string"
                )
                    results.push({ url: source.url, title: source.title });
            }
        }
        if (choice?.finish_reason && results.length) {
            chunk.citations = results.map((result) => result.url);
            chunk.search_results = results;
        }
        // This legacy Sonar endpoint bills one search per completed request.
        // Its usage reports the total charge but omits the search count.
        if (
            isPlainObject(chunk.usage) &&
            typeof chunk.usage.cost === "number" &&
            Number.isFinite(chunk.usage.cost) &&
            chunk.usage.cost >= 0
        ) {
            receivedCharge = true;
            const reported = chunk.usage.server_tool_use_details;
            if (
                !isPlainObject(reported) ||
                reported.web_search_requests == null
            )
                chunk.usage.server_tool_use_details = {
                    ...(isPlainObject(reported) && reported),
                    web_search_requests: 1,
                };
        }
        return chunk;
    }
    if (!completion.responseStream) {
        collect(completion);
        requireCharge();
        return completion;
    }
    completion.responseStream = completion.responseStream
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream())
        .pipeThrough(
            new TransformStream({
                transform(event, controller) {
                    if (event.data === "[DONE]") requireCharge();
                    controller.enqueue(
                        `data: ${event.data === "[DONE]" ? event.data : JSON.stringify(collect(JSON.parse(event.data)))}\n\n`,
                    );
                },
            }),
        )
        .pipeThrough(new TextEncoderStream());
    return completion;
}
