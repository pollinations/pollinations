import type {
    Model3dGenerateOptions,
    Model3dResponse,
} from "@pollinations/sdk";

import { mediaInputs } from "../../../../shared/registry/media-inputs";

type Model3dInput = { id: string; inputModalities: readonly string[] };

/** Sandflow accepts only these; other 3D providers take them too. */
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export function model3dInput(model: Model3dInput, imageCount: number) {
    const text = model.inputModalities.includes("text");
    const image = model.inputModalities.includes("image");
    const imageReplacesPrompt =
        image && imageCount > 0 && !!mediaInputs(model.id)?.imageReplacesPrompt;
    return {
        requiresImage: image && !text,
        imageReplacesPrompt,
        usesPrompt: text && !imageReplacesPrompt,
    };
}

/**
 * /3d needs a path prompt. A placeholder stands in only where the model
 * ignores text, so typed words are never invented for a model that reads them.
 */
export function model3dPrompt(
    model: Model3dInput,
    prompt: string,
    imageCount: number,
): string {
    if (model3dInput(model, imageCount).usesPrompt) return prompt.trim();
    return imageCount ? "generate" : "";
}

export function model3dImageError(images: readonly { type: string }[]) {
    return images.every((image) => IMAGE_TYPES.includes(image.type))
        ? null
        : "Use PNG, JPEG or WebP images.";
}

export function model3dResolution(
    resolution?: string,
): Model3dGenerateOptions["resolution"] {
    return resolution === "low" ||
        resolution === "medium" ||
        resolution === "high"
        ? resolution
        : undefined;
}

export function model3dResult({
    buffer,
    contentType,
}: Pick<Model3dResponse, "buffer" | "contentType">) {
    const mime = contentType.split(";")[0].trim().toLowerCase();
    if (!buffer.byteLength)
        throw new Error("The model returned an empty 3D file.");
    if (mime !== "model/gltf-binary" && mime !== "model/ply")
        throw new Error("The model returned an unsupported 3D file format.");
    const extension = mime === "model/ply" ? "ply" : "glb";
    return {
        type: "3d" as const,
        url: URL.createObjectURL(new Blob([buffer], { type: mime })),
        filename: `pollinations-playground.${extension}`,
        formatLabel: extension.toUpperCase(),
    };
}
