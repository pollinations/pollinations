import type { ModelCategory, ModelInfo } from "@pollinations/sdk";
import { useMemo } from "react";

export type ModelSelectorCategory = ModelCategory;

export type ModelOptions = {
    /** Models of this category, ordered by id. */
    options: readonly ModelInfo[];
    current: ModelInfo | undefined;
    /** Title (or name) of the selected model, or "Select". */
    label: string;
    /** "Image model: Flux" for a selection, "Select image model" otherwise. */
    accessibleLabel: string;
};

const CATEGORY_LABELS: Record<ModelSelectorCategory, string> = {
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
export function categoryLabel(category: ModelSelectorCategory): string {
    return CATEGORY_LABELS[category];
}

/** The id a model is selected by, falling back to its name. */
export function modelId(model: ModelInfo): string {
    return model.id ?? model.name;
}

/**
 * The models a selector offers for one category, the selected model, and the
 * labels a trigger shows.
 */
export function useModelOptions(
    models: readonly ModelInfo[],
    category: ModelSelectorCategory,
    value: string,
): ModelOptions {
    const options = useMemo(
        () =>
            models
                .filter((model) => model.category === category)
                .sort((a, b) => modelId(a).localeCompare(modelId(b))),
        [models, category],
    );
    const current = models.find((model) => modelId(model) === value);
    const label = current ? (current.title ?? current.name) : "Select";
    const accessibleLabel = current
        ? `${CATEGORY_LABELS[category]} model: ${label}`
        : `Select ${CATEGORY_LABELS[category].toLowerCase()} model`;

    return { options, current, label, accessibleLabel };
}
