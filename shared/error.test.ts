import { describe, expect, it } from "vitest";
import { ensureUpstreamOk, truncateString } from "./error.ts";

describe("ensureUpstreamOk error bodies", () => {
    it("bounds an oversized upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("x".repeat(70_000), { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: undefined,
        });
    });

    it("keeps a small upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("upstream detail", { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: "upstream detail",
        });
    });
});

describe("truncateString", () => {
    it("cuts diagnostics on code points, not UTF-16 halves", () => {
        const value = `${"a".repeat(1999)}😀tail`;
        const truncated = truncateString(value, 2000);
        expect(truncated).toBe(`${"a".repeat(1999)}😀...`);
        expect(truncated?.isWellFormed()).toBe(true);
    });
});
