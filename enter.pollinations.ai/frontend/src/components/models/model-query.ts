import { matchesSearch } from "@pollinations/ui";
import { parseCommunityModelId } from "@shared/community-endpoints.ts";
import type { ModelHealth } from "@shared/registry/model-info.ts";
import { isModerationModel } from "./model-catalog.ts";
import { getModelCapabilities, getModelDisplayName } from "./model-info.ts";
import type { ModelCategory } from "./model-search.ts";
import type { ModelPrice } from "./types.ts";

export type ModelAccess = "paid" | "quest" | "free";
export type ModelSource = "official" | "community";
/** What a card shows: "unknown" means nothing was measured at all. */
export type HealthState = ModelHealth["status"] | "low-sample";
export type ModelStatus = "all" | "reliable" | HealthState;

export type ModelQueryFilter =
    | { key: "access"; value: ModelAccess }
    | { key: "source"; value: ModelSource }
    | { key: "status"; value: ModelStatus }
    | { key: "success"; value: string }
    | {
          key: "publisher" | "id" | "type" | "capability";
          value: string;
      };
export type ModelQueryFilterKey = ModelQueryFilter["key"];
export type ParsedModelQuery = {
    terms: string[];
    filters: ModelQueryFilter[];
};

export type ModelQueryFilterToken = {
    filter: ModelQueryFilter;
    index: number;
    token: string;
};

export type ModelQueryDraftFilter = {
    index: number;
    key: ModelQueryFilter["key"];
    value: string;
};

const ACCESS_VALUES: readonly ModelAccess[] = ["paid", "quest", "free"];
const SOURCE_VALUES: readonly ModelSource[] = ["official", "community"];
const STATUS_VALUES: readonly ModelStatus[] = [
    "all",
    "healthy",
    "degraded",
    "down",
    "low-sample",
    "unknown",
];
export const MODEL_SCOPE_VALUES = {
    source: SOURCE_VALUES,
    status: STATUS_VALUES,
};
export const NO_DATA_LABEL = "No data";
export const MODEL_QUERY_FILTER_KEYS = [
    "access",
    "source",
    "status",
    "success",
    "publisher",
    "id",
    "type",
    "capability",
] as const;

/**
 * The model catalog already has category tabs, so its search box does not
 * offer a second `type:` selector that could contradict the selected tab.
 */
export const MODEL_PAGE_QUERY_FILTER_KEYS = [
    "access",
    "source",
    "status",
    "publisher",
    "id",
    "capability",
] as const satisfies readonly ModelQueryFilterKey[];

const isModelAccess = (value: string): value is ModelAccess =>
    ACCESS_VALUES.includes(value as ModelAccess);

const isModelSource = (value: string): value is ModelSource =>
    SOURCE_VALUES.includes(value as ModelSource);

function parseModelQueryFilter(
    token: string,
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
): ModelQueryFilter | undefined {
    const separator = token.indexOf(":");
    if (separator <= 0 || separator === token.length - 1) return undefined;

    const key = token.slice(0, separator).toLowerCase();
    const value = token.slice(separator + 1).toLowerCase();
    if (!supportedKeys.includes(key as ModelQueryFilterKey)) return undefined;

    switch (key) {
        case "access":
            return isModelAccess(value) ? { key, value } : undefined;
        case "source":
            return isModelSource(value) ? { key, value } : undefined;
        case "status":
            return value === "reliable" ||
                STATUS_VALUES.includes(value as ModelStatus)
                ? { key, value: value as ModelStatus }
                : undefined;
        case "success": {
            const minimum = Number(value);
            return Number.isFinite(minimum) && minimum >= 0 && minimum <= 100
                ? { key, value: String(minimum) }
                : undefined;
        }
        case "publisher":
        case "id":
        case "type":
        case "capability":
            return { key, value };
        default:
            return undefined;
    }
}

/**
 * Split a query into free-text terms and supported `key:value` filters.
 * Unsupported or incomplete filters remain text so existing searches keep
 * their literal meaning. Quoting and other full query-language features are
 * intentionally out of scope.
 */
export function parseModelQuery(
    query: string,
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
): ParsedModelQuery {
    const terms: string[] = [];
    const filters: ModelQueryFilter[] = [];

    for (const token of query.split(/\s+/)) {
        if (!token) continue;

        const filter = parseModelQueryFilter(token, supportedKeys);
        if (filter) {
            filters.push(filter);
        } else {
            terms.push(token.toLowerCase());
        }
    }

    return { terms, filters };
}

export function getExplicitModelQuerySource(
    query: ParsedModelQuery,
): ModelSource | undefined {
    return query.filters.find((filter) => filter.key === "source")?.value;
}

/** Filters a catalog page offers as menus. Others, such as `id:`, stay in the search text. */
export const CATALOG_FILTER_KEYS = [
    "source",
    "status",
    "access",
    "publisher",
    "capability",
] as const satisfies readonly ModelQueryFilterKey[];
export type CatalogFilterKey = (typeof CATALOG_FILTER_KEYS)[number];

export type CatalogQuery = {
    filters: { key: CatalogFilterKey; value: string }[];
    text: string;
};

/**
 * Sort a `q` link into menu filters and search text. Only features combine;
 * for the rest the last value wins, so a typed filter replaces the menu's.
 */
export function splitCatalogQuery(
    query: string,
    keys: readonly CatalogFilterKey[],
): CatalogQuery {
    const words: string[] = [];
    let filters: CatalogQuery["filters"] = keys.includes("source")
        ? [{ key: "source", value: "official" }]
        : [];
    for (const word of query.split(/\s+/).filter(Boolean)) {
        const filter = parseModelQueryFilter(word, keys);
        if (!filter) {
            words.push(word);
            continue;
        }
        const key = filter.key as CatalogFilterKey;
        const value =
            key === "capability"
                ? filter.value.replaceAll("_", "-")
                : filter.value;
        const others = filters.filter((item) =>
            key === "capability"
                ? item.key !== key || item.value !== value
                : item.key !== key,
        );
        filters =
            value === "all" && key === "status"
                ? others
                : [...others, { key, value }];
    }
    return { filters, text: words.join(" ") };
}

export function joinCatalogQuery({ filters, text }: CatalogQuery): string {
    return [...filters.map(({ key, value }) => `${key}:${value}`), text.trim()]
        .filter(Boolean)
        .join(" ");
}

const sourceOf = ({ filters }: CatalogQuery) =>
    filters.find(({ key }) => key === "source")?.value;

/** Publishers belong to one source, so a new source drops the publisher. */
function dropStalePublisher(previous: CatalogQuery, next: CatalogQuery) {
    return sourceOf(previous) === sourceOf(next)
        ? next
        : {
              ...next,
              filters: next.filters.filter(({ key }) => key !== "publisher"),
          };
}

export function setCatalogFilter(
    query: CatalogQuery,
    key: CatalogFilterKey,
    values: string[],
): CatalogQuery {
    return dropStalePublisher(query, {
        filters: [
            ...query.filters.filter((item) => item.key !== key),
            ...values.map((value) => ({ key, value })),
        ],
        text: query.text,
    });
}

/** Turn filters typed in the search box into menu filters. */
export function applyTypedFilters(
    query: CatalogQuery,
    keys: readonly CatalogFilterKey[],
): CatalogQuery {
    const next = splitCatalogQuery(joinCatalogQuery(query), keys);
    // A publisher typed along with the source belongs to it.
    const typed = splitCatalogQuery(query.text, keys);
    return typed.filters.some(({ key }) => key === "publisher")
        ? next
        : dropStalePublisher(query, next);
}

export function getModelQueryFilterTokens(
    query: string,
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
): ModelQueryFilterToken[] {
    return query
        .split(/\s+/)
        .filter(Boolean)
        .flatMap((token, index) => {
            const filter = parseModelQueryFilter(token, supportedKeys);
            return filter ? [{ filter, index, token }] : [];
        });
}

export function getModelQueryDraftFilter(
    query: string,
    includeCompleted = false,
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
): ModelQueryDraftFilter | undefined {
    const tokens = query.split(/\s+/).filter(Boolean);
    const index = tokens.length - 1;
    const token = tokens[index];
    if (!token) return undefined;

    const separator = token.indexOf(":");
    if (separator <= 0) return undefined;

    const key = token.slice(0, separator).toLowerCase();
    if (!supportedKeys.includes(key as ModelQueryFilterKey)) return undefined;
    if (!includeCompleted && parseModelQueryFilter(token, supportedKeys))
        return undefined;

    return {
        index,
        key: key as ModelQueryFilter["key"],
        value: token.slice(separator + 1),
    };
}

export function removeModelQueryFilterToken(
    query: string,
    index: number,
): string {
    return replaceModelQueryFilterToken(query, index, "");
}

export function replaceModelQueryFilterToken(
    query: string,
    index: number,
    replacement: string,
): string {
    return query
        .split(/\s+/)
        .filter(Boolean)
        .map((token, tokenIndex) =>
            tokenIndex === index ? replacement : token,
        )
        .filter(Boolean)
        .join(" ");
}

export function getModelQueryVisibleSearch(
    query: string,
    filters: ModelQueryFilterToken[],
    draftFilter?: ModelQueryDraftFilter,
): string {
    const filterIndexes = new Set(filters.map(({ index }) => index));
    return query
        .split(/\s+/)
        .filter(Boolean)
        .map((token, index) =>
            index === draftFilter?.index ? draftFilter.value : token,
        )
        .filter((_token, index) => !filterIndexes.has(index))
        .filter(Boolean)
        .join(" ");
}

/** The search text after picking `option`: typed words stay, the draft value is replaced. */
export function getModelQueryDraftSuggestionValue(
    option: string,
    visibleSearch = "",
    draftValue = "",
): string {
    const trimmedOption = option.trimEnd();
    const token = trimmedOption.slice(trimmedOption.lastIndexOf(" ") + 1);
    const trailingSpace = option.endsWith(" ") ? " " : "";
    const prefix = visibleSearch
        .slice(0, visibleSearch.length - draftValue.length)
        .trim();
    const separator = token.indexOf(":");
    const value = suggestionValue(
        token.slice(0, separator),
        token.slice(separator + 1),
        draftValue,
    );
    return [prefix, value].filter(Boolean).join(" ") + trailingSpace;
}

// Keep literal "unknown" completions for people typing the saved-query value.
function suggestionValue(key: string, value: string, partial: string) {
    if (
        key === "status" &&
        value === "unknown" &&
        NO_DATA_LABEL.toLowerCase().startsWith(partial.toLowerCase())
    )
        return NO_DATA_LABEL;
    return value;
}

/** The combobox returns the visible suggestion, including any preceding text. */
export function updateModelQueryInput(
    tokens: ModelQueryFilterToken[],
    draft: ModelQueryDraftFilter | undefined,
    text: string,
) {
    const parts = tokens.map(({ token }) => token);
    if (!draft) return [...parts, text.trimStart()].filter(Boolean).join(" ");
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (draft.key === "status" && words.slice(-2).join(" ") === NO_DATA_LABEL) {
        words.splice(-2, 2, "unknown");
    }
    const value = words.pop() ?? "";
    return [...parts, ...words, `${draft.key}:${value}`].join(" ");
}

function getModelAccess(model: ModelPrice): ModelAccess {
    if (model.free) return "free";
    return model.paidOnly ? "paid" : "quest";
}

const normalizeCapability = (value: string): string =>
    value.toLowerCase().replaceAll("-", "_");

function getSearchableCapabilities(model: ModelPrice): string[] {
    return [...model.capabilities, ...getModelCapabilities(model)].map(
        normalizeCapability,
    );
}

function getPublisherName(model: ModelPrice): string | undefined {
    return model.community
        ? parseCommunityModelId(model.name)?.ownerGithubUsername
        : model.publisher?.trim();
}

function getModelPublisher(model: ModelPrice): string | null {
    return getPublisherName(model)?.toLowerCase().replace(/\s+/g, "-") ?? null;
}

export function getHealthState(health?: ModelHealth): HealthState {
    if (health?.success_rate == null) return "unknown";
    // Measured, but too few requests for the API to judge.
    return health.status === "unknown" ? "low-sample" : health.status;
}

function getCatalogFilterValues(
    model: ModelPrice,
    key: CatalogFilterKey,
): { value: string; label?: string }[] {
    switch (key) {
        case "source":
            return [{ value: model.community ? "community" : "official" }];
        case "status":
            return [{ value: getHealthState(model.health) }];
        case "access":
            return [{ value: getModelAccess(model) }];
        case "publisher": {
            const value = getModelPublisher(model);
            return value ? [{ value, label: getPublisherName(model) }] : [];
        }
        case "capability":
            // Every agent is an agent; the page already says so.
            return getSearchableCapabilities(model)
                .filter((value) => value !== "agent")
                .map((value) => ({ value: value.replaceAll("_", "-") }));
    }
}

const CATALOG_FILTER_CHOICES: Partial<
    Record<CatalogFilterKey, readonly string[]>
> = {
    source: SOURCE_VALUES,
    status: STATUS_VALUES.filter((status) => status !== "all"),
    access: ["quest", "paid", "free"] satisfies ModelAccess[],
};

function formatChoice(value: string) {
    if (value === "unknown") return NO_DATA_LABEL;
    const words = value.replaceAll("-", " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What a filter menu offers. Choices stay listed but disabled when they would
 * leave nothing, so a menu never opens empty; publishers, of which there are
 * many, list only what is there.
 */
export function catalogFilterOptions(
    key: CatalogFilterKey,
    models: ModelPrice[],
    query: ParsedModelQuery,
) {
    const others = {
        ...query,
        filters: query.filters.filter(
            (filter) =>
                (filter.key !== key || key === "capability") &&
                !(key === "source" && filter.key === "publisher"),
        ),
    };
    // Official and community models differ in kind, so each has its own choices.
    const sources = query.filters.filter((filter) => filter.key === "source");
    const candidates =
        key === "source"
            ? models
            : models.filter((model) =>
                  matchesModelQuery(model, { terms: [], filters: sources }),
              );
    const labels = new Map<string, string>();
    const available = new Set<string>();
    for (const model of candidates) {
        const matching = matchesModelQuery(model, others);
        if (!matching && key === "publisher") continue;
        for (const { value, label } of getCatalogFilterValues(model, key)) {
            labels.set(value, label ?? formatChoice(value));
            if (matching) available.add(value);
        }
    }
    const selected = query.filters
        .filter((filter) => filter.key === key)
        .map(({ value }) => value);
    // A set order for some; the models still decide what is in the list.
    const order = CATALOG_FILTER_CHOICES[key];
    const listed = order?.filter(
        (value) => models.length === 0 || labels.has(value),
    );
    const options = [
        ...new Set([...(listed ?? labels.keys()), ...selected]),
    ].map((value) => ({
        value,
        label: labels.get(value) ?? formatChoice(value),
        disabled: !available.has(value) && !selected.includes(value),
    }));
    return order
        ? options
        : options.sort((a, b) => a.label.localeCompare(b.label));
}

function getFilterValues(key: string, models: ModelPrice[]): string[] {
    switch (key) {
        case "access":
            return [...ACCESS_VALUES];
        case "source":
            return [...SOURCE_VALUES];
        case "status":
            return [...STATUS_VALUES];
        case "success":
            return ["0", "25", "50", "75", "80", "90"];
        case "publisher":
            return models
                .map(getModelPublisher)
                .filter((value): value is string => Boolean(value));
        case "id":
            return models.map((model) => model.name.toLowerCase());
        case "type":
            return models.map((model) => (model.agent ? "agent" : model.type));
        case "capability":
            return models
                .flatMap(getSearchableCapabilities)
                .map((value) => value.replaceAll("_", "-"));
        default:
            return [];
    }
}

/** Complete the filter token currently being typed. */
export function getModelQuerySuggestions(
    query: string,
    models: ModelPrice[],
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
): string[] {
    const tokenStart = query.lastIndexOf(" ") + 1;
    const prefix = query.slice(0, tokenStart);
    const token = query.slice(tokenStart).toLowerCase();
    const separator = token.indexOf(":");
    const key = token.slice(0, separator) as ModelQueryFilterKey;
    const partial = token.slice(separator + 1);

    const suggestions =
        separator === -1
            ? supportedKeys
                  .filter((key) => key.startsWith(token))
                  .map((key) => `${key}:`)
            : supportedKeys.includes(key)
              ? getFilterValues(key, models)
                    .filter((value) =>
                        suggestionValue(key, value, partial)
                            .toLowerCase()
                            .startsWith(partial),
                    )
                    .map((value) => `${key}:${value} `)
              : [];

    return [...new Set(suggestions)]
        .sort()
        .slice(0, 20)
        .map((suggestion) => `${prefix}${suggestion}`);
}

function matchesFilter(model: ModelPrice, filter: ModelQueryFilter): boolean {
    switch (filter.key) {
        case "access":
            return getModelAccess(model) === filter.value;
        case "source":
            return Boolean(model.community) === (filter.value === "community");
        case "status":
            if (filter.value === "all") return true;
            // Preserve the listing rule in existing status:reliable links.
            if (filter.value === "reliable")
                return model.community
                    ? model.health?.listed !== false
                    : model.health?.status === "healthy";
            return getHealthState(model.health) === filter.value;
        case "success": {
            // Match the API: the cutoff applies to community models and
            // agents; official models stay visible.
            if (!model.community) return true;
            const minimum = Number(filter.value);
            return (
                !!model.health?.requests &&
                model.health.success_rate != null &&
                model.health.success_rate >= minimum
            );
        }
        case "publisher": {
            return getModelPublisher(model) === filter.value;
        }
        case "id":
            return (
                model.name.toLowerCase() === filter.value ||
                (model.aliases?.some(
                    (alias) => alias.toLowerCase() === filter.value,
                ) ??
                    false)
            );
        case "type":
            return (model.agent ? "agent" : model.type) === filter.value;
        case "capability":
            return getSearchableCapabilities(model).includes(
                normalizeCapability(filter.value),
            );
    }
}

function getSearchableFields(model: ModelPrice) {
    return [
        model.name,
        ...(model.aliases ?? []),
        getModelDisplayName(model),
        model.description,
        model.publisher,
        model.baseModel,
        ...(model.inputModalities ?? []),
        ...(model.outputModalities ?? []),
        ...getSearchableCapabilities(model),
    ];
}

/** Match only when every free-text term and every filter applies. */
export function matchesModelQuery(
    model: ModelPrice,
    query: ParsedModelQuery,
): boolean {
    if (!query.filters.every((filter) => matchesFilter(model, filter))) {
        return false;
    }
    return matchesSearch(query.terms.join(" "), getSearchableFields(model));
}

/** The tab a model is listed under. */
export const getModelSection = (model: ModelPrice) =>
    isModerationModel(model) ? "safety" : model.type;

/** For an empty tab, prefer keeping the source, then keeping the category. */
export function suggestModelSearch(
    models: ModelPrice[],
    query: string,
    category: ModelCategory,
) {
    const [sourceToken, extraSource] = getModelQueryFilterTokens(query, [
        "source",
    ]);
    if (extraSource) return;
    const source = sourceToken?.filter.value;
    const remaining = parseModelQuery(
        sourceToken
            ? removeModelQueryFilterToken(query, sourceToken.index)
            : query,
        MODEL_PAGE_QUERY_FILTER_KEYS,
    );
    let sameSource = false;
    let otherSource = 0;
    let sameCategory = 0;
    for (const model of models) {
        if (model.agent || !matchesModelQuery(model, remaining)) continue;
        if (!source || Boolean(model.community) === (source === "community")) {
            sameSource = true;
        } else {
            otherSource++;
            if (getModelSection(model) === category) sameCategory++;
        }
    }

    if (!sourceToken || !otherSource || (sameSource && !sameCategory)) return;

    const target = source === "official" ? "community" : "official";
    const q = replaceModelQueryFilterToken(
        query,
        sourceToken.index,
        `source:${target}`,
    );
    return {
        count: sameCategory || otherSource,
        category: sameCategory ? category : ("all" as const),
        source: target,
        q,
    };
}
