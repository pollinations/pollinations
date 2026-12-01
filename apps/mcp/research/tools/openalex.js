import { z } from "zod";

const API_ROOT = "https://api.openalex.org/works";
const WORK_ID_RE = /^(?:https?:\/\/openalex\.org\/|openalex:)?(W\d+)$/i;
const DOI_PREFIX_RE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)/i;
const DOI_RE = /^10\.\d{4,9}\/[^\s?#]+$/;
const SORTS = {
    cited_by_count: "cited_by_count:desc",
    publication_date: "publication_date:desc",
};
const SEARCH_SELECT = [
    "id",
    "doi",
    "display_name",
    "title",
    "publication_year",
    "cited_by_count",
    "type",
    "open_access",
    "primary_location",
    "authorships",
].join(",");
const ABSTRACT_LIMIT = 2_000;
const SEARCH_AUTHORS_LIMIT = 10;
const WORK_AUTHORS_LIMIT = 20;
const CONCEPTS_LIMIT = 10;

function stripOpenAlexId(id) {
    if (!id) return null;
    return String(id).replace(/^https?:\/\/openalex\.org\//i, "");
}

function stripDoi(doi) {
    if (!doi) return null;
    return String(doi).replace(DOI_PREFIX_RE, "");
}

function hasControlChars(str) {
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

function normalizeWorkIdentifier(raw) {
    const trimmed = raw.trim();
    const workMatch = trimmed.match(WORK_ID_RE);
    if (workMatch) {
        return workMatch[1].toUpperCase();
    }

    const doi = trimmed.replace(DOI_PREFIX_RE, "");
    if (
        DOI_RE.test(doi) &&
        !doi.includes("..") &&
        !doi.includes("\\") &&
        !/%2e|%2f|%5c/i.test(doi) &&
        !hasControlChars(doi)
    ) {
        return `https://doi.org/${doi}`;
    }

    throw new Error(
        "Invalid OpenAlex ID or DOI. Use a Work ID like W2741809807 or a DOI like 10.1038/s41586-020-2649-2.",
    );
}

function formatAuthors(authorships, limit) {
    if (!Array.isArray(authorships)) return [];
    return authorships
        .map((a) => a?.author?.display_name)
        .filter(Boolean)
        .slice(0, limit);
}

function formatOaUrl(work) {
    return work.open_access?.oa_url ?? work.primary_location?.pdf_url ?? null;
}

function reconstructAbstract(invertedIndex) {
    if (
        !invertedIndex ||
        typeof invertedIndex !== "object" ||
        Array.isArray(invertedIndex)
    ) {
        return null;
    }

    const tokens = [];
    for (const [word, positions] of Object.entries(invertedIndex)) {
        if (!Array.isArray(positions)) continue;
        for (const pos of positions) {
            if (Number.isInteger(pos) && pos >= 0) {
                tokens.push([pos, word]);
            }
        }
    }

    if (tokens.length === 0) return null;
    tokens.sort((a, b) => a[0] - b[0]);
    const text = tokens
        .map(([, word]) => word)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    if (!text) return null;
    return text.length > ABSTRACT_LIMIT ? text.slice(0, ABSTRACT_LIMIT) : text;
}

function formatSearchResult(work) {
    return {
        id: stripOpenAlexId(work.id),
        doi: stripDoi(work.doi),
        title: work.display_name || work.title || null,
        year: work.publication_year ?? null,
        citedByCount: work.cited_by_count ?? 0,
        type: work.type ?? null,
        isOpenAccess: Boolean(work.open_access?.is_oa),
        oaUrl: formatOaUrl(work),
        venue: work.primary_location?.source?.display_name ?? null,
        authors: formatAuthors(work.authorships, SEARCH_AUTHORS_LIMIT),
    };
}

function formatWorkDetail(work) {
    const concepts = Array.isArray(work.concepts)
        ? work.concepts
              .map((c) => c?.display_name)
              .filter(Boolean)
              .slice(0, CONCEPTS_LIMIT)
        : [];

    return {
        id: stripOpenAlexId(work.id),
        doi: stripDoi(work.doi),
        title: work.display_name || work.title || null,
        year: work.publication_year ?? null,
        publicationDate: work.publication_date ?? null,
        citedByCount: work.cited_by_count ?? 0,
        type: work.type ?? null,
        isOpenAccess: Boolean(work.open_access?.is_oa),
        oaStatus: work.open_access?.oa_status ?? null,
        oaUrl: formatOaUrl(work),
        venue: work.primary_location?.source?.display_name ?? null,
        authors: formatAuthors(work.authorships, WORK_AUTHORS_LIMIT),
        concepts,
        abstract: reconstructAbstract(work.abstract_inverted_index),
    };
}

export const openalexTools = [
    [
        "openalex_search",
        "Search OpenAlex for scholarly works across all disciplines with citation counts, venues, authors, and open-access links. Supports filtering by publication year and open-access status.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe(
                    "Search query (keywords, paper title, topic, or author name)",
                ),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .default(5)
                .describe(
                    "Maximum number of results to return (1-20, default 5)",
                ),
            sort: z
                .enum(["relevance", "cited_by_count", "publication_date"])
                .default("relevance")
                .describe(
                    "Order by relevance, highest citation count, or newest publication date.",
                ),
            from_year: z
                .number()
                .int()
                .min(1800)
                .max(2100)
                .optional()
                .describe(
                    "Only include works published in or after this year (1800-2100).",
                ),
            open_access_only: z
                .boolean()
                .optional()
                .describe("Only include open-access works when true."),
        },
        async (
            { query, limit, sort, from_year, open_access_only },
            fetchJson,
        ) => {
            const params = new URLSearchParams({
                search: query,
                "per-page": String(limit),
                select: SEARCH_SELECT,
            });
            const filters = [];
            if (from_year !== undefined) {
                filters.push(`publication_year:>=${from_year}`);
            }
            if (open_access_only) {
                filters.push("is_oa:true");
            }
            if (filters.length > 0) {
                params.set("filter", filters.join(","));
            }
            if (SORTS[sort]) {
                params.set("sort", SORTS[sort]);
            }

            const data = await fetchJson(`${API_ROOT}?${params}`);
            const results = Array.isArray(data?.results)
                ? data.results.map(formatSearchResult)
                : [];
            return {
                query,
                total: data?.meta?.count ?? 0,
                results,
            };
        },
    ],
    [
        "openalex_work",
        "Fetch detailed metadata for a single scholarly work from OpenAlex by OpenAlex Work ID (e.g. W2741809807) or DOI (e.g. 10.1038/s41586-020-2649-2), including reconstructed abstract, concepts, and open-access status.",
        {
            id: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe(
                    "OpenAlex Work ID (e.g. 'W2741809807' or 'https://openalex.org/W2741809807') or DOI (e.g. '10.1038/s41586-020-2649-2' or 'https://doi.org/10.1038/s41586-020-2649-2').",
                ),
        },
        async ({ id }, fetchJson) => {
            const normalized = normalizeWorkIdentifier(id);
            const encodedId = encodeURIComponent(normalized);
            const data = await fetchJson(`${API_ROOT}/${encodedId}`);
            return formatWorkDetail(data);
        },
    ],
];
