import {
    Button,
    CheckIcon,
    ChevronIcon,
    Dropdown,
    DropdownItem,
    EditableComboboxToken,
    ScrollArea,
    SearchIcon,
    TabButton,
} from "@pollinations/ui";
import { ModelFilterTabs } from "@shared/model-filter-tabs.tsx";
import { type FC, useRef, useState } from "react";
import type {
    ModelQueryDraftFilter,
    ModelQueryFilter,
    ModelQueryFilterToken,
} from "./model-query.ts";
import {
    getModelQueryDraftSuggestionValue,
    getModelQuerySuggestions,
    modelFilterOptions,
    modelQueryAfterToggle,
    playFilterOptions,
} from "./model-query.ts";
import type { ModelPrice } from "./types.ts";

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

const formatFilterValue = (filter: ModelQueryFilter): string =>
    filter.key === "id" || filter.key === "publisher"
        ? filter.value
        : filter.value.replaceAll("-", " ");

export function ModelFilterMenu({
    category,
    models,
    query,
    onChange,
}: {
    category: string;
    models: ModelPrice[];
    query: string;
    onChange: (query: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const scroll = useRef<HTMLDivElement>(null);
    const play = open ? playFilterOptions(models, category, query) : null;
    const groups = play ? modelFilterOptions(models, query, play.filters) : [];
    function applyShortcut(value: string) {
        onChange(value);
        scroll.current?.scrollTo(0, 0);
    }
    return (
        <Dropdown
            open={open}
            onOpenChange={setOpen}
            align="end"
            className="catalog-filter-menu w-[min(28rem,calc(100vw-1rem))] rounded-card! p-1"
            trigger={() => (
                <Button
                    type="button"
                    size="sm"
                    intent="surface"
                    className="order-last ml-auto shrink-0 gap-1 text-xs"
                >
                    Filters <ChevronIcon expanded={open} className="size-3" />
                </Button>
            )}
        >
            <ScrollArea
                ref={scroll}
                className="max-h-[min(26rem,55dvh,var(--available-height))] overscroll-y-contain"
            >
                {play && (
                    <ModelFilterTabs
                        category={category}
                        filters={play.filters}
                        activeFilter={play.activeFilter}
                        questOnly={play.questOnly}
                        canUseQuest={play.canUseQuest}
                        onFilter={(label) => applyShortcut(play.select(label))}
                        onToggleQuest={() =>
                            applyShortcut(
                                modelQueryAfterToggle(
                                    query,
                                    "access",
                                    "quest-eligible",
                                ),
                            )
                        }
                    />
                )}
                <div className="space-y-3 px-2 py-2">
                    {groups.every(({ options }) => !options.length) && (
                        <p className="text-sm text-theme-text-muted">
                            No filters available for this category.
                        </p>
                    )}
                    {groups.map(({ key, options }) => {
                        if (!options.length) return null;
                        const toggle = (value: string) =>
                            onChange(modelQueryAfterToggle(query, key, value));
                        return (
                            <fieldset
                                key={key}
                                className="flex min-w-0 flex-wrap gap-1"
                            >
                                <legend className="mb-2 text-xs font-semibold text-theme-text-muted">
                                    {MODEL_FILTER_LABELS[key]}
                                </legend>
                                {options.map(({ value, label, active }) => (
                                    <TabButton
                                        key={value}
                                        active={active}
                                        size="sm"
                                        className="max-w-full [overflow-wrap:anywhere] max-sm:px-2 max-sm:text-xs"
                                        onClick={() => toggle(value)}
                                    >
                                        {label}
                                    </TabButton>
                                ))}
                            </fieldset>
                        );
                    })}
                </div>
            </ScrollArea>
        </Dropdown>
    );
}

type ModelFilterTokensProps = {
    tokens: ModelQueryFilterToken[];
    draft?: ModelQueryDraftFilter;
    pendingRemovalIndex?: number;
    onEdit: (token: ModelQueryFilterToken) => void;
    onChange: (token: ModelQueryFilterToken, value: string) => void;
};

export const ModelFilterTokens: FC<ModelFilterTokensProps> = ({
    tokens,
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
                const label = MODEL_FILTER_LABELS[token.filter.key];
                const value = formatFilterValue(token.filter);
                if (
                    token.filter.key === "source" ||
                    token.filter.key === "status"
                ) {
                    return (
                        <Dropdown
                            key={`${token.index}:${token.filter.key}`}
                            className="catalog-filter-menu min-w-32 p-1"
                            trigger={() => (
                                <EditableComboboxToken
                                    label={label}
                                    value={value}
                                    className="catalog-filter-trigger capitalize"
                                    highlighted={
                                        pendingRemovalIndex === token.index
                                    }
                                    aria-label={`Change ${label} filter: ${value}`}
                                />
                            )}
                        >
                            {(close) =>
                                getModelQuerySuggestions(
                                    `${token.filter.key}:`,
                                    [],
                                ).map((option) => {
                                    const nextValue =
                                        getModelQueryDraftSuggestionValue(
                                            option,
                                        ).trim();
                                    return (
                                        <DropdownItem
                                            key={nextValue}
                                            type="button"
                                            aria-pressed={
                                                token.filter.value === nextValue
                                            }
                                            onClick={() => {
                                                onChange(token, nextValue);
                                                close();
                                            }}
                                            className="catalog-filter-option capitalize"
                                        >
                                            {nextValue}
                                            <CheckIcon
                                                aria-hidden="true"
                                                className={`ml-auto h-3.5 w-3.5 shrink-0 ${token.filter.value === nextValue ? "" : "invisible"}`}
                                            />
                                        </DropdownItem>
                                    );
                                })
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
