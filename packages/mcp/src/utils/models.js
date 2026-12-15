import { getAuthHeaders } from "./authUtils.js";
import { buildUrl } from "./coreUtils.js";

const MODEL_PATHS = {
    all: "/models",
    text: "/text/models",
    image: "/image/models",
    video: "/video/models",
    audio: "/audio/models",
    embedding: "/embeddings/models",
    "3d": "/3d/models",
};

async function fetchModels(url, context, options = {}) {
    const headers = getAuthHeaders(context);
    if (options?.reliability) {
        headers["Pollinations-Model-Reliability"] = options.reliability;
    }
    const response = await fetch(url, {
        headers,
    });

    if (!response.ok) {
        throw new Error(`Failed to fetch model registry: ${response.status}`);
    }
    return response.json();
}

export function getModels(type = "all", context, filters, options) {
    const path = MODEL_PATHS[type];
    if (!path) throw new Error(`Unknown model type: ${type}`);
    return fetchModels(buildUrl(path, filters), context, options);
}

export const getImageModels = (context, options) =>
    getModels("image", context, undefined, options);
export const getTextModels = (context, options) =>
    getModels("text", context, undefined, options);
export const getVideoModels = (context, options) =>
    getModels("video", context, undefined, options);
export const getEmbeddingModels = (context, options) =>
    getModels("embedding", context, undefined, options);
export const getModel3dModels = (context, options) =>
    getModels("3d", context, undefined, options);

async function validateAgainstRegistry(modelName, fetcher, kind, context) {
    if (!modelName) return { valid: true };
    const find = (list, name) =>
        list.find((m) => m.name === name || m.aliases?.includes(name));
    const models = await fetcher(context, { reliability: "all" });
    // Gen tries a comma-separated list of models in order.
    const names = modelName.includes(",")
        ? modelName
              .split(",")
              .map((name) => name.trim())
              .filter(Boolean)
        : [modelName];
    let unknown = names.filter((name) => !find(models, name));

    // The keyed list leaves out models the key can't pay for, such as paid-only
    // models for Quest balance. If the public list has it, let Gen give the reason.
    const publicModels =
        unknown.length && context
            ? await fetcher(undefined, { reliability: "all" })
            : [];
    unknown = unknown.filter((name) => !find(publicModels, name));
    if (unknown.length === 0)
        return {
            valid: true,
            model: find(models, names[0]) ?? find(publicModels, names[0]),
        };

    const allNames = models.flatMap((m) => [m.name, ...(m.aliases || [])]);
    const lower = unknown[0].toLowerCase();
    const suggestions = allNames
        .filter(
            (name) =>
                name.toLowerCase().includes(lower) ||
                lower.includes(name.toLowerCase()),
        )
        .slice(0, 3);
    return {
        valid: false,
        error: `Unknown ${kind} model "${unknown[0]}".`,
        suggestions:
            suggestions.length > 0 ? suggestions : allNames.slice(0, 5),
        availableCount: models.length,
    };
}

export const validateImageModel = (name, context) =>
    validateAgainstRegistry(name, getImageModels, "image", context);

export const validateTextModel = (name, context) =>
    validateAgainstRegistry(name, getTextModels, "text", context);

export const validateVideoModel = (name, context) =>
    validateAgainstRegistry(name, getVideoModels, "video", context);

export const validateEmbeddingModel = (name, context) =>
    validateAgainstRegistry(name, getEmbeddingModels, "embedding", context);

export const validateModel3d = (name, context) =>
    validateAgainstRegistry(name, getModel3dModels, "3D", context);
