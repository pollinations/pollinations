import { parseCommunityModelId } from "@shared/community-endpoints.ts";
import {
    modelFilterLabels,
    modelFilterOption,
    modelFiltersForCategory,
} from "@shared/model-filters.ts";
import { getModelCapabilities, getModelDisplayName } from "./model-info.ts";
import type { ModelCategory } from "./model-search.ts";
import type { ModelPrice } from "./types.ts";

export type ModelAccess = "paid" | "quest" | "free";
export type ModelSource = "official" | "community";
export type ModelStatus = "all" | "healthy" | "reliable";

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
const STATUS_VALUES: readonly ModelStatus[] = ["all", "reliable", "healthy"];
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
            return value === "all" ||
                value === "healthy" ||
                value === "reliable"
                ? { key, value }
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

/** Make default catalog filters visible and editable in the search bar. */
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
    return (
        [prefix, token.slice(token.indexOf(":") + 1)]
            .filter(Boolean)
            .join(" ") + trailingSpace
    );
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

function getModelPublisher(model: ModelPrice): string | null {
    const name = publisherName(model);
    return name ? publisherKey(name) : null;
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
                .flatMap((model) => [
                    ...getSearchableCapabilities(model),
                    ...(model.shortcuts ?? []),
                ])
                .map((value) => value.replaceAll("_", "-"));
        default:
            return [];
    }
}

function isShortcut(filter: ModelQueryFilter) {
    return (
        filter.key === "capability" &&
        filter.value !== "all" &&
        Object.hasOwn(modelFilterLabels, normalizeCapability(filter.value))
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

const CLICKABLE_FILTERS = ["access", "capability", "publisher"] as const;
type ClickableFilter = (typeof CLICKABLE_FILTERS)[number];

// Changing an exclusive choice replaces it. Ordinary capabilities combine.
function eligibleModels(
    models: ModelPrice[],
    query: ParsedModelQuery,
    group: ClickableFilter | "shortcut",
) {
    const filters = query.filters.filter((filter) => {
        if (group === "shortcut") return !isShortcut(filter);
        return group === "capability" || filter.key !== group;
    });
    const remaining = { ...query, filters };
    return models.filter((model) => matchesModelQuery(model, remaining));
}

export function modelShortcutOptions(
    models: ModelPrice[],
    category: string,
    query: string,
) {
    const parsed = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    const eligible = new Set(
        eligibleModels(models, parsed, "shortcut").flatMap(
            (model) => model.shortcuts ?? [],
        ),
    );
    const selected = parsed.filters
        .filter(isShortcut)
        .map(({ value }) => normalizeCapability(value));
    const values = new Set([
        "all",
        "fast",
        ...modelFiltersForCategory(category),
        ...selected,
    ]);
    return [...values]
        .filter(
            (value) =>
                value === "all" ||
                selected.includes(value) ||
                models.some((model) => model.shortcuts?.includes(value)),
        )
        .map((value) => ({
            ...modelFilterOption(value),
            disabled:
                value !== "all" &&
                !selected.includes(value) &&
                !eligible.has(value),
            active:
                value === "all"
                    ? selected.length === 0
                    : selected.includes(value),
        }));
}

export function selectModelShortcut(query: string, value: string) {
    const rest = clearModelShortcuts(query);
    return value === "all"
        ? rest
        : `${rest} capability:${value.replaceAll("_", "-")}`.trim();
}

function menuValues(key: ClickableFilter, models: ModelPrice[]): string[] {
    switch (key) {
        case "access":
            return models.map(getModelAccess);
        case "publisher":
            return getFilterValues(key, models);
        case "capability":
            return models
                .flatMap(getSearchableCapabilities)
                .map((value) => value.replaceAll("_", "-"));
    }
}

export function modelFilterOptions(models: ModelPrice[], query: string) {
    const parsed = parseModelQuery(query, MODEL_PAGE_QUERY_FILTER_KEYS);
    const publishers = new Map<string, string>();
    for (const model of models) {
        const name = publisherName(model);
        if (name) publishers.set(publisherKey(name), name);
    }
    // Disable unavailable options in place so a menu above its trigger doesn't jump.
    return CLICKABLE_FILTERS.map((key) => {
        const selected = parsed.filters
            .filter((filter) => filter.key === key && !isShortcut(filter))
            .map((filter) =>
                key === "capability"
                    ? filter.value.replaceAll("_", "-")
                    : filter.value,
            );
        const allowed = new Set(
            menuValues(key, eligibleModels(models, parsed, key)),
        );
        const values = [
            ...new Set([...menuValues(key, models), ...selected]),
        ].sort();
        const options = values.map((value) => ({
            value,
            active: selected.includes(value),
            disabled: !selected.includes(value) && !allowed.has(value),
            label:
                key === "publisher"
                    ? (publishers.get(value) ?? value)
                    : value[0].toUpperCase() +
                      value.slice(1).replaceAll("-", " "),
        }));
        return { key, options };
    });
}

/** Capabilities combine. A model has only one publisher and access level. */
export function modelQueryAfterToggle(
    query: string,
    key: (typeof CLICKABLE_FILTERS)[number],
    value: string,
) {
    const tokens = getModelQueryFilterTokens(query, [key]);
    const matching = tokens.filter(({ filter }) =>
        key === "capability"
            ? normalizeCapability(filter.value) === normalizeCapability(value)
            : filter.value === value,
    );
    const removed = matching.length || key === "capability" ? matching : tokens;
    const rest = removed.reduceRight(
        (text, { index }) => removeModelQueryFilterToken(text, index),
        query,
    );
    return matching.length ? rest : `${rest} ${key}:${value}`.trim();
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

    const suggestions =
        separator === -1
            ? supportedKeys
                  .filter((key) => key.startsWith(token))
                  .map((key) => `${key}:`)
            : supportedKeys.includes(
                    token.slice(0, separator) as ModelQueryFilterKey,
                )
              ? getFilterValues(token.slice(0, separator), models)
                    .filter((value) =>
                        value.startsWith(token.slice(separator + 1)),
                    )
                    .map((value) => `${token.slice(0, separator)}:${value} `)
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
            if (filter.value === "reliable" && model.community)
                return model.health?.listed !== false;
            return model.health?.status === "healthy";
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

/** Match only when every free-text term and every filter applies. */
export function matchesModelQuery(
    model: ModelPrice,
    query: ParsedModelQuery,
): boolean {
    if (!query.filters.every((filter) => matchesFilter(model, filter))) {
        return false;
    }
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
    const remaining = parseModelQuery(
        sourceToken
            ? removeModelQueryFilterToken(query, sourceToken.index)
            : query,
        MODEL_PAGE_QUERY_FILTER_KEYS,
    );
    let sameSource = 0;
    let otherSource = 0;
    let sameCategory = 0;
    for (const model of models) {
        if (model.agent || !matchesModelQuery(model, remaining)) continue;
        if (!source || Boolean(model.community) === (source === "community")) {
            sameSource++;
        } else {
            otherSource++;
            if (model.type === category) sameCategory++;
        }
    }

    if (sameSource && category !== "all")
        return { count: sameSource, category: "all" as const, q: query };
    if (!otherSource || !sourceToken) return;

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
