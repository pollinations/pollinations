import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("MCP & proxy unconditional body limits + FFmpeg SSRF/timeout hardening", () => {
    it("applies limitMcpBody unconditionally to all POST /mcp/:serverId requests", () => {
        const mcp = readFileSync(new URL("../src/routes/mcp.ts", import.meta.url), "utf8");
        expect(mcp).not.toContain("bodyLimitedMcpServers");
        expect(mcp).toContain("return limitMcpBody(c, next);");
    });

    it("applies textBodyLimit before JSON parsing on POST /3d/:prompt and POST /v1/images/generations", () => {
        const proxy = readFileSync(new URL("../src/routes/proxy.ts", import.meta.url), "utf8");
        expect(proxy).toContain('textBodyLimit,\n        validator("json", Generate3dRequestBodySchema)');
        expect(proxy).toContain('textBodyLimit,\n        validator("json", CreateImageRequestSchema)');
    });

    it("enables global_fetch_strictly_public and fetch timeout in apps/mcp/ffmpeg", () => {
        const wr = readFileSync(new URL("../../apps/mcp/ffmpeg/wrangler.jsonc", import.meta.url), "utf8");
        const ff = readFileSync(new URL("../../apps/mcp/ffmpeg/worker.js", import.meta.url), "utf8");
        expect(wr).toContain('"global_fetch_strictly_public"');
        expect(ff).toContain("AbortSignal.timeout(15_000)");
    });
});
