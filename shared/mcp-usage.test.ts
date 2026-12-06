import { describe, expect, it } from "vitest";
import { withMcpUsageHeaders } from "./mcp-usage.ts";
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
});
