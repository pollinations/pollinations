// Kept apart from mcp-request.ts: the hosted MCP Workers import that file and
// don't install eventsource-parser.
import { EventSourceParserStream } from "eventsource-parser/stream";

/**
 * The JSON-RPC result with this id from a JSON or SSE MCP response. An SSE
 * stream may stay open after the result, so it is read only up to that event.
 */
export async function readMcpResult(
    response: Response,
    id: string | number,
): Promise<Record<string, unknown>> {
    const match = (data: string) => {
        if (!data || data === "[DONE]") return undefined;
        const message = JSON.parse(data);
        if (message.id !== id) return undefined;
        if (message.error) {
            throw new Error(message.error.message || "MCP tool call failed");
        }
        return "result" in message ? message.result : undefined;
    };
    if (
        !response.headers.get("content-type")?.includes("text/event-stream") ||
        !response.body
    ) {
        const result = match(await response.text());
        if (result) return result;
        throw new Error("MCP tool call returned no result");
    }
    const events = response.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream())
        .getReader();
    try {
        for (;;) {
            const { value, done } = await events.read();
            if (done) break;
            const result = match(value.data);
            if (result) return result;
        }
    } finally {
        await events.cancel().catch(() => undefined);
    }
    throw new Error("MCP tool call returned no result");
}
