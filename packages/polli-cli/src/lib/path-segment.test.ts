import { describe, expect, it } from "vitest";
import { encodePathSegment } from "./api.js";

describe("polli-cli encodePathSegment", () => {
    it("rejects dot-segment traversal and empty/NUL inputs", () => {
        for (const bad of ["", ".", "..", "a\0b"]) {
            expect(() => encodePathSegment(bad, "agent id")).toThrow(
                /Invalid agent id/,
            );
        }
    });

    it("encodes valid identifiers cleanly", () => {
        expect(encodePathSegment("agent_123", "agent id")).toBe("agent_123");
        expect(encodePathSegment("foo bar", "site name")).toBe("foo%20bar");
    });
});
