import { describe, expect, it } from "vitest";
import {
    model3dInput,
    model3dPrompt,
    model3dResolution,
    model3dResult,
} from "./playground-3d";

describe("3D playground input", () => {
    const image = { inputModalities: ["image"], maxReferenceImages: 1 };
    const text = { inputModalities: ["text"] };
    const both = { inputModalities: ["text", "image"], maxReferenceImages: 4 };

    it("requires an image for image-only models and ignores a stale prompt", () => {
        expect(model3dInput(image)).toEqual({
            text: false,
            maxImages: 1,
            requiresImage: true,
        });
        expect(model3dPrompt(image, "old prompt", 0)).toBe("");
        expect(model3dPrompt(image, "old prompt", 1)).toBe("generate");
    });

    it("requires text for text-only models and does not use stale images", () => {
        expect(model3dInput(text).maxImages).toBe(0);
        expect(model3dPrompt(text, "", 1)).toBe("");
        expect(model3dPrompt(text, "  a chair  ", 0)).toBe("a chair");
    });

    it("accepts either input and respects catalog image limits", () => {
        expect(model3dInput(both).maxImages).toBe(4);
        expect(model3dPrompt(both, "", 0)).toBe("");
        expect(model3dPrompt(both, "", 1)).toBe("generate");
        expect(model3dPrompt(both, "a chair", 2)).toBe("a chair");
    });

    it("only forwards supported resolution values", () => {
        expect(model3dResolution("medium")).toBe("medium");
        expect(model3dResolution("1080p")).toBeUndefined();
        expect(model3dResolution()).toBeUndefined();
    });
});

describe("3D playground output", () => {
    it.each([
        ["model/gltf-binary", "glb"],
        ["model/ply; charset=binary", "ply"],
    ])("creates a downloadable %s result", (contentType, extension) => {
        const result = model3dResult({
            contentType,
            buffer: new Uint8Array([1, 2, 3]).buffer,
        });
        try {
            expect(result.type).toBe("3d");
            expect(result.filename).toBe(
                `pollinations-playground.${extension}`,
            );
            expect(result.formatLabel).toBe(extension.toUpperCase());
        } finally {
            URL.revokeObjectURL(result.url);
        }
    });

    it("rejects empty and unexpected response bodies", () => {
        expect(() =>
            model3dResult({
                contentType: "model/gltf-binary",
                buffer: new ArrayBuffer(0),
            }),
        ).toThrow("empty 3D file");
        expect(() =>
            model3dResult({
                contentType: "application/json",
                buffer: new ArrayBuffer(3),
            }),
        ).toThrow("unsupported 3D file");
    });
});
