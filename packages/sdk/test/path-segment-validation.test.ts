import { describe, expect, it } from "vitest";
import { encodePathSegment } from "../src/client.js";

describe("SDK encodePathSegment", () => {
    it("rejects dot-segment traversal and empty/NUL inputs", () => {
        for (const bad of ["", ".", "..", "abc\0def"]) {
            expect(() => encodePathSegment(bad, "site name")).toThrow(
                /Invalid site name/,
            );
        }
    });

    it("encodes normal and slash-containing identifiers safely", () => {
        expect(encodePathSegment("my-site", "site name")).toBe("my-site");
        expect(encodePathSegment("a/b", "site name")).toBe("a%2Fb");
    });
});
