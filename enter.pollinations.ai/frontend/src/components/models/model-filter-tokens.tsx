import {
    CheckIcon,
    Dropdown,
    DropdownItem,
    EditableComboboxToken,
    SearchIcon,
} from "@pollinations/ui";
import type { FC } from "react";
import type {
    ModelQueryDraftFilter,
    ModelQueryFilter,
    ModelQueryFilterToken,
} from "./model-query.ts";
import {
    getModelQueryDraftSuggestionValue,
    getModelQuerySuggestions,
} from "./model-query.ts";

export const MODEL_FILTER_LABELS: Record<ModelQueryFilter["key"], string> = {
    access: "Access",
    source: "Source",
    status: "Status",
    success: "Success rate",
    publisher: "Publisher",
    id: "ID",
    type: "Type",
    capability: "Capability",
};

function formatFilterValue(key: ModelQueryFilter["key"], value: string) {
    if (key === "status" && value === "unknown") return "No data";
    return key === "id" || key === "publisher"
        ? value
        : value.replaceAll("-", " ");
}

type ModelFilterTokensProps = {
    scopeOptions?: (
        key: "source" | "status",
    ) => { value: string; disabled: boolean }[];
    tokens: ModelQueryFilterToken[];
    draft?: ModelQueryDraftFilter;
    pendingRemovalIndex?: number;
    onEdit: (token: ModelQueryFilterToken) => void;
    onChange: (token: ModelQueryFilterToken, value: string) => void;
};

export const ModelFilterTokens: FC<ModelFilterTokensProps> = ({
    tokens,
    scopeOptions = (key) =>
        getModelQuerySuggestions(`${key}:`, []).map((option) => ({
            value: getModelQueryDraftSuggestionValue(option).trim(),
            disabled: false,
        })),
    draft,
    pendingRemovalIndex,
    onEdit,
    onChange,
}) => {
    return (
        <>
            <SearchIcon
                aria-hidden="true"
                className="pointer-events-none ml-1 mr-0.5 h-4 w-4 shrink-0 text-theme-text-muted"
            />
            {tokens.map((token) => {
                const { key, value: current } = token.filter;
                const label = MODEL_FILTER_LABELS[key];
                const value = formatFilterValue(key, current);
                if (key === "source" || key === "status") {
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
                                                {formatFilterValue(
                                                    key,
                                                    nextValue,
                                                )}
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
                        aria-label={`Change ${label} filter: ${value}`}
                        onClick={() => onEdit(token)}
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
