import type {
    Model3dGenerateOptions,
    Model3dResponse,
} from "@pollinations/sdk";

type Model3dInput = {
    inputModalities: readonly string[];
    maxReferenceImages?: number;
};

export function model3dInput(model: Model3dInput) {
    const text = model.inputModalities.includes("text");
    const image = model.inputModalities.includes("image");
    return {
        text,
        maxImages: image ? (model.maxReferenceImages ?? 1) : 0,
        requiresImage: image && !text,
    };
}

export function model3dPrompt(
    model: Model3dInput,
    prompt: string,
    imageCount: number,
): string {
    const input = model3dInput(model);
    if (input.requiresImage && !imageCount) return "";
    if (input.text && prompt.trim()) return prompt.trim();
    return input.maxImages && imageCount ? "generate" : "";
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
