// MCP servers a user saves on their account. Enter checks one when it is
// saved; Gen forwards /mcp/my/<name> to it. Both fetch it only through
// fetchMyMcp, which keeps every request on the saved origin.

import { z } from "zod";
import { validateCommunityEndpointUrl } from "./community-endpoint-urls.ts";
import { AGENT_MCP_SERVER_IDS } from "./registry/mcp.ts";

export const MY_MCP_SERVER_LIMIT = 10;
const TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
// Gen sets these itself; a saved header can't replace them.
const RESERVED_HEADERS = new Set([
    "accept",
    "connection",
    "content-length",
    "content-type",
    "host",
    "mcp-protocol-version",
    "mcp-session-id",
    "transfer-encoding",
]);

export const MyMcpNameSchema = z
    .string()
    .regex(
        /^[a-z0-9][a-z0-9-]{0,31}$/,
        "Use up to 32 lowercase letters, digits and dashes",
    );

/** An agent's server: a hosted server's id, or my/<name> for one its owner saved. */
export const AgentMcpServerSchema = z.union([
    z.enum(AGENT_MCP_SERVER_IDS),
    z.templateLiteral(["my/", MyMcpNameSchema]),
]);
export type AgentMcpServer = z.infer<typeof AgentMcpServerSchema>;

export const MyMcpServerInputSchema = z
    .object({
        name: MyMcpNameSchema,
        url: z.string().max(2048),
        header: z
            .object({
                name: z
                    .string()
                    .regex(/^[A-Za-z0-9-]{1,64}$/, "Invalid header name")
                    .refine(
                        (name) => !RESERVED_HEADERS.has(name.toLowerCase()),
                        "Pollinations sets this header itself",
                    ),
                value: z
                    .string()
                    .min(1)
                    .max(4096)
                    .regex(/^[^\r\n\0]+$/, "Invalid header value"),
            })
            .optional(),
    })
    .strict();

const OWN_DOMAINS = ["pollinations.ai", "pollinations.app", "myceli.ai"];

export function validateMyMcpUrl(value: string): string {
    validateCommunityEndpointUrl(value);
    const url = new URL(value);
    // A trailing dot names the same host.
    const hostname = url.hostname.replace(/\.$/, "");
    const { port } = url;
    if (port) throw new Error("MCP server URL cannot use a custom port");
    if (/^[\d.]+$/.test(hostname) || !hostname.includes(".")) {
        throw new Error(
            "MCP server URL must use a public hostname, not an IP address",
        );
    }
    // Pointing back at Pollinations would loop through Gen, which also
    // answers on myceli.ai and pollinations.app.
    if (
        OWN_DOMAINS.some(
            (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
        )
    ) {
        throw new Error("MCP server URL cannot point at Pollinations");
    }
    return value;
}

/** Cut the response off once it passes the size cap. */
function capResponse(response: Response): Response {
    let size = 0;
    const body = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                size += chunk.byteLength;
                if (size > MAX_RESPONSE_BYTES) {
                    controller.error(
                        new Error("MCP server response is too large"),
                    );
                    return;
                }
                controller.enqueue(chunk);
            },
        }),
    );
    return new Response(body, response);
}

/**
 * POST one MCP message to a saved server. Redirects are followed only on the
 * same origin and only when they keep the method and body (307, 308), so the
 * saved header never reaches another host.
 */
export async function fetchMyMcp(
    url: string,
    headers: Headers,
    body: string,
    signal?: AbortSignal,
): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let target = new URL(validateMyMcpUrl(url));
    for (let hop = 0; ; hop++) {
        const response = await fetch(target, {
            method: "POST",
            headers,
            body,
            redirect: "manual",
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        const location = response.headers.get("location");
        if ((response.status !== 307 && response.status !== 308) || !location) {
            return capResponse(response);
        }
        await response.body?.cancel();
        const next = new URL(location, target);
        if (next.origin !== target.origin) {
            throw new Error(`MCP server redirects to ${next.origin}`);
        }
        if (hop === MAX_REDIRECTS) {
            throw new Error("MCP server redirects too many times");
        }
        target = next;
    }
}
