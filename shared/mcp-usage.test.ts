import { describe, expect, it } from "vitest";
import { parseMcpUsageHeaders, withMcpUsageHeaders } from "./mcp-usage.ts";
import { MCP_USAGE_HEADERS } from "./registry/mcp.ts";

const receipt = {
    cost: 0,
    tool: "example",
    status: 500,
    adjustmentId: "example.v1",
    adjustmentUnits: 0,
};

describe("withMcpUsageHeaders", () => {
    it("keeps an ASCII error readable", () => {
        const response = withMcpUsageHeaders(new Response("body"), {
            ...receipt,
            error: "plain error",
        });
        expect(response.headers.get(MCP_USAGE_HEADERS.error)).toBe(
            "plain error",
        );
    });

    it("sanitizes non-ASCII error text instead of throwing", () => {
        const response = withMcpUsageHeaders(new Response("body"), {
            ...receipt,
            error: "café 😀\nnext",
        });
        expect(response.headers.get(MCP_USAGE_HEADERS.error)).toBe(
            "caf? ? next",
        );
    });

    it("sanitizes and caps a hostile tool name instead of throwing", () => {
        const response = withMcpUsageHeaders(new Response("body"), {
            ...receipt,
            tool: `bash\ncafé${"x".repeat(200)}`,
        });
        const tool = response.headers.get(MCP_USAGE_HEADERS.tool);
        expect(tool).toBe(`bash caf?${"x".repeat(119)}`);
        expect(tool).toHaveLength(128);
    });

    it("accepts a tool name that is not a string", () => {
        const response = withMcpUsageHeaders(new Response("body"), {
            ...receipt,
            tool: 42 as unknown as string,
        });
        expect(response.headers.get(MCP_USAGE_HEADERS.tool)).toBe("42");
    });

    it("writes a receipt Gen can parse for a blank tool name", () => {
        for (const tool of ["", " ", "\n", [] as unknown as string]) {
            const response = withMcpUsageHeaders(new Response("body"), {
                ...receipt,
                tool,
            });
            expect(parseMcpUsageHeaders(response.headers)?.tool).toBe(
                "unknown",
            );
        }
    });
});
