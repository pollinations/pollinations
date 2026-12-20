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

async function fetchModels(url, context, headers = {}) {
    const response = await fetch(url, {
        headers: { ...getAuthHeaders(context), ...headers },
    });

    if (!response.ok) {
        throw new Error(`Failed to fetch model registry: ${response.status}`);
    }
    return response.json();
}

export function getModels(type = "all", context, filters) {
    const path = MODEL_PATHS[type];
    if (!path) throw new Error(`Unknown model type: ${type}`);
    return fetchModels(buildUrl(path, filters), context);
}

// Explicit model selection must not inherit the discovery reliability filter.
function getValidationModels(type, context) {
    return fetchModels(buildUrl(MODEL_PATHS[type]), context, {
        "Pollinations-Model-Reliability": "all",
    });
}

export const getImageModels = (context) =>
    getValidationModels("image", context);
export const getTextModels = (context) => getValidationModels("text", context);
export const getVideoModels = (context) =>
    getValidationModels("video", context);
export const getEmbeddingModels = (context) =>
    getValidationModels("embedding", context);
export const getModel3dModels = (context) => getValidationModels("3d", context);

async function validateAgainstRegistry(modelName, fetcher, kind, context) {
    if (!modelName) return { valid: true };
    const find = (list, name) =>
        list.find((m) => m.name === name || m.aliases?.includes(name));
    const models = await fetcher(context);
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
    const publicModels = unknown.length && context ? await fetcher() : [];
    unknown = unknown.filter((name) => !find(publicModels, name));
    if (unknown.length === 0)
        return {
            valid: true,
            model: find(models, names[0]) ?? find(publicModels, names[0]),
        };

        // A key that can pay for none of this kind (e.g. quest credit and
    // paid-only video models) sees an empty list; suggest from the public
    // list instead so the message can still name the closest model.
    const suggestionSource = models.length > 0 ? models : publicModels;
    const allNames = suggestionSource.flatMap((m) => [
        m.name,
        ...(m.aliases || []),
    ]);
    const lower = unknown[0].toLowerCase();
    const matched = allNames
        .filter(
            (name) =>
                name.toLowerCase().includes(lower) ||
                lower.includes(name.toLowerCase()),
        )
        .slice(0, 3);
    const suggestions = matched.length > 0 ? matched : allNames.slice(0, 5);
    return {
        valid: false,
        error:
            `Unknown ${kind} model "${unknown[0]}".` +
            (suggestions.length > 0
                ? ` Did you mean: ${suggestions.join(", ")}?`
                : ""),
        suggestions,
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
