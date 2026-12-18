type WebSocketResponseInit = ResponseInit & { webSocket?: WebSocket };

const REALTIME_PATHS = new Set(["/realtime", "/v1/realtime"]);

/** A browser WebSocket hides pre-upgrade HTTP errors behind code 1006. */
function isRealtimeUpgrade(request: Request): boolean {
    return (
        request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
        REALTIME_PATHS.has(new URL(request.url).pathname)
    );
}

function closeCodeForStatus(status: number): number {
    return status >= 500 ? 1011 : 4000 + status;
}

function closeReason(message: string): string {
    const encoder = new TextEncoder();
    if (encoder.encode(message).length <= 123) return message;
    let end = message.length;
    while (end > 0 && encoder.encode(message.slice(0, end)).length > 123) {
        end--;
    }
    return message.slice(0, end);
}

/**
 * Failed realtime upgrades become an accepted WebSocket that closes with the
 * error message, so clients receive a readable close reason instead of 1006.
 * Plain HTTP responses and successful upgrades are left untouched.
 */
export async function closeRealtimeUpgradeErrors(
    request: Request,
    response: Response,
): Promise<Response> {
    if (
        !isRealtimeUpgrade(request) ||
        response.status < 400 ||
        response.status > 599
    ) {
        return response;
    }

    const text = await response.text().catch(() => "");
    let message = response.statusText || "Realtime connection failed";
    try {
        const body = JSON.parse(text) as {
            error?: { message?: unknown };
        };
        if (typeof body.error?.message === "string" && body.error.message) {
            message = body.error.message;
        }
    } catch {
        // Keep the status text fallback for non-JSON failures.
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    server.accept();
    server.close(closeCodeForStatus(response.status), closeReason(message));
    return new Response(null, {
        status: 101,
        webSocket: client,
    } as WebSocketResponseInit);
}
