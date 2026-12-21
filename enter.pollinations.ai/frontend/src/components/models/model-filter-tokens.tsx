import {
    CheckIcon,
    Dropdown,
    DropdownItem,
    EditableComboboxToken,
    SearchIcon,
    Surface,
    TabButton,
} from "@pollinations/ui";
import { modelFilterOption } from "@shared/model-filters.ts";
import type { FC, Ref } from "react";
import { modelHealthLabels } from "./model-info.ts";
import type {
    ModelQueryDraftFilter,
    ModelQueryFilter,
    ModelQueryFilterToken,
} from "./model-query.ts";
import {
    MODEL_SCOPE_VALUES,
    matchingModelCategories,
    modelFeatureLabel,
    type modelFilterOptions,
    modelQueryAfterToggle,
    modelScopeOptions,
} from "./model-query.ts";
import {
    CATALOG_CATEGORIES,
    type ModelCategory,
    sectionLabels,
} from "./model-search.ts";
import type { ModelPrice } from "./types.ts";

export const MODEL_FILTER_LABELS: Record<ModelQueryFilter["key"], string> = {
    input: "Input",
    access: "Access",
    source: "Source",
    status: "Status",
    success: "Success rate",
    publisher: "Publisher",
    id: "ID",
    type: "Type",
    capability: "Capability",
};

export const HIDE_UNAVAILABLE = "Hide unavailable";

function formatFilterValue(filter: ModelQueryFilter) {
    if (filter.key === "id" || filter.key === "publisher") return filter.value;
    if (filter.key === "capability") return modelFeatureLabel(filter.value);
    if (
        filter.key === "status" &&
        filter.value !== "all" &&
        filter.value !== "reliable"
    )
        return filter.value === "hide-down"
            ? HIDE_UNAVAILABLE
            : modelHealthLabels[filter.value];
    return filter.value.replaceAll("-", " ");
}

export function ModelFilters({
    category,
    onCategory,
    expanded,
    groups,
    moreRef,
    categoryModels,
    models,
    query,
    onChange,
}: {
    category: ModelCategory;
    onCategory: (category: ModelCategory) => void;
    expanded: boolean;
    groups: ReturnType<typeof modelFilterOptions>;
    moreRef: Ref<HTMLDivElement>;
    categoryModels: ModelPrice[];
    models: ModelPrice[];
    query: string;
    onChange: (query: string) => void;
}) {
    const available = matchingModelCategories(models, query);
    const [source] = modelScopeOptions(categoryModels, query);
    const categories = {
        key: "category" as const,
        options: CATALOG_CATEGORIES.map((value) => ({
            value,
            label: sectionLabels[value],
            active: category === value,
            disabled: category !== value && !available.has(value),
        })),
    };
    function renderGroup({
        key,
        options,
    }:
        | typeof categories
        | ReturnType<typeof modelScopeOptions>[number]
        | ReturnType<typeof modelFilterOptions>[number]) {
        if (!options.length) return null;
        const label =
            key === "category"
                ? "Category"
                : key === "capability"
                  ? "Features"
                  : MODEL_FILTER_LABELS[key];
        return (
            <fieldset
                key={key}
                aria-label={label}
                data-filter={key}
                className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:gap-2"
            >
                <span className="text-xs font-semibold text-theme-text-muted sm:w-16 sm:shrink-0 sm:leading-7">
                    {label}
                </span>
                <div className="flex min-w-0 flex-wrap gap-1">
                    {options.map(({ value, label, active, disabled }) => (
                        <TabButton
                            key={value}
                            data-value={value}
                            active={active}
                            disabled={disabled}
                            size="xs"
                            title={
                                key === "capability"
                                    ? modelFilterOption(value).title
                                    : undefined
                            }
                            className="min-h-7 max-w-full [overflow-wrap:anywhere]"
                            onClick={() => {
                                if (key === "category")
                                    onCategory(
                                        active
                                            ? "all"
                                            : (value as ModelCategory),
                                    );
                                else
                                    onChange(
                                        modelQueryAfterToggle(
                                            query,
                                            key,
                                            value,
                                        ),
                                    );
                            }}
                        >
                            {label}
                        </TabButton>
                    ))}
                </div>
            </fieldset>
        );
    }

    return (
        <div className="flex flex-col gap-2">
            {renderGroup(source)}
            {renderGroup(categories)}
            {expanded && (
                <Surface>
                    <div ref={moreRef} className="flex flex-col gap-2">
                        {groups.map(renderGroup)}
                    </div>
                </Surface>
            )}
        </div>
    );
}

type ModelFilterTokensProps = {
    scopeOptions?: (
        key: "source" | "status",
    ) => { value: string; disabled: boolean }[];
    tokens: ModelQueryFilterToken[];
    draft?: ModelQueryDraftFilter;
    pendingRemovalIndex?: number;
    onEdit: (token: ModelQueryFilterToken) => void;
    onChange?: (token: ModelQueryFilterToken, value: string) => void;
    onRemove?: (token: ModelQueryFilterToken) => void;
};

export const ModelFilterTokens: FC<ModelFilterTokensProps> = ({
    tokens,
    scopeOptions = (key) =>
        MODEL_SCOPE_VALUES[key].map((value) => ({
            value,
            disabled: false,
        })),
    draft,
    pendingRemovalIndex,
    onEdit,
    onChange,
    onRemove,
}) => {
    return (
        <>
            <SearchIcon
                aria-hidden="true"
                className="pointer-events-none sm:ml-1 sm:mr-0.5 h-4 w-4 shrink-0 text-theme-text-muted"
            />
            {tokens.map((token) => {
                const { key, value: current } = token.filter;
                const label =
                    onRemove && token.filter.key === "capability"
                        ? "Feature"
                        : MODEL_FILTER_LABELS[token.filter.key];
                const value = formatFilterValue(token.filter);
                if (onChange && (key === "source" || key === "status")) {
                    return (
                        <Dropdown
                            key={`${token.index}:${token.filter.key}`}
                            className="catalog-filter-menu min-w-32 p-1"
                            trigger={() => (
                                <EditableComboboxToken
                                    label={label}
                                    value={value}
                                    className={
                                        current === "unknown"
                                            ? "catalog-filter-trigger"
                                            : "catalog-filter-trigger capitalize"
                                    }
                                    highlighted={
                                        pendingRemovalIndex === token.index
                                    }
                                    aria-label={`Change ${label} filter: ${value}`}
                                />
                            )}
                        >
                            {(close) =>
                                scopeOptions(key).map(
                                    ({ value: nextValue, disabled }) => {
                                        const selected = current === nextValue;
                                        return (
                                            <DropdownItem
                                                key={nextValue}
                                                type="button"
                                                disabled={disabled && !selected}
                                                aria-pressed={selected}
                                                onClick={() => {
                                                    onChange(token, nextValue);
                                                    close();
                                                }}
                                                className={`catalog-filter-option disabled:cursor-not-allowed! disabled:opacity-50 ${nextValue === "unknown" ? "" : "capitalize"}`}
                                            >
                                                {key === "status" &&
                                                nextValue === "unknown"
                                                    ? modelHealthLabels.unknown
                                                    : nextValue}
                                                <CheckIcon
                                                    aria-hidden="true"
                                                    className={`ml-auto h-3.5 w-3.5 shrink-0 ${selected ? "" : "invisible"}`}
                                                />
                                            </DropdownItem>
                                        );
                                    },
                                )
                            }
                        </Dropdown>
                    );
                }
                return (
                    <EditableComboboxToken
                        key={`${token.index}:${token.token}`}
                        label={label}
                        value={value}
                        highlighted={pendingRemovalIndex === token.index}
                        compact={!!onRemove && token.filter.key !== "input"}
                        className={
                            onRemove &&
                            token.filter.key !== "id" &&
                            token.filter.key !== "status" &&
                            token.filter.key !== "capability"
                                ? "capitalize"
                                : undefined
                        }
                        aria-label={`Change ${label} filter: ${value}`}
                        onClick={() => onEdit(token)}
                        onRemove={onRemove ? () => onRemove(token) : undefined}
                    />
                );
            })}
            {draft && (
                <div className="flex h-7 max-w-full shrink-0 items-center text-xs">
                    <span className="py-1 pl-1.5 pr-1 text-theme-text-muted">
                        {MODEL_FILTER_LABELS[draft.key]}:
                    </span>
                </div>
            )}
        </>
    );
};
