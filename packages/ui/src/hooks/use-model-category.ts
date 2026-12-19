import type { ModelCategory, ModelInfo } from "@pollinations/sdk";

export type UseModelCategoryOptions = {
    models: readonly ModelInfo[];
    /** Only models of this category are listed. */
    category: ModelCategory;
    /** The selected model id (or name, when id is unset). */
    value: string;
};

export type UseModelCategoryValue = {
    /** Models of the category, sorted by id. */
    options: ModelInfo[];
    /** The selected model across all categories, when found. */
    currentModel: ModelInfo | undefined;
    /** Display name of the selected model, "Select" otherwise. */
    modelLabel: string;
    /** Full trigger description for screen readers. */
    accessibleLabel: string;
};

const CATEGORY_LABELS: Record<ModelCategory, string> = {
    image: "Image",
    video: "Video",
    text: "Text",
    decision: "Decision",
    audio: "Audio",
    "3d": "3D",
    embedding: "Embeddings",
    realtime: "Realtime",
};

/** Human-readable label for a model category, e.g. "embedding" -> "Embeddings". */
export function categoryLabel(category: ModelCategory): string {
    return CATEGORY_LABELS[category];
}

function modelId(model: ModelInfo): string {
    return model.id ?? model.name;
}

/**
 * Grouping and sorting for the model selector: filters the catalog down to one
 * category, sorts by id, and derives the trigger's labels for the current
 * value.
 */
export function useModelCategory({
    models,
    category,
    value,
}: UseModelCategoryOptions): UseModelCategoryValue {
    const options = models
        .filter((model) => model.category === category)
        .sort((a, b) => modelId(a).localeCompare(modelId(b)));
    const currentModel = models.find((model) => modelId(model) === value);
    const modelLabel = currentModel
        ? (currentModel.title ?? currentModel.name)
        : "Select";
    const accessibleLabel = currentModel
        ? `${CATEGORY_LABELS[category]} model: ${modelLabel}`
        : `Select ${CATEGORY_LABELS[category].toLowerCase()} model`;

    return { options, currentModel, modelLabel, accessibleLabel };
}
