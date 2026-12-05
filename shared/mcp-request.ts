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
