import { HTTPException } from "hono/http-exception";

type McpFetcher = {
    fetch(request: Request): Promise<Response>;
};

/**
 * Calls an MCP service binding with an optional timeout. A hung upstream
 * request is aborted and turned into a 504 so it cannot pin the gateway
 * request or its wallet hold.
 */
export async function fetchMcpBinding(
    binding: McpFetcher,
    request: Request,
    timeoutMs: number | undefined,
    serverName: string,
): Promise<Response> {
    if (timeoutMs === undefined) return binding.fetch(request);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(
                new HTTPException(504, {
                    message: `${serverName} MCP server timed out`,
                }),
            );
            controller.abort();
        }, timeoutMs);
    });

    try {
        return await Promise.race([
            binding.fetch(new Request(request, { signal: controller.signal })),
            timeout,
        ]);
    } finally {
        clearTimeout(timer);
    }
}
