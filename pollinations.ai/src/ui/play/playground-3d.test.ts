import { describe, expect, it } from "vitest";
import {
    model3dImageError,
    model3dInput,
    model3dPrompt,
    model3dResolution,
    model3dResult,
} from "./playground-3d";

describe("3D playground input", () => {
    const image = { id: "stability-ai/sf3d", inputModalities: ["image"] };
    const text = { id: "tripo3d/p2", inputModalities: ["text"] };
    const both = {
        id: "sandflow/sand3d-instant-v1:paid",
        inputModalities: ["text", "image"],
    };
    const imageFirst = {
        id: "sandflow/dust-v1-9b",
        inputModalities: ["text", "image"],
    };

    it("requires an image for image-only models and ignores a stale prompt", () => {
        expect(model3dInput(image, 0)).toMatchObject({
            requiresImage: true,
            usesPrompt: false,
        });
        expect(model3dPrompt(image, "old prompt", 0)).toBe("");
        expect(model3dPrompt(image, "old prompt", 1)).toBe("generate");
    });

    it("requires text for text-only models and does not use stale images", () => {
        expect(model3dPrompt(text, "", 1)).toBe("");
        expect(model3dPrompt(text, "  a chair  ", 0)).toBe("a chair");
    });

    it("never invents a prompt for a model that requires text", () => {
        expect(model3dInput(both, 1)).toMatchObject({
            usesPrompt: true,
            promptOptional: false,
        });
        expect(model3dPrompt(both, "", 0)).toBe("");
        expect(model3dPrompt(both, "", 1)).toBe("");
        expect(model3dPrompt(both, "a chair", 2)).toBe("a chair");
    });

    it.each(["hyper3d/rodin-2.5", "sandflow/sand3d-object-v1"])(
        "runs %s from an image alone with a blank prompt",
        (id) => {
            const model = { id, inputModalities: ["text", "image"] };
            expect(model3dInput(model, 1).promptOptional).toBe(true);
            expect(model3dPrompt(model, "  ", 1)).toBe(" ");
            expect(model3dPrompt(model, " a chair ", 1)).toBe("a chair");
            expect(model3dInput(model, 0).promptOptional).toBe(false);
            expect(model3dPrompt(model, "", 0)).toBe("");
        },
    );

    it("drops the prompt where an attached image replaces it", () => {
        expect(model3dInput(imageFirst, 0).usesPrompt).toBe(true);
        expect(model3dPrompt(imageFirst, "a chair", 0)).toBe("a chair");
        expect(model3dInput(imageFirst, 1)).toMatchObject({
            imageReplacesPrompt: true,
            usesPrompt: false,
        });
        expect(model3dPrompt(imageFirst, "a chair", 1)).toBe("generate");
    });

    it("accepts only PNG, JPEG and WebP reference images", () => {
        expect(
            model3dImageError([
                { type: "image/png" },
                { type: "image/jpeg" },
                { type: "image/webp" },
            ]),
        ).toBeNull();
        expect(model3dImageError([{ type: "image/gif" }])).toBe(
            "Use PNG, JPEG or WebP images.",
        );
    });

    it("only forwards supported resolution values", () => {
        expect(model3dResolution("medium")).toBe("medium");
        expect(model3dResolution("ultra")).toBe("ultra");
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
