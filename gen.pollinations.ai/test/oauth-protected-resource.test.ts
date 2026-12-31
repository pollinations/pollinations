import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { MCP_SERVER_IDS } from "@shared/registry/mcp.ts";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

// The origin follows the serving host, so staging points at staging enter.
const ORIGIN = "https://gen.pollinations.dev";

async function fetchWorker(path: string, origin = ORIGIN) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`${origin}${path}`),
        { ENVIRONMENT: "test" } as CloudflareBindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

describe("RFC 9728 protected resource metadata", () => {
    it("names the enter authorization server and is linked from llms.txt", async () => {
        const res = await fetchWorker("/.well-known/oauth-protected-resource");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            resource: ORIGIN,
            authorization_servers: ["https://enter.pollinations.dev"],
            scopes_supported: [
                "generate",
                "profile",
                "usage",
                "keys",
                "machines",
            ],
            bearer_methods_supported: ["header"],
            resource_name: "Pollinations API",
            resource_documentation: `${ORIGIN}/docs/llm.txt`,
        });

        const llms = await (await fetchWorker("/llms.txt")).text();
        expect(llms).toContain("/.well-known/oauth-protected-resource");
    });

    // A local or preview host serves no authorization server of its own.
    it("points local hosts at production enter, not at themselves", async () => {
        const res = await fetchWorker(
            "/.well-known/oauth-protected-resource",
            "http://127.0.0.1:8788",
        );
        expect(await res.json()).toMatchObject({
            resource: "http://127.0.0.1:8788",
            authorization_servers: ["https://enter.pollinations.ai"],
        });
    });

    it.each(MCP_SERVER_IDS)(
        "describes /mcp/%s as its own resource",
        async (id) => {
            const path = `/.well-known/oauth-protected-resource/mcp/${id}`;
            const res = await fetchWorker(path);
            expect(res.status).toBe(200);
            const metadata = (await res.json()) as {
                scopes_supported: string[];
            };
            expect(metadata).toMatchObject({
                resource: `${ORIGIN}/mcp/${id}`,
                authorization_servers: ["https://enter.pollinations.dev"],
                scopes_supported: ["machines", "pollinations-code"].includes(id)
                    ? ["generate", "machines"]
                    : ["generate"],
            });

            const denied = await fetchWorker(`/mcp/${id}`);
            expect(denied.status).toBe(401);
            expect(denied.headers.get("WWW-Authenticate")).toBe(
                `Bearer resource_metadata="${ORIGIN}${path}", scope="${metadata.scopes_supported.join(" ")}"`,
            );
        },
    );

    it("has no metadata for an unknown MCP server", async () => {
        const res = await fetchWorker(
            "/.well-known/oauth-protected-resource/mcp/nope",
        );
        expect(res.status).toBe(404);
    });
});
