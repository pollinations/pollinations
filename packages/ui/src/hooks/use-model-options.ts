import { useMemo } from "react";

export type ModelOption = {
    id?: string;
    name: string;
    category?: string;
};

export const modelOptionId = (model: ModelOption) => model.id ?? model.name;

/** One category's models in id order, and the selected one from the whole list. */
export function useModelOptions<T extends ModelOption>(
    models: readonly T[],
    category: T["category"],
    value: string,
) {
    const options = useMemo(
        () =>
            models
                .filter((model) => model.category === category)
                .sort((a, b) =>
                    modelOptionId(a).localeCompare(modelOptionId(b)),
                ),
        [models, category],
    );
    return {
        options,
        selected: models.find((model) => modelOptionId(model) === value),
    };
}

export type UseModelOptionsResult = ReturnType<typeof useModelOptions>;
