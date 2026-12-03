import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

// The origin follows the serving host, so staging points at staging enter.
const ORIGIN = "https://staging.gen.pollinations.ai";

async function fetchWorker(path: string, init?: RequestInit) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`${ORIGIN}${path}`, init),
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
            authorization_servers: ["https://staging.enter.pollinations.ai"],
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

    it("serves path-scoped metadata for every registered MCP server (RFC 9728 §3.1)", async () => {
        for (const server of MCP_SERVERS) {
            const res = await fetchWorker(
                `/.well-known/oauth-protected-resource/mcp/${server.id}`,
            );
            expect(res.status).toBe(200);
            expect(res.headers.get("Cache-Control")).toBe(
                "public, max-age=3600",
            );
            expect(await res.json()).toEqual({
                resource: `${ORIGIN}/mcp/${server.id}`,
                authorization_servers: [
                    "https://staging.enter.pollinations.ai",
                ],
                scopes_supported: [
                    "generate",
                    "profile",
                    "usage",
                    "keys",
                    "machines",
                ],
                bearer_methods_supported: ["header"],
                resource_name: server.name,
                resource_documentation: `${ORIGIN}/docs/llm.txt`,
            });
        }
    });

    it("returns 404 for unknown MCP server ids", async () => {
        const res = await fetchWorker(
            "/.well-known/oauth-protected-resource/mcp/does-not-exist",
        );
        expect(res.status).toBe(404);
    });

    it("points 401 WWW-Authenticate on /mcp/:serverId at its path-scoped metadata", async () => {
        const res = await fetchWorker("/mcp/pollinations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
            }),
        });
        expect(res.status).toBe(401);
        const expectedMetadataUrl = `${ORIGIN}/.well-known/oauth-protected-resource/mcp/pollinations`;
        expect(res.headers.get("WWW-Authenticate")).toBe(
            `Bearer resource_metadata="${expectedMetadataUrl}"`,
        );

        const metadataRes = await fetchWorker(
            new URL(expectedMetadataUrl).pathname,
        );
        expect(metadataRes.status).toBe(200);
        await expect(metadataRes.json()).resolves.toMatchObject({
            resource: `${ORIGIN}/mcp/pollinations`,
        });
    });

    it("keeps root resource_metadata on 401 for unknown /mcp/:serverId", async () => {
        const res = await fetchWorker("/mcp/does-not-exist", {
            method: "POST",
        });
        expect(res.status).toBe(401);
        expect(res.headers.get("WWW-Authenticate")).toBe(
            `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
        );
    });
});
