import { parseCommunityModelId } from "@shared/community-endpoints.ts";
import { modelFilterLabels } from "@shared/model-filters.ts";
import type { ModelInputModality } from "@shared/registry/registry.ts";
import {
    getModelCapabilities,
    getModelDisplayName,
    modelHealthLabels,
    modelHealthStatus,
} from "./model-info.ts";
import type { ModelCategory } from "./model-search.ts";
import type { ModelPrice } from "./types.ts";

export type ModelAccess = "paid" | "quest" | "free";
export type ModelSource = "official" | "community";
export type ModelStatus =
    | "all"
    | "reliable"
    | "hide-down"
    | keyof typeof modelHealthLabels;

export type ModelQueryFilter =
    | { key: "access"; value: ModelAccess }
    | { key: "input"; value: string }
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

const INPUT_VALUES = [
    "text",
    "image",
    "audio",
    "video",
] as const satisfies readonly ModelInputModality[];
const ACCESS_VALUES: readonly ModelAccess[] = ["paid", "quest", "free"];
const SOURCE_VALUES: readonly ModelSource[] = ["official", "community"];
const healthStatuses = Object.keys(
    modelHealthLabels,
) as (keyof typeof modelHealthLabels)[];
const STATUS_VALUES = ["all", ...healthStatuses] as const;
export const MODEL_SCOPE_VALUES = {
    source: SOURCE_VALUES,
    status: STATUS_VALUES,
};
const NO_DATA_LABEL = modelHealthLabels.unknown;
export const MODEL_QUERY_FILTER_KEYS = [
    "input",
    "access",
    "source",
    "status",
    "success",
    "publisher",
    "id",
    "type",
    "capability",
] as const;

/** Category lives in the URL's category parameter, independently of the query. */
export const MODEL_PAGE_QUERY_FILTER_KEYS = [
    "input",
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
                value === "hide-down" ||
                STATUS_VALUES.some((status) => status === value)
                ? { key, value: value as ModelStatus }
                : undefined;
        case "success": {
            const minimum = Number(value);
            return Number.isFinite(minimum) && minimum >= 0 && minimum <= 100
                ? { key, value: String(minimum) }
                : undefined;
        }
        case "input":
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

/** Source is exclusive. Distinct health states can be combined. */
export function commitCatalogScope(query: string) {
    const sources = getModelQueryFilterTokens(query, ["source"]);
    const lastSource = sources.at(-1);
    if (
        lastSource &&
        sources.some(({ filter }) => filter.value !== lastSource.filter.value)
    )
        query = clearPublisher(query, lastSource.index);
    let hasSource = false;
    let resetStatus = false;
    const statuses = new Set<string>();
    return getModelQueryFilterTokens(query, ["source", "status"]).reduceRight(
        (text, { filter, index }) => {
            const { key, value } = filter;
            if (key === "source") {
                if (hasSource) return removeModelQueryFilterToken(text, index);
                hasSource = true;
                return text;
            }
            if (resetStatus || statuses.has(value))
                return removeModelQueryFilterToken(text, index);
            if (value === "all" || value === "reliable") {
                resetStatus = true;
                if (statuses.size)
                    return removeModelQueryFilterToken(text, index);
            }
            statuses.add(value);
            return text;
        },
        query,
    );
}

/** Keep the catalog defaults explicit in shared URLs. */
export function ensureModelQueryDefaults(query: string): string {
    const normalizedQuery = query.trim();
    const keys = normalizedQuery
        .toLowerCase()
        .split(/\s+/)
        .filter((token) => token.includes(":"))
        .map((token) => token.split(":")[0]);
    return [
        ...["source:official", "status:all"].filter(
            (token) => !keys.includes(token.split(":")[0]),
        ),
        normalizedQuery,
    ]
        .filter(Boolean)
        .join(" ");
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

function publisherName(model: ModelPrice) {
    return model.community
        ? parseCommunityModelId(model.name)?.ownerGithubUsername
        : model.publisher?.trim();
}

const publisherKey = (name: string) => name.toLowerCase().replace(/\s+/g, "-");

function clearPublisher(query: string, before = Infinity) {
    return getModelQueryFilterTokens(query, ["publisher"]).reduceRight(
        (text, { index }) =>
            index < before ? removeModelQueryFilterToken(text, index) : text,
        query,
    );
}

function getModelPublisher(model: ModelPrice): string | null {
    const name = publisherName(model);
    return name ? publisherKey(name) : null;
}

/** A source change also clears the previous source's publisher. */
export function catalogScopeOptions(
    key: "source" | "status",
    models: ModelPrice[],
    query: ParsedModelQuery,
) {
    const remaining = {
        ...query,
        filters: query.filters.filter(
            (filter) =>
                (filter.key !== key ||
                    (filter.key === "status" &&
                        filter.value === "hide-down")) &&
                !(key === "source" && filter.key === "publisher"),
        ),
    };
    const matching = models.filter((model) =>
        matchesModelQuery(model, remaining),
    );
    const available = new Set(
        matching.map((model) =>
            key === "status"
                ? modelHealthStatus(model.health)
                : model.community
                  ? "community"
                  : "official",
        ),
    );
    return MODEL_SCOPE_VALUES[key].map((value) => ({
        value,
        disabled: value !== "all" && !available.has(value),
    }));
}

function getFilterValues(
    key: string,
    models: ModelPrice[],
    catalogQuery?: ParsedModelQuery,
): string[] {
    if (catalogQuery) {
        if (key === "source" || key === "status") {
            return catalogScopeOptions(key, models, catalogQuery)
                .filter((option) => !option.disabled)
                .map((option) => option.value);
        }
        models = models.filter((model) =>
            matchesModelQuery(model, catalogQuery),
        );
        if (key === "access") return models.map(getModelAccess);
    }
    switch (key) {
        case "access":
            return [...ACCESS_VALUES];
        case "source":
            return [...SOURCE_VALUES];
        case "status":
            return [...STATUS_VALUES];
        case "success":
            return ["0", "25", "50", "75", "80", "90"];
        case "input":
            return models.flatMap((model) => model.inputModalities ?? []);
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
                .flatMap((model) => [
                    ...getSearchableCapabilities(model),
                    ...(model.shortcuts ?? []),
                ])
                .map((value) => value.replaceAll("_", "-"));
        default:
            return [];
    }
}

const featureLabels: Record<string, string> = {
    ...modelFilterLabels,
    multiple_images: "Multiple reference images",
    "2k": "2K",
    "720p": "720p",
    "1080p": "1080p",
    start_frame: "Start frame",
    reference_images: "Reference images",
    reference_audios: "Reference audio",
    video_edit: "Video editing",
    extend: "Extend",
    timestamps: "Speech timestamps",
    multiple_voices: "Multiple voices",
    structured_output: "Structured output",
    parallel_tool_calls: "Parallel tool calls",
};

export function modelFeatureLabel(value: string) {
    const key = normalizeCapability(value);
    return Object.hasOwn(featureLabels, key)
        ? featureLabels[key]
        : key[0].toUpperCase() + key.slice(1).replaceAll("_", " ");
}

function isShortcut(filter: ModelQueryFilter) {
    return (
        filter.key === "capability" &&
        filter.value !== "all" &&
        Object.hasOwn(featureLabels, normalizeCapability(filter.value))
    );
}

export function clearModelShortcuts(query: string) {
    return getModelQueryFilterTokens(query, ["capability"])
        .filter(({ filter }) => isShortcut(filter))
        .reduceRight(
            (text, { index }) => removeModelQueryFilterToken(text, index),
            query,
        );
}

/** Category switches clear category-specific features, keeping other filters and text. */
export function matchingModelCategories(models: ModelPrice[], query: string) {
    const next = parseModelQuery(
        clearModelShortcuts(query),
        MODEL_PAGE_QUERY_FILTER_KEYS,
    );
    const categories = new Set<ModelCategory>();
    for (const model of models) {
        if (model.agent || !matchesModelQuery(model, next)) continue;
        categories.add(model.type);
        categories.add("all");
    }
    return categories;
}

const CLICKABLE_FILTERS = [
    "input",
    "capability",
    "access",
    "publisher",
] as const;
type ClickableFilter = (typeof CLICKABLE_FILTERS)[number];

function combines(key: ClickableFilter) {
    return key === "input" || key === "capability";
}

// Input and feature choices narrow the results. Access and publisher replace the current choice.
function eligibleModels(
    models: ModelPrice[],
    query: ParsedModelQuery,
    group: ClickableFilter,
) {
    const filters = query.filters.filter(
        (filter) => combines(group) || filter.key !== group,
    );
    const remaining = { ...query, filters };
    return models.filter((model) => matchesModelQuery(model, remaining));
}

function menuValues(key: ClickableFilter, models: ModelPrice[]): string[] {
    return key === "access"
        ? models.map(getModelAccess)
        : getFilterValues(key, models);
}

export function modelScopeOptions(models: ModelPrice[], query: string) {
    const parsed = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    return (["source", "status"] as const).map((key) => ({
        key,
        options: catalogScopeOptions(key, models, parsed).flatMap(
            ({ value, disabled }) => {
                if (value === "all") return [];
                const active = parsed.filters.some(
                    (filter) => filter.key === key && filter.value === value,
                );
                return {
                    value,
                    active,
                    disabled: !active && disabled,
                    label:
                        value === "official"
                            ? "Official"
                            : value === "community"
                              ? "Community"
                              : modelHealthLabels[value],
                };
            },
        ),
    }));
}

const resolutionOrder = new Map(
    ["720p", "1080p", "2k", "4k"].map((size, i) => [size, i]),
);

function compareFeatures(a: string, b: string) {
    return (
        (resolutionOrder.get(a) ?? resolutionOrder.size) -
            (resolutionOrder.get(b) ?? resolutionOrder.size) ||
        a.localeCompare(b)
    );
}

export function modelFilterOptions(models: ModelPrice[], query: string) {
    const parsed = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    const community = getExplicitModelQuerySource(parsed) === "community";
    const publishers = new Map<string, string>();
    for (const model of models) {
        if (Boolean(model.community) !== community) continue;
        const name = publisherName(model);
        if (name) publishers.set(publisherKey(name), name);
    }
    return CLICKABLE_FILTERS.map((key) => {
        const selected = parsed.filters
            .filter((filter) => filter.key === key)
            .map((filter) =>
                key === "capability"
                    ? filter.value.replaceAll("_", "-")
                    : filter.value,
            );
        const allowed = new Set(
            menuValues(key, eligibleModels(models, parsed, key)),
        );
        const values =
            key === "publisher"
                ? [...publishers.keys()].sort()
                : key === "input"
                  ? [...new Set([...INPUT_VALUES, ...selected])]
                  : [
                        ...new Set([
                            ...(key === "access"
                                ? ACCESS_VALUES
                                : menuValues(key, models)),
                            ...selected,
                        ]),
                    ].sort(key === "capability" ? compareFeatures : undefined);
        const options = values.map((value) => ({
            value,
            active: selected.includes(value),
            disabled: !selected.includes(value) && !allowed.has(value),
            label:
                key === "publisher"
                    ? (publishers.get(value) ?? value)
                    : key === "capability"
                      ? modelFeatureLabel(value)
                      : value[0].toUpperCase() + value.slice(1),
        }));
        return { key, options };
    });
}

/** Source replaces, statuses broaden, inputs and features narrow. */
export function modelQueryAfterToggle(
    query: string,
    key: ClickableFilter | "source" | "status",
    value: string,
) {
    const tokens = getModelQueryFilterTokens(query, [key]);
    if (key === "source" || key === "status") {
        let replacement = `${key}:${value}`;
        if (key === "status" && value !== "all" && value !== "reliable") {
            const selected = new Set(
                tokens
                    .map(({ filter }) => filter.value)
                    .filter(
                        (status) => status !== "all" && status !== "reliable",
                    ),
            );
            if (selected.has(value)) selected.delete(value);
            else selected.add(value);
            replacement =
                Array.from(selected, (status) => `status:${status}`).join(
                    " ",
                ) || "status:all";
        }
        const [first, ...duplicates] = tokens;
        if (!first) return `${replacement} ${query}`.trim();
        const rest = duplicates.reduceRight(
            (text, { index }) => removeModelQueryFilterToken(text, index),
            query,
        );
        const next = replaceModelQueryFilterToken(
            rest,
            first.index,
            replacement,
        );
        return key === "source" && first.filter.value !== value
            ? clearPublisher(next)
            : next;
    }
    const matching = tokens.filter(({ filter }) =>
        key === "capability"
            ? normalizeCapability(filter.value) === normalizeCapability(value)
            : filter.value === value,
    );
    const removed = matching.length || combines(key) ? matching : tokens;
    const rest = removed.reduceRight(
        (text, { index }) => removeModelQueryFilterToken(text, index),
        query,
    );
    return matching.length ? rest : `${rest} ${key}:${value}`.trim();
}

export function catalogFilterSuggestions(
    models: ModelPrice[],
    query: string,
    { key, value }: ModelQueryDraftFilter,
) {
    const parsed = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    const options = getModelQuerySuggestions(
        `${key}:${value}`,
        models,
        MODEL_PAGE_QUERY_FILTER_KEYS,
        parsed,
    );
    if (key !== "status") return options;
    return options.filter(
        (option) =>
            option !== "status:all " &&
            !parsed.filters.some(
                (filter) =>
                    filter.key === "status" &&
                    option === `status:${filter.value} `,
            ),
    );
}

/** Complete the filter token currently being typed. */
export function getModelQuerySuggestions(
    query: string,
    models: ModelPrice[],
    supportedKeys: readonly ModelQueryFilterKey[] = MODEL_QUERY_FILTER_KEYS,
    catalogQuery?: ParsedModelQuery,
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
              ? getFilterValues(key, models, catalogQuery)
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
        case "input":
            return !!model.inputModalities?.includes(filter.value);
        case "access":
            return getModelAccess(model) === filter.value;
        case "source":
            return Boolean(model.community) === (filter.value === "community");
        case "status":
            if (filter.value === "all") return true;
            if (filter.value === "hide-down")
                return modelHealthStatus(model.health) !== "down";
            // Preserve the listing rule in existing status:reliable links.
            if (filter.value === "reliable")
                return model.community
                    ? model.health?.listed !== false
                    : model.health?.status === "healthy";
            return modelHealthStatus(model.health) === filter.value;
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
            return (
                getSearchableCapabilities(model).includes(
                    normalizeCapability(filter.value),
                ) ||
                !!model.shortcuts?.includes(normalizeCapability(filter.value))
            );
    }
}

function getSearchableText(model: ModelPrice): string {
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
    ]
        .filter((value): value is string => Boolean(value))
        .join(" ")
        .toLowerCase();
}

/** Explicit health states are alternatives. Hide unavailable and other filters always narrow the results. */
export function matchesModelQuery(
    model: ModelPrice,
    query: ParsedModelQuery,
): boolean {
    let statusMatch: boolean | undefined;
    for (const filter of query.filters) {
        if (
            filter.key === "status" &&
            filter.value !== "all" &&
            filter.value !== "hide-down"
        ) {
            statusMatch = statusMatch || matchesFilter(model, filter);
        } else if (!matchesFilter(model, filter)) return false;
    }
    if (statusMatch === false) return false;
    if (query.terms.length === 0) return true;

    const searchableText = getSearchableText(model);
    return query.terms.every((term) => searchableText.includes(term));
}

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
    const remaining = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    const target = source === "official" ? "community" : "official";
    const q = modelQueryAfterToggle(query, "source", target);
    const switched = parseModelQuery(q, MODEL_PAGE_QUERY_FILTER_KEYS);
    let sameSource = 0;
    let otherSource = 0;
    let sameCategory = 0;
    for (const model of models) {
        if (model.agent) continue;
        if (!source || Boolean(model.community) === (source === "community")) {
            if (matchesModelQuery(model, remaining)) sameSource++;
        } else if (matchesModelQuery(model, switched)) {
            otherSource++;
            if (model.type === category) sameCategory++;
        }
    }

    if (sameSource && category !== "all")
        return { count: sameSource, category: "all" as const, q: query };
    if (!otherSource || !sourceToken) return;

    return {
        count: sameCategory || otherSource,
        category: sameCategory ? category : ("all" as const),
        source: target,
        q,
    };
}
