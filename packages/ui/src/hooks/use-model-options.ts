import { useMemo } from "react";

/**
 * The model fields option grouping and sorting need. Structural, so SDK
 * `ModelInfo` values fit without this hook importing the SDK.
 */
export type ModelOptionModel = {
    /** Falls back to `name` when absent. */
    id?: string;
    name: string;
    /** Display name. Falls back to `name` when absent. */
    title?: string;
    category?: string;
    description?: string;
    paid_only?: boolean;
};

export type ModelOption<T extends ModelOptionModel = ModelOptionModel> = {
    /** `model.id ?? model.name`. */
    id: string;
    /** `model.title ?? model.name`. */
    label: string;
    category: string | undefined;
    description: string | undefined;
    paidOnly: boolean | undefined;
    model: T;
};

export type ModelOptionGroup<T extends ModelOptionModel = ModelOptionModel> = {
    category: string | undefined;
    options: ModelOption<T>[];
};

export type UseModelOptionsOptions<
    T extends ModelOptionModel = ModelOptionModel,
> = {
    models: readonly T[];
    /** Keep only this category. Omit to group every category. */
    category?: string;
    /** Selected model id, matched against every model, not just `category`. */
    value?: string;
};

export type UseModelOptionsResult<
    T extends ModelOptionModel = ModelOptionModel,
> = {
    /** Options in `category` (or all categories), sorted by model id. */
    options: ModelOption<T>[];
    /**
     * `options` grouped by category, in the order categories first appear in
     * `models`. Empty groups are omitted.
     */
    groups: ModelOptionGroup<T>[];
    /**
     * Option for `value`, searched across all `models` in input order, even
     * when it sits outside `category`. `undefined` when nothing matches.
     */
    current: ModelOption<T> | undefined;
};

function toOption<T extends ModelOptionModel>(model: T): ModelOption<T> {
    return {
        id: model.id ?? model.name,
        label: model.title ?? model.name,
        category: model.category,
        description: model.description,
        paidOnly: model.paid_only,
        model,
    };
}

/**
 * Grouping and sorting behind `ModelSelector`: filter to a category, sort
 * by model id, group by category, and resolve the selected model. Pure
 * data in, options out; the input array is not mutated and duplicate ids
 * are kept, as the selector rendered them.
 */
export function useModelOptions<T extends ModelOptionModel>(
    input: UseModelOptionsOptions<T>,
): UseModelOptionsResult<T> {
    const { models, category, value } = input;
    return useMemo(() => {
        const options = models
            .filter(
                (model) =>
                    category === undefined || model.category === category,
            )
            .map(toOption)
            .sort((a, b) => a.id.localeCompare(b.id));

        const groups: ModelOptionGroup<T>[] = [];
        const groupByCategory = new Map<
            string | undefined,
            ModelOptionGroup<T>
        >();
        // Seed group order from input order, then fill in sorted order.
        for (const model of models) {
            if (category !== undefined && model.category !== category) continue;
            if (!groupByCategory.has(model.category)) {
                const group: ModelOptionGroup<T> = {
                    category: model.category,
                    options: [],
                };
                groupByCategory.set(model.category, group);
                groups.push(group);
            }
        }
        for (const option of options) {
            groupByCategory.get(option.category)?.options.push(option);
        }

        const currentModel =
            value === undefined
                ? undefined
                : models.find((model) => (model.id ?? model.name) === value);
        return {
            options,
            groups,
            current: currentModel ? toOption(currentModel) : undefined,
        };
    }, [models, category, value]);
}
