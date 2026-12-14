import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Mirrors multipart-preparse-body-limits.test.ts (upstream PR #22064): the two
// speech routes are multipart-capable POSTs whose resolveModel middleware parses
// the body before generationAccess can reject an anonymous request, so a
// pre-parse bodyLimit must precede resolveModel in both chains.

const source = readFileSync(
    new URL("../src/routes/audio.ts", import.meta.url),
    "utf8",
);

function chainWindow(route: string): string {
    const at = source.indexOf(`supportedEndpoint: "${route}",`);
    expect(at).toBeGreaterThan(-1);
    return source.slice(Math.max(0, at - 800), at);
}

describe("pre-parse bodyLimit precedes resolveModel on the speech routes", () => {
    it("guards /v1/audio/speech (multipart + JSON pre-auth buffering)", () => {
        const window = chainWindow("/v1/audio/speech");
        const resolveAt = window.lastIndexOf("resolveModel(");
        const limitAt = window.lastIndexOf("bodyLimit({");
        expect(resolveAt).toBeGreaterThan(-1);
        expect(limitAt).toBeGreaterThan(-1);
        expect(limitAt).toBeLessThan(resolveAt);
    });

    it("guards /v1/audio/speech/with-timestamps (double parse via textCache)", () => {
        const window = chainWindow("/v1/audio/speech/with-timestamps");
        const resolveAt = window.lastIndexOf("resolveModel(");
        const limitAt = window.lastIndexOf("bodyLimit({");
        expect(resolveAt).toBeGreaterThan(-1);
        expect(limitAt).toBeGreaterThan(-1);
        expect(limitAt).toBeLessThan(resolveAt);
    });

    it("caps at the documented 50 MB family ceiling (51 MiB gate)", () => {
        const at = source.indexOf(
            'message: "Speech request must be 50 MB or smaller."',
        );
        expect(at).toBeGreaterThan(-1);
        expect(source).toContain("maxSize: 51 * 1024 * 1024");
    });
});
