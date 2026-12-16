import type { ModelCategory, ModelInfo } from "@pollinations/sdk";
import { useMemo } from "react";

export function modelId(model: ModelInfo): string {
    return model.id ?? model.name;
}

/** The models of one category, sorted by id, and the one currently selected. */
export function useModelCategory(
    models: readonly ModelInfo[],
    category: ModelCategory,
    value: string,
): { models: ModelInfo[]; selected: ModelInfo | undefined } {
    return useMemo(
        () => ({
            models: models
                .filter((model) => model.category === category)
                .sort((a, b) => modelId(a).localeCompare(modelId(b))),
            selected: models.find((model) => modelId(model) === value),
        }),
        [models, category, value],
    );
}
