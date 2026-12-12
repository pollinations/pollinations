import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("OAuth & CLI/SDK fetch timeout and redirect hardening", () => {
    it("sets redirect: manual and AbortSignal.timeout on auth server fetches", () => {
        const src = readFileSync(
            new URL("../src/server.ts", import.meta.url),
            "utf8",
        );
        const manualMatches = src.match(/redirect:\s*"manual"/g) ?? [];
        const timeoutMatches =
            src.match(/AbortSignal\.timeout\(10_000\)/g) ?? [];
        expect(manualMatches.length).toBeGreaterThanOrEqual(2);
        expect(timeoutMatches.length).toBeGreaterThanOrEqual(2);
    });
});
