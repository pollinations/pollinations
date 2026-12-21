import {
    Alert,
    BotIcon,
    Button,
    ClockIcon,
    FileIcon,
    FilterBar,
    FilterMenu,
    ImageIcon,
    InlineLink,
    NoMatches,
    SearchInput,
    Section,
    ShieldCheckIcon,
    SparklesIcon,
    TabButton,
    TokensIcon,
    UsageIcon,
} from "@pollinations/ui";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
    type FC,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { genDocsUrl } from "../../config.ts";
import { CopyDocs } from "../copy-docs.tsx";
import { CardLoading, LoadError } from "../layout/dashboard-loading.tsx";
import { McpServerList } from "./mcp-server-list.tsx";
import {
    type ApiModelInfo,
    fetchModelCatalog,
    getModelPricesFromCatalog,
} from "./model-catalog.ts";
import {
    CATALOG_FILTER_KEYS,
    type CatalogFilterKey,
    catalogFilterOptions,
    getExplicitModelQuerySource,
    joinCatalogQuery,
    MODEL_PAGE_QUERY_FILTER_KEYS,
    type ModelQueryFilterKey,
    matchesModelQuery,
    parseModelQuery,
    setCatalogFilter,
    splitCatalogQuery,
    suggestModelSearch,
} from "./model-query.ts";
import type { ModelSearch, ModelSort } from "./model-search.ts";
import { sortModels } from "./model-sort.ts";
import { ModelSortMenu } from "./model-sort-menu.tsx";
import { ModelHealthIcon } from "./model-status-chips.tsx";
import {
    type SectionType,
    sectionLabels,
    UnifiedModelTable,
} from "./model-table.tsx";
import { SafetyCheckList } from "./safety-check-list.tsx";
import type { ModelPrice } from "./types.ts";
import { useModelStats } from "./use-model-stats.ts";

const MODEL_SECTION_ORDER: SectionType[] = [
    "all",
    "text",
    "decision",
    "image",
    "video",
    "3d",
    "audio",
    "realtime",
    "embedding",
    "safety",
];

/** Catalog pages: /models, and /agents showing agents or MCP servers. */
export type CatalogKind = "models" | "agent" | "mcp";

const QUERY_FILTER_KEYS_BY_KIND: Record<
    CatalogKind,
    readonly ModelQueryFilterKey[]
> = {
    models: MODEL_PAGE_QUERY_FILTER_KEYS,
    agent: ["publisher", "id", "capability", "success"],
    mcp: [],
};

const FILTER_LABELS: Record<CatalogFilterKey, string> = {
    source: "Source",
    status: "Status",
    access: "Balance",
    publisher: "Publisher",
    capability: "Features",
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
    safety: "safety check",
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
        safety: [],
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

export const Models: FC<{ kind?: CatalogKind }> = ({ kind = "models" }) => {
    const navigate = useNavigate();
    const modelSearch: ModelSearch = useSearch({ strict: false });
    const activeTab: SectionType =
        kind === "models" ? (modelSearch.category ?? "all") : kind;
    const activeSort = modelSearch.sort ?? "popular";
    const supportedFilterKeys = QUERY_FILTER_KEYS_BY_KIND[kind];
    const filterKeys = useMemo(
        () =>
            CATALOG_FILTER_KEYS.filter((key) =>
                supportedFilterKeys.includes(key),
            ),
        [supportedFilterKeys],
    );
    const urlSearch = modelSearch.q ?? "";
    const [search, setSearch] = useState(() =>
        splitCatalogQuery(urlSearch, filterKeys),
    );
    const lastPushedSearchRef = useRef(urlSearch);
    const [catalogModels, setCatalogModels] = useState<ApiModelInfo[]>([]);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState<string | null>(null);
    const { stats, loading: statsLoading } = useModelStats();
    const allModels = useMemo(
        () => getModelPricesFromCatalog(catalogModels, stats),
        [catalogModels, stats],
    );
    // A filter typed as text applies right away and moves to its menu on blur.
    const applied = useMemo(
        () => splitCatalogQuery(joinCatalogQuery(search), filterKeys),
        [search, filterKeys],
    );
    const query = joinCatalogQuery(applied);
    const parsedQuery = useMemo(
        () => parseModelQuery(query, supportedFilterKeys),
        [query, supportedFilterKeys],
    );
    const explicitModelSource = getExplicitModelQuerySource(parsedQuery);
    const sections = useMemo(() => categorizeModels(allModels), [allModels]);
    const activeTabModels = sections[activeTab];
    const matchingSections = useMemo(
        () =>
            categorizeModels(
                allModels.filter((model) =>
                    matchesModelQuery(model, parsedQuery),
                ),
            ),
        [allModels, parsedQuery],
    );

    // Leave out a menu only when this category never uses it, so the row
    // stays put while other filters narrow the list.
    const filterMenus = useMemo(
        () =>
            filterKeys
                .filter(
                    (key) =>
                        activeTabModels.length === 0 ||
                        parsedQuery.filters.some(
                            (filter) => filter.key === key,
                        ) ||
                        catalogFilterOptions(key, activeTabModels, {
                            terms: [],
                            filters: [],
                        }).length > 0,
                )
                .map((key) => ({
                    key,
                    options: catalogFilterOptions(
                        key,
                        activeTabModels,
                        parsedQuery,
                    ),
                })),
        [filterKeys, activeTabModels, parsedQuery],
    );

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
        () => ({
            ...matchingSections,
            [activeTab]: sortModels(matchingSections[activeTab], activeSort),
        }),
        [activeSort, activeTab, matchingSections],
    );
    const noMatches = Boolean(query) && sectionModels[activeTab].length === 0;
    const suggestion = useMemo(
        () =>
            kind === "models" && noMatches
                ? suggestModelSearch(allModels, query, activeTab)
                : undefined,
        [kind, noMatches, allModels, query, activeTab],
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

    const setText = (text: string) => setSearch({ ...search, text });
    // Source picks the catalog, so clearing keeps it.
    const withoutFilters = applied.filters.filter(
        ({ key }) => key === "source",
    );
    const hasFilters = withoutFilters.length < applied.filters.length;

    useEffect(() => {
        if (urlSearch === lastPushedSearchRef.current) return;

        lastPushedSearchRef.current = urlSearch;
        setSearch(splitCatalogQuery(urlSearch, filterKeys));
    }, [filterKeys, urlSearch]);

    useEffect(() => {
        if (query === lastPushedSearchRef.current) return;

        const timeout = window.setTimeout(() => {
            pushSearch(query);
        }, 200);

        return () => window.clearTimeout(timeout);
    }, [pushSearch, query]);

    const setActiveTab = (category: SectionType, q?: string) => {
        void navigate({
            to: ".",
            search: (previous) => ({
                ...previous,
                q: q ?? previous.q,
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
            <div className="flex flex-col items-start gap-3">
                {kind === "models" && (
                    <div className="flex w-full flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-1.5">
                            {MODEL_SECTION_ORDER.map((section) => (
                                <TabButton
                                    key={section}
                                    active={activeTab === section}
                                    disabled={
                                        section !== "all" &&
                                        section !== "safety" &&
                                        section !== activeTab &&
                                        !matchingSections[section].length
                                    }
                                    onClick={() => setActiveTab(section)}
                                    ariaLabel={sectionLabels[section]}
                                >
                                    {sectionLabels[section]}
                                </TabButton>
                            ))}
                        </div>
                    </div>
                )}
                {activeTab !== "safety" && (
                    <FilterBar
                        search={
                            <SearchInput
                                label={`Search ${searchTarget}`}
                                placeholder={
                                    kind === "models"
                                        ? "Search models…"
                                        : undefined
                                }
                                value={search.text}
                                onChange={setText}
                                onBlur={() => setSearch(applied)}
                            />
                        }
                        sort={
                            activeTab !== "mcp" && (
                                <ModelSortMenu
                                    value={activeSort}
                                    onChange={setActiveSort}
                                />
                            )
                        }
                        onClearFilters={
                            hasFilters
                                ? () =>
                                      setSearch({
                                          ...applied,
                                          filters: withoutFilters,
                                      })
                                : undefined
                        }
                    >
                        {filterMenus.length > 0 &&
                            filterMenus.map(({ key, options }) => (
                                <FilterMenu
                                    key={key}
                                    label={FILTER_LABELS[key]}
                                    options={options}
                                    value={applied.filters
                                        .filter((filter) => filter.key === key)
                                        .map(({ value }) => value)}
                                    required={key === "source"}
                                    multiple={key === "capability"}
                                    onChange={(values) =>
                                        setSearch(
                                            setCatalogFilter(
                                                applied,
                                                key,
                                                values,
                                            ),
                                        )
                                    }
                                />
                            ))}
                    </FilterBar>
                )}
            </div>
            {(kind === "agent" ||
                (kind === "models" &&
                    activeTab !== "safety" &&
                    explicitModelSource !== "official")) && (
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
                <McpServerList
                    query={query}
                    onClear={() => setText("")}
                    models={catalogModels}
                />
            ) : activeTab === "safety" ? (
                <SafetyCheckList />
            ) : // Usage stats set the default order and the estimates: without
            // them the list would show, then reshuffle. An error needs neither.
            catalogLoading || (statsLoading && !catalogError) ? (
                <CardLoading className="h-40" count={5} />
            ) : catalogError ? (
                <LoadError paths={["/models"]} onRetry={loadModelCatalog}>
                    {catalogError}
                </LoadError>
            ) : noMatches ? (
                <NoMatches
                    things={searchTarget.toLowerCase()}
                    query={applied.text}
                    clearLabel={
                        hasFilters
                            ? applied.text
                                ? "Clear search and filters"
                                : "Clear filters"
                            : undefined
                    }
                    onClear={
                        hasFilters || applied.text
                            ? () =>
                                  setSearch({
                                      filters: withoutFilters,
                                      text: "",
                                  })
                            : undefined
                    }
                >
                    {suggestion && (
                        <Button
                            intent="neutral"
                            onClick={() =>
                                setActiveTab(suggestion.category, suggestion.q)
                            }
                        >
                            {[
                                "Show",
                                suggestion.count,
                                suggestion.source,
                                suggestion.count === 1 ? "model" : "models",
                                suggestion.category === "all" &&
                                    activeTab !== "all" &&
                                    "in all categories",
                            ]
                                .filter(Boolean)
                                .join(" ")}
                        </Button>
                    )}
                </NoMatches>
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
            {activeTab !== "mcp" && activeTab !== "safety" && (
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
                        <FileIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>/K chars · /K bytes</strong> means per 1,000
                            characters or 1,000 UTF-8 bytes of input text.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <ShieldCheckIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>Safety</strong> is the fee for the prompt
                            checks a publisher requires; the chip counts them.{" "}
                            <Link
                                to="/models"
                                search={{ category: "safety" }}
                                className="underline underline-offset-2"
                            >
                                Check prices
                            </Link>{" "}
                            · generation requests can add one with{" "}
                            <code>safe</code>, except embeddings, transcription,
                            realtime and decisions.
                        </span>
                    </p>
                    <p className="flex items-start gap-1.5">
                        <UsageIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            <strong>Requests /$1</strong> estimates how many
                            typical requests $1 buys, including safety checks.
                            It uses the median price of successful paid requests
                            over the last 7 days. A dash means there isn’t
                            enough pricing data yet.
                        </span>
                    </p>
                </div>
            )}
        </Section>
    );
};
