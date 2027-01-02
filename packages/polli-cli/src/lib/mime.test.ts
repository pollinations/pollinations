import { describe, expect, it } from "vitest";
import { mimeTypeFor } from "./mime.js";

describe("mimeTypeFor", () => {
    it.each([
        ["fox.glb", "model/gltf-binary"],
        ["fox.gltf", "model/gltf+json"],
        ["notes.md", "text/markdown"],
        ["data.csv", "text/csv"],
        ["photo.png", "image/png"],
        ["FOX.GLB", "model/gltf-binary"],
    ])("maps %s to %s", (file, expected) => {
        expect(mimeTypeFor(file)).toBe(expected);
    });

    it("falls back to application/octet-stream for unknown extensions", () => {
        expect(mimeTypeFor("archive.xyz123")).toBe("application/octet-stream");
        expect(mimeTypeFor("no-extension")).toBe("application/octet-stream");
    });
});
