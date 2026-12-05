import { EventSourceParserStream } from "eventsource-parser/stream";
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function readMcpRequestBody(
    request: Request,
    readBody: (
        request: ReturnType<Request["clone"]>,
        maxBytes: number,
    ) => Promise<{ tooLarge: true } | { tooLarge: false; text: string }>,
): Promise<{ parsedBody?: unknown } | Response> {
    if (request.method !== "POST") return {};

    const body = await readBody(request.clone(), MCP_MAX_BODY_BYTES).catch(
        () => null,
    );
    if (!body) {
        return new Response("Unable to read request body", { status: 400 });
    }
    if (body.tooLarge) {
        return new Response("Payload Too Large", { status: 413 });
    }

    let parsedBody: unknown;
    try {
        parsedBody = JSON.parse(body.text);
    } catch {
        // Let the SDK report its usual JSON-RPC parse error.
        return {};
    }
    if (Array.isArray(parsedBody)) {
        return Response.json(
            {
                error: "invalid_request",
                message: "Batch requests are not supported.",
            },
            { status: 400 },
        );
    }
    return { parsedBody };
}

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
