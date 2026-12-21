import {
    Alert,
    BotIcon,
    Button,
    ChevronIcon,
    ClockIcon,
    EditableCombobox,
    FilterIcon,
    ImageIcon,
    InlineLink,
    Section,
    SparklesIcon,
    SpeakerIcon,
    Switch,
    TokensIcon,
    UsageIcon,
} from "@pollinations/ui";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
    type FC,
    type KeyboardEvent,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { genDocsUrl } from "../../config.ts";
import { CopyDocs } from "../copy-docs.tsx";
import { LoadError, SectionContent } from "../layout/dashboard-loading.tsx";
import { McpServerList } from "./mcp-server-list.tsx";
import {
    type ApiModelInfo,
    fetchModelCatalog,
    getModelPricesFromCatalog,
} from "./model-catalog.ts";
import {
    HIDE_UNAVAILABLE,
    MODEL_FILTER_LABELS,
    ModelFilters,
    ModelFilterTokens,
} from "./model-filter-tokens.tsx";
import { modelHealthStatus } from "./model-info.ts";
import {
    catalogFilterSuggestions,
    clearModelShortcuts,
    commitCatalogScope,
    ensureModelQueryDefaults,
    getExplicitModelQuerySource,
    getModelQueryDraftFilter,
    getModelQueryDraftSuggestionValue,
    getModelQueryFilterTokens,
    getModelQuerySuggestions,
    getModelQueryVisibleSearch,
    MODEL_PAGE_QUERY_FILTER_KEYS,
    type ModelQueryDraftFilter,
    type ModelQueryFilter,
    type ModelQueryFilterKey,
    type ModelQueryFilterToken,
    matchesModelQuery,
    modelFilterOptions,
    modelQueryAfterToggle,
    parseModelQuery,
    removeModelQueryFilterToken,
    replaceModelQueryFilterToken,
    suggestModelSearch,
    updateModelQueryInput,
} from "./model-query.ts";
import type { ModelSearch, ModelSort } from "./model-search.ts";
import { sortModels } from "./model-sort.ts";
import { ModelSortMenu } from "./model-sort-menu.tsx";
import { ModelHealthIcon } from "./model-status-chips.tsx";
import { type SectionType, UnifiedModelTable } from "./model-table.tsx";
import type { ModelPrice } from "./types.ts";
import { useModelStats } from "./use-model-stats.ts";

/** Catalog pages: /models, and /agents showing agents or MCP servers. */
export type CatalogKind = "models" | "agent" | "mcp";

const AGENT_QUERY_FILTER_KEYS = [
    "publisher",
    "id",
    "capability",
    "success",
] as const;
const QUERY_FILTER_KEYS_BY_KIND: Record<
    CatalogKind,
    readonly ModelQueryFilterKey[]
> = {
    models: MODEL_PAGE_QUERY_FILTER_KEYS,
    agent: AGENT_QUERY_FILTER_KEYS,
    mcp: [],
};

const SEARCH_LABELS: Record<SectionType, string> = {
    all: "all",
    image: "image",
    video: "video",
    "3d": "3D",
    audio: "audio",
    realtime: "realtime",
    text: "text",
    decision: "decision",
    embedding: "embedding",
    agent: "agent",
    mcp: "MCP server",
    sandbox: "sandbox template",
};

function categorizeModels(
    models: ModelPrice[],
): Record<SectionType, ModelPrice[]> {
    const categorized: Record<SectionType, ModelPrice[]> = {
        all: [],
        image: [],
        video: [],
        "3d": [],
        audio: [],
        realtime: [],
        text: [],
        decision: [],
        embedding: [],
        agent: [],
        mcp: [],
        sandbox: [],
    };

    for (const model of models) {
        if (model.agent) {
            categorized.agent.push(model);
        } else {
            categorized.all.push(model);
            categorized[model.type].push(model);
        }
    }
    return categorized;
}

const isSourceSuggestion = (option: string): boolean =>
    option
        .slice(option.lastIndexOf(" ") + 1)
        .toLowerCase()
        .startsWith("source:");

export const Models: FC<{ kind?: CatalogKind }> = ({ kind = "models" }) => {
    const navigate = useNavigate();
    const modelSearch: ModelSearch = useSearch({ strict: false });
    const activeTab: SectionType =
        kind === "models" ? (modelSearch.category ?? "all") : kind;
    const activeSort = modelSearch.sort ?? "popular";
    const supportedFilterKeys = QUERY_FILTER_KEYS_BY_KIND[kind];
    const urlSearch = modelSearch.q ?? "";
    const initialSearch =
        kind === "models" ? ensureModelQueryDefaults(urlSearch) : urlSearch;
    const [search, setSearch] = useState(initialSearch);
    const [draftFilter, setDraftFilter] = useState<
        ModelQueryDraftFilter | undefined
    >(() =>
        getModelQueryDraftFilter(initialSearch, false, supportedFilterKeys),
    );
    const [editingFilterToken, setEditingFilterToken] = useState<
        ModelQueryFilterToken | undefined
    >();
    const [pendingRemovalIndex, setPendingRemovalIndex] = useState<
        number | undefined
    >();
    const [searchOpen, setSearchOpen] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const moreRef = useRef<HTMLDivElement>(null);
    const lastPushedSearchRef = useRef(urlSearch);
    const [catalogModels, setCatalogModels] = useState<ApiModelInfo[]>([]);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState<string | null>(null);
    const { stats } = useModelStats();
    const allModels = useMemo(
        () => getModelPricesFromCatalog(catalogModels, stats),
        [catalogModels, stats],
    );
    const agentModels = useMemo(
        () => allModels.filter((model) => model.agent),
        [allModels],
    );
    const allFilterTokens = useMemo(
        () => getModelQueryFilterTokens(search, supportedFilterKeys),
        [search, supportedFilterKeys],
    );
    const filterTokens = useMemo(
        () =>
            allFilterTokens.filter(({ index }) => index !== draftFilter?.index),
        [allFilterTokens, draftFilter],
    );
    const query =
        draftFilter === undefined
            ? search.trim()
            : editingFilterToken
              ? replaceModelQueryFilterToken(
                    search,
                    draftFilter.index,
                    editingFilterToken.token,
                )
              : removeModelQueryFilterToken(search, draftFilter.index);
    const parsedQuery = useMemo(
        () => parseModelQuery(query, supportedFilterKeys),
        [query, supportedFilterKeys],
    );
    const explicitModelSource = getExplicitModelQuerySource(parsedQuery);
    const visibleSearchText = getModelQueryVisibleSearch(
        search,
        filterTokens,
        draftFilter,
    );
    // Keep the space while the user types the next word. The query sent to
    // the router and the filters above still use the trimmed value.
    const visibleSearch =
        visibleSearchText && (search.endsWith(" ") || draftFilter?.value === "")
            ? `${visibleSearchText} `
            : visibleSearchText;
    const renderedDraftFilter = draftFilter;
    // Source and Status can change the scope, so check both against the full category.
    const categoryModels = useMemo(
        () =>
            allModels.filter(
                (model) =>
                    !model.agent &&
                    (activeTab === "all" || model.type === activeTab),
            ),
        [allModels, activeTab],
    );
    const activeTabModels =
        activeTab === "agent" ? agentModels : categoryModels;
    const groups = useMemo(
        () =>
            kind === "models" && expanded
                ? modelFilterOptions(categoryModels, query)
                : [],
        [kind, expanded, categoryModels, query],
    );
    const hasFilterButton = (filter: ModelQueryFilter) => {
        if (kind !== "models" || filter.key === "id" || filter.key === "status")
            return false;
        // Keep a stale publisher from a saved search removable, even when expanded.
        if (expanded && filter.key === "publisher")
            return groups
                .find((group) => group.key === "publisher")
                ?.options.some((option) => option.value === filter.value);
        return true;
    };
    const renderedFilterTokens = filterTokens.filter(
        ({ filter }) =>
            filter.key !== "source" &&
            !(
                filter.key === "status" &&
                (filter.value === "all" ||
                    (kind === "models" && filter.value === "hide-down"))
            ) &&
            !(expanded && hasFilterButton(filter)),
    );
    const filteredModels = useMemo(
        () =>
            query
                ? activeTabModels.filter((model) =>
                      matchesModelQuery(model, parsedQuery),
                  )
                : activeTabModels,
        [activeTabModels, parsedQuery, query],
    );
    const searchOptions = useMemo(() => {
        if (kind === "models" && !draftFilter && !visibleSearch.trim())
            return [];
        let options =
            kind === "models" && draftFilter
                ? catalogFilterSuggestions(
                      categoryModels,
                      removeModelQueryFilterToken(search, draftFilter.index),
                      draftFilter,
                  )
                : getModelQuerySuggestions(
                      draftFilter
                          ? `${draftFilter.key}:${draftFilter.value}`
                          : visibleSearch,
                      activeTabModels,
                      supportedFilterKeys,
                  );
        if (explicitModelSource && draftFilter?.key !== "source") {
            options = options.filter((option) => !isSourceSuggestion(option));
        }
        return draftFilter
            ? options.map((option) =>
                  getModelQueryDraftSuggestionValue(
                      option,
                      visibleSearch,
                      draftFilter.value,
                  ),
              )
            : options;
    }, [
        activeTabModels,
        categoryModels,
        search,
        draftFilter,
        explicitModelSource,
        kind,
        supportedFilterKeys,
        visibleSearch,
    ]);
    const draftFilterKey = draftFilter?.key;

    useEffect(() => {
        if (draftFilterKey) setSearchOpen(true);
    }, [draftFilterKey]);

    useEffect(() => {
        if (!draftFilterKey && searchOptions.length === 0) {
            setSearchOpen(false);
        }
    }, [draftFilterKey, searchOptions.length]);

    const loadModelCatalog = useCallback(
        () =>
            fetchModelCatalog()
                .then((models) => {
                    setCatalogModels(models);
                    setCatalogError(null);
                })
                .catch((error) => {
                    console.error("Model catalog fetch failed:", error);
                    setCatalogModels([]);
                    setCatalogError("Could not load models.");
                })
                .finally(() => setCatalogLoading(false)),
        [],
    );

    useEffect(() => {
        void loadModelCatalog();
    }, [loadModelCatalog]);

    const sectionModels = useMemo(
        () => categorizeModels(sortModels(filteredModels, activeSort)),
        [activeSort, filteredModels],
    );
    const hideUnavailable = parsedQuery.filters.some(
        (filter) => filter.key === "status" && filter.value === "hide-down",
    );
    const resultCount = filteredModels.length;
    const showCount = kind === "models" && !catalogLoading && !catalogError;
    const noMatches = Boolean(query) && resultCount === 0;
    const suggestion = useMemo(
        () =>
            kind === "models" && noMatches && !draftFilter
                ? suggestModelSearch(allModels, query, activeTab)
                : undefined,
        [kind, noMatches, draftFilter, allModels, query, activeTab],
    );
    const searchLabel = SEARCH_LABELS[activeTab];
    const searchTarget =
        activeTab === "mcp"
            ? "MCP servers"
            : activeTab === "agent"
              ? "agents"
              : activeTab === "all"
                ? explicitModelSource
                    ? `${explicitModelSource} models`
                    : "models"
                : [explicitModelSource, searchLabel, "models"]
                      .filter(Boolean)
                      .join(" ");

    const pushSearch = useCallback(
        (nextSearch: string) => {
            const normalizedSearch = nextSearch.trim();
            if (normalizedSearch === lastPushedSearchRef.current) return;

            lastPushedSearchRef.current = normalizedSearch;
            void navigate({
                to: ".",
                search: (previous) => ({
                    ...previous,
                    q: normalizedSearch || undefined,
                }),
                replace: true,
            });
        },
        [navigate],
    );

    const commitSearch = (value: string) =>
        kind === "models" ? commitCatalogScope(value) : value;

    const setVisibleSearch = (nextSearch: string) => {
        setPendingRemovalIndex(undefined);
        const nextQuery = updateModelQueryInput(
            filterTokens,
            draftFilter,
            nextSearch,
        );

        const nextDraftFilter = nextSearch.endsWith(" ")
            ? undefined
            : getModelQueryDraftFilter(nextQuery, true, supportedFilterKeys);
        setDraftFilter(nextDraftFilter);
        if (!nextDraftFilter) setEditingFilterToken(undefined);
        setSearch(nextDraftFilter ? nextQuery : commitSearch(nextQuery));
    };

    const applyFilters = (next: string) => {
        setPendingRemovalIndex(undefined);
        setSearchOpen(false);
        setDraftFilter(undefined);
        setEditingFilterToken(undefined);
        setSearch(next);
    };

    const removeFilter = ({ index, filter }: ModelQueryFilterToken) => {
        const next = removeModelQueryFilterToken(query, index);
        applyFilters(
            filter.key === "status" ? ensureModelQueryDefaults(next) : next,
        );
    };

    const editFilter = (filterToken: ModelQueryFilterToken) => {
        setPendingRemovalIndex(undefined);
        const { filter } = filterToken;
        if (hasFilterButton(filter)) {
            setSearchOpen(false);
            setExpanded(true);
            requestAnimationFrame(() => {
                const value = CSS.escape(filter.value.replaceAll("_", "-"));
                moreRef.current
                    ?.querySelector<HTMLButtonElement>(
                        `[data-filter="${filter.key}"] [data-value="${value}"]`,
                    )
                    ?.focus();
            });
            return;
        }
        setEditingFilterToken(filterToken);
        const tokens = search.split(/\s+/).filter(Boolean);
        tokens[filterToken.index] = `${filterToken.filter.key}:`;
        setSearch(tokens.join(" "));
        setDraftFilter({
            index: filterToken.index,
            key: filterToken.filter.key,
            value: "",
        });
        setSearchOpen(true);
    };

    const getCancelledDraftSearch = () => {
        if (!draftFilter) return search.trim();
        return editingFilterToken
            ? replaceModelQueryFilterToken(
                  search,
                  draftFilter.index,
                  editingFilterToken.token,
              )
            : removeModelQueryFilterToken(search, draftFilter.index);
    };

    const removeDraftFilter = () => {
        if (!draftFilter) return;
        setPendingRemovalIndex(undefined);
        setSearchOpen(false);
        setSearch(getCancelledDraftSearch());
        setDraftFilter(undefined);
        setEditingFilterToken(undefined);
    };

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== "Backspace") {
            setPendingRemovalIndex(undefined);
            return;
        }
        if (
            draftFilter?.value === "" &&
            event.currentTarget.selectionStart === visibleSearch.length
        ) {
            event.preventDefault();
            removeDraftFilter();
            return;
        }
        if (visibleSearch !== "") {
            setPendingRemovalIndex(undefined);
            return;
        }

        const lastFilter = renderedFilterTokens.at(-1);
        if (!draftFilter && !lastFilter) return;

        event.preventDefault();
        if (draftFilter) {
            removeDraftFilter();
        } else if (lastFilter) {
            // Auto-repeat is the tail of a held key that just cleared the
            // text. It must not arm removal, or clearing a search would
            // select the last filter.
            if (event.repeat) return;
            setSearchOpen(false);
            if (pendingRemovalIndex !== lastFilter.index)
                setPendingRemovalIndex(lastFilter.index);
            else removeFilter(lastFilter);
        }
    };

    useEffect(() => {
        if (urlSearch === lastPushedSearchRef.current) return;

        lastPushedSearchRef.current = urlSearch;
        setPendingRemovalIndex(undefined);
        setEditingFilterToken(undefined);
        const nextSearch =
            kind === "models" ? ensureModelQueryDefaults(urlSearch) : urlSearch;
        setDraftFilter(
            getModelQueryDraftFilter(nextSearch, false, supportedFilterKeys),
        );
        setSearch(nextSearch);
    }, [kind, supportedFilterKeys, urlSearch]);

    useEffect(() => {
        if (query === lastPushedSearchRef.current) return;

        const timeout = window.setTimeout(() => {
            pushSearch(query);
        }, 200);

        return () => window.clearTimeout(timeout);
    }, [pushSearch, query]);

    const setActiveTab = (category: SectionType, q?: string) => {
        const next =
            q ?? (category === activeTab ? query : clearModelShortcuts(query));
        applyFilters(next);
        lastPushedSearchRef.current = next;
        void navigate({
            to: ".",
            search: (previous) => ({
                ...previous,
                q: next || undefined,
                category: category === "all" ? undefined : category,
            }),
        });
    };

    const setActiveSort = (sort: ModelSort) => {
        void navigate({
            to: ".",
            search: (previous) => ({
                ...previous,
                sort: sort === "popular" ? undefined : sort,
            }),
        });
    };

    const searchField = (
        <EditableCombobox
            search
            value={visibleSearch}
            options={searchOptions}
            onChange={setVisibleSearch}
            open={searchOpen}
            onOpenChange={setSearchOpen}
            onClick={() => setPendingRemovalIndex(undefined)}
            onKeyDown={handleSearchKeyDown}
            onBlur={() => {
                const normalizedSearch =
                    draftFilter && !draftFilter.value
                        ? getCancelledDraftSearch()
                        : commitSearch(search.trim());
                setDraftFilter(undefined);
                setEditingFilterToken(undefined);
                setSearch(normalizedSearch);
                pushSearch(normalizedSearch);
            }}
            placeholder={
                renderedDraftFilter
                    ? `${MODEL_FILTER_LABELS[renderedDraftFilter.key]} value…`
                    : kind === "models"
                      ? "Search…"
                      : `Search ${searchTarget}…`
            }
            aria-label={`Search ${searchTarget}`}
            autoComplete="off"
            contentClassName="catalog-search-panel"
            startContent={
                <ModelFilterTokens
                    tokens={renderedFilterTokens}
                    draft={renderedDraftFilter}
                    pendingRemovalIndex={pendingRemovalIndex}
                    onEdit={editFilter}
                    onRemove={kind === "models" ? removeFilter : undefined}
                />
            }
        />
    );
    const availabilitySwitch = kind === "models" && (
        <div className="mr-auto flex items-center gap-1.5 text-xs font-semibold text-theme-text-muted">
            {HIDE_UNAVAILABLE}
            <Switch
                size="sm"
                checked={hideUnavailable}
                ariaLabel={HIDE_UNAVAILABLE}
                disabled={
                    !hideUnavailable &&
                    !filteredModels.some(
                        (model) => modelHealthStatus(model.health) !== "down",
                    )
                }
                onChange={() =>
                    applyFilters(
                        modelQueryAfterToggle(query, "status", "hide-down"),
                    )
                }
            />
        </div>
    );
    const sortMenu = (
        <ModelSortMenu
            size={kind === "models" ? "sm" : "md"}
            value={activeSort}
            onChange={setActiveSort}
        />
    );
    return (
        <Section
            title={
                kind === "models"
                    ? "Models"
                    : kind === "agent"
                      ? "Agents"
                      : "MCP"
            }
            actionClassName="ml-auto"
            action={
                <div className="flex items-center gap-4">
                    <CopyDocs section={kind === "mcp" ? "mcp" : "api"} />
                    {kind === "models" && (
                        <InlineLink
                            href="https://model-monitor.pollinations.ai"
                            size="sm"
                            className="inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                            <ModelHealthIcon />
                            Model health
                        </InlineLink>
                    )}
                </div>
            }
        >
            {kind === "models" ? (
                <div className="flex min-w-0 flex-col gap-3">
                    {searchField}
                    <ModelFilters
                        groups={groups}
                        categoryModels={categoryModels}
                        models={allModels}
                        category={activeTab}
                        onCategory={setActiveTab}
                        query={query}
                        onChange={applyFilters}
                        expanded={expanded}
                        moreRef={moreRef}
                    />
                    <div className="@container flex flex-wrap items-center gap-2 [overflow-anchor:none]">
                        <Button
                            type="button"
                            size="sm"
                            intent="neutral"
                            aria-expanded={expanded}
                            onClick={(event) => {
                                setPendingRemovalIndex(undefined);
                                setExpanded(!expanded);
                                if (!expanded && event.detail === 0)
                                    requestAnimationFrame(() =>
                                        moreRef.current
                                            ?.querySelector<HTMLButtonElement>(
                                                "button:enabled",
                                            )
                                            ?.focus(),
                                    );
                            }}
                            className="gap-1.5 text-xs!"
                        >
                            <FilterIcon className="size-4" />
                            Filters
                            <ChevronIcon
                                expanded={expanded}
                                className="size-3"
                            />
                        </Button>
                        <div className="ml-auto flex items-center gap-1.5 @max-[26rem]:w-full @min-[21rem]:gap-4">
                            {availabilitySwitch}
                            {showCount && (
                                <span
                                    aria-live="polite"
                                    aria-atomic="true"
                                    className="whitespace-nowrap text-xs tabular-nums text-theme-text-muted"
                                >
                                    {resultCount}{" "}
                                    {resultCount === 1 ? "model" : "models"}
                                </span>
                            )}
                            {sortMenu}
                        </div>
                    </div>
                </div>
            ) : (
                <div className="flex w-full items-start gap-2">
                    <div className="min-w-0 flex-1">{searchField}</div>
                    {activeTab !== "mcp" && <div>{sortMenu}</div>}
                </div>
            )}
            {(kind === "agent" ||
                (kind === "models" && explicitModelSource !== "official")) && (
                <Alert
                    intent="advisory"
                    title="Community privacy"
                    className="polli:bg-transparent"
                >
                    Independent providers and configured fallbacks process
                    requests under their own policies.{" "}
                    <strong className="font-semibold text-theme-text-strong">
                        Avoid sensitive data.
                    </strong>{" "}
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        <InlineLink href={genDocsUrl("/tag/safety")}>
                            Privacy filter
                        </InlineLink>
                        <span aria-hidden="true">·</span>
                        <InlineLink href="https://pollinations.ai/privacy">
                            Privacy Policy
                        </InlineLink>
                    </span>
                </Alert>
            )}
            {activeTab === "mcp" ? (
                <McpServerList query={query} models={catalogModels} />
            ) : (
                <SectionContent loading={catalogLoading}>
                    {catalogError ? (
                        <LoadError
                            paths={["/models"]}
                            onRetry={loadModelCatalog}
                        >
                            {catalogError}
                        </LoadError>
                    ) : noMatches ? (
                        <p className="py-8 text-center text-sm text-theme-text-muted">
                            No {searchTarget.toLowerCase()} match{" "}
                            {visibleSearch.trim()
                                ? `“${visibleSearch.trim()}”`
                                : "the selected filters"}
                            .
                            {suggestion && (
                                <span className="mt-3 block">
                                    <Button
                                        intent="neutral"
                                        onClick={() =>
                                            setActiveTab(
                                                suggestion.category,
                                                suggestion.q,
                                            )
                                        }
                                    >
                                        {[
                                            "Show",
                                            suggestion.count,
                                            suggestion.source,
                                            suggestion.count === 1
                                                ? "model"
                                                : "models",
                                            suggestion.category === "all" &&
                                                activeTab !== "all" &&
                                                "in all categories",
                                        ]
                                            .filter(Boolean)
                                            .join(" ")}
                                    </Button>
                                </span>
                            )}
                        </p>
                    ) : (
                        <div className="overflow-x-auto md:overflow-visible [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
                            <UnifiedModelTable
                                listKey={`${explicitModelSource ?? "all-sources"}:${activeTab}:${query}:${activeSort}`}
                                allModels={sectionModels.all}
                                imageModels={sectionModels.image}
                                videoModels={sectionModels.video}
                                model3dModels={sectionModels["3d"]}
                                audioModels={sectionModels.audio}
                                realtimeModels={sectionModels.realtime}
                                textModels={sectionModels.text}
                                decisionModels={sectionModels.decision}
                                embeddingModels={sectionModels.embedding}
                                agentModels={sectionModels.agent}
                                activeTab={activeTab}
                            />
                        </div>
                    )}
                </SectionContent>
            )}
            {activeTab !== "mcp" && (
                <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
                    {activeTab === "agent" && (
                        <p className="flex items-start gap-1.5">
                            <BotIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                <strong>agent pricing:</strong> listed rates are
                                for the agent&apos;s base model running its
                                saved instructions.
                            </span>
                        </p>
                    )}
                    <p className="flex items-start gap-1.5">
                        <SparklesIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/gen:</strong> flat rate per image or audio
                            generation.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <TokensIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/K · /M:</strong> rates per thousand or
                            million tokens.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <ClockIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/sec · /hr:</strong> per second of video or
                            audio; sub-cent audio rates use per hour.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <ImageIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/MP · /image:</strong> per megapixel, or per
                            reference image.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <SpeakerIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/K chars · /K bytes:</strong> speech priced
                            per thousand characters or UTF-8 bytes of input
                            text.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <UsageIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>requests /$1:</strong> estimated from the
                            median observed cost over the last 7 days.
                        </span>
                    </p>
                </div>
            )}
        </Section>
    );
};
