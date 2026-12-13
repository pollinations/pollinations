import {
    buildUrl,
    fetchWithAuth,
    MAX_JSON_BODY_BYTES,
    readBoundedText,
} from "./coreUtils.js";

const MODEL_PATHS = {
    all: "/models",
    text: "/text/models",
    image: "/image/models",
    video: "/video/models",
    audio: "/audio/models",
    embedding: "/embeddings/models",
    "3d": "/3d/models",
};

async function fetchModels(url, context) {
    const response = await fetchWithAuth(url, {}, context);

    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Failed to fetch model registry: ${response.status}`);
    }
    return JSON.parse(
        await readBoundedText(
            response,
            MAX_JSON_BODY_BYTES,
            "Model registry response",
        ),
    );
}

export function getModels(type = "all", context, filters) {
    const path = MODEL_PATHS[type];
    if (!path) throw new Error(`Unknown model type: ${type}`);
    return fetchModels(buildUrl(path, filters), context);
}

export const getImageModels = (context) => getModels("image", context);
export const getTextModels = (context) => getModels("text", context);
export const getVideoModels = (context) => getModels("video", context);
export const getEmbeddingModels = (context) => getModels("embedding", context);
export const getModel3dModels = (context) => getModels("3d", context);

async function validateAgainstRegistry(modelName, fetcher, kind, context) {
    if (!modelName) return { valid: true };
    const matches = (m) =>
        m.name === modelName || m.aliases?.includes(modelName);
    const models = await fetcher(context);
    const model = models.find(matches);
    if (model) return { valid: true, model };

    // The keyed list leaves out models the key can't pay for, such as paid-only
    // models for Quest balance. If the public list has it, let Gen give the reason.
    const publicModel = context && (await fetcher()).find(matches);
    if (publicModel) return { valid: true, model: publicModel };

    const allNames = models.flatMap((m) => [m.name, ...(m.aliases || [])]);
    const lower = modelName.toLowerCase();
    const suggestions = allNames
        .filter(
            (name) =>
                name.toLowerCase().includes(lower) ||
                lower.includes(name.toLowerCase()),
        )
        .slice(0, 3);
    return {
        valid: false,
        error: `Unknown ${kind} model "${modelName}".`,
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
