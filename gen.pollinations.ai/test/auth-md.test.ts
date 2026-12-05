import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

async function fetchWorker(
    path: string,
    init: RequestInit = {},
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://staging.gen.pollinations.ai${path}`, init),
        {
            ENTER: {
                fetch: async () => new Response("enter"),
            } as unknown as Fetcher,
            ENVIRONMENT: "test",
            LOG_LEVEL: "debug",
            LOG_FORMAT: "text",
        } as CloudflareBindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

describe("auth.md", () => {
    it("serves the agent auth guide as markdown", async () => {
        const response = await fetchWorker("/auth.md");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain("text/markdown");
        const body = await response.text();
        expect(body).toContain("# auth.md");
        expect(body).toContain("https://gen.pollinations.ai");
        expect(body).toContain("https://enter.pollinations.ai");
        expect(body).toContain(
            "https://gen.pollinations.ai/.well-known/oauth-protected-resource",
        );
        expect(body).toContain("Device authorization (RFC 8628)");
        expect(body).toContain("x402 prepaid key");
        expect(body).toContain("`generate`");
        // Documents only flows Pollinations implements; no WorkOS
        // /agent/identity endpoint is claimed.
        expect(body).not.toContain("/agent/identity");
    });
});
