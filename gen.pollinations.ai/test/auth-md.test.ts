import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

// The origin follows the serving host, so staging points at staging enter.
const ORIGIN = "https://staging.gen.pollinations.ai";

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

describe("auth.md agent registration document", () => {
    it("serves the RFC 8628 device-flow recipe with origin-correct URLs", async () => {
        for (const path of ["/auth.md", "/.well-known/auth.md"]) {
            const res = await fetchWorker(path);
            expect(res.status).toBe(200);
            expect(res.headers.get("content-type")).toContain("text/markdown");
            const body = await res.text();
            // The device flow endpoints must point at the serving host's
            // enter sibling, like the RFC 9728 pointer.
            expect(body).toContain(
                "https://staging.enter.pollinations.ai/api/device/code",
            );
            expect(body).toContain(
                "https://staging.enter.pollinations.ai/api/device/token",
            );
            expect(body).toContain(
                "urn:ietf:params:oauth:grant-type:device_code",
            );
            expect(body).toContain("https://staging.gen.pollinations.ai/v1/");
            // No unsubstituted placeholders.
            expect(body).not.toContain("{{ORIGIN}}");
            expect(body).not.toContain("{{ENTER}}");
            expect(body).not.toContain("{{SCOPES}}");
        }
    });

    it("lists the scopes from the single source of truth", async () => {
        const body = await (await fetchWorker("/auth.md")).text();
        expect(body).toContain("profile");
        expect(body).toContain("usage");
        expect(body).toContain("keys");
    });

    // A local or preview host serves no authorization server of its own.
    it("points local hosts at production enter, not at themselves", async () => {
        const body = await (
            await fetchWorker("/auth.md", "http://127.0.0.1:8788")
        ).text();
        expect(body).toContain("https://enter.pollinations.ai/api/device/code");
        expect(body).not.toContain("http://127.0.0.1:8788/api/device/code");
    });

    it("is linked from llms.txt so agents find it before hunting metadata", async () => {
        const llms = await (await fetchWorker("/llms.txt")).text();
        expect(llms).toContain("[auth.md](/auth.md)");
    });
});
