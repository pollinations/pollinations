import { z } from "zod";
import { decodeEntities } from "./europe-pmc.js";
import { stripMarkupTags } from "./markup.js";

const API_ROOT = "https://api.crossref.org/works";
const MAILTO = "mailto=hello@pollinations.ai";
const ABSTRACT_LIMIT = 8_000;
const REFERENCES_PER_PAGE = 20;

function normalizeDoi(input) {
    const doi = input.trim();
    const resolver = /^https?:\/\/(?:dx\.)?doi\.org\/([^?#]*)/i.exec(doi);
    if (!resolver) return doi;
    // Only links are already URL-encoded; a bare DOI may contain a literal %.
    try {
        return decodeURIComponent(resolver[1]);
    } catch {
        throw new Error("The DOI URL contains invalid percent encoding.");
    }
}

function cleanString(val) {
    if (!val) return "";
    return decodeEntities(stripMarkupTags(val)).replace(/\s+/g, " ").trim();
}

function formatAuthors(authors) {
    if (!Array.isArray(authors)) return [];
    return authors
        .map((a) => {
            const name = [a.given, a.family].filter(Boolean).join(" ");
            return name || a.name || null;
        })
        .filter(Boolean);
}

function extractDate(item) {
    // Crossref writes an unknown date as [[null]], so look for a year.
    const parts = [
        item.published,
        item["published-print"],
        item["published-online"],
        item.issued,
    ]
        .map((date) => date?.["date-parts"]?.[0])
        .find((date) => Array.isArray(date) && date[0]);
    if (parts) {
        return parts
            .map((part, index) =>
                index === 0 ? String(part) : String(part).padStart(2, "0"),
            )
            .join("-");
    }
    return null;
}

function formatWork(item) {
    const title = cleanString(item.title?.[0]) || null;
    const container = cleanString(item["container-title"]?.[0]) || null;
    const abstract = item.abstract ? cleanString(item.abstract) : null;

    return {
        doi: item.DOI ?? null,
        title,
        authors: formatAuthors(item.author),
        container,
        published: extractDate(item),
        type: item.type ?? null,
        citations: item["is-referenced-by-count"] ?? null,
        url: item.URL || (item.DOI ? `https://doi.org/${item.DOI}` : null),
        abstract: abstract
            ? [...abstract].slice(0, ABSTRACT_LIMIT).join("")
            : null,
    };
}

export const crossRefTools = [
    [
        "crossref_search",
        "Search CrossRef for scholarly works, journal articles, books, and conference proceedings by keyword, author, or title.",
        {
            query: z
                .string()
                .min(1)
                .max(500)
                .describe(
                    "Search query (keywords, paper title, or author name)",
                ),
            limit: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe(
                    "Maximum number of results to return (1-50, default 10)",
                ),
        },
        async ({ query, limit }, fetchJson) => {
            const url = `${API_ROOT}?query=${encodeURIComponent(query.trim())}&rows=${limit}&${MAILTO}&select=DOI,title,author,container-title,published,published-print,published-online,issued,type,is-referenced-by-count,URL,abstract`;
            const data = await fetchJson(url);
            const items = data?.message?.items || [];
            return {
                totalResults: data?.message?.["total-results"] ?? items.length,
                query: query.trim(),
                works: items.map(formatWork),
            };
        },
    ],
    [
        "crossref_work",
        "Retrieve a publication's metadata and citation count by DOI, optionally including a page of works it cites.",
        {
            doi: z
                .string()
                .min(1)
                .max(200)
                .describe(
                    "Bare DOI or doi.org URL (e.g. '10.1038/s41586-020-2649-2')",
                ),
            referencePage: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                    `Start at 1 for the deposited bibliography (${REFERENCES_PER_PAGE} entries per page). Follow references.nextPage until null. Some entries lack a DOI.`,
                ),
        },
        async ({ doi, referencePage }, fetchJson) => {
            const normalizedDoi = normalizeDoi(doi);
            const url = `${API_ROOT}/${encodeURIComponent(normalizedDoi)}?${MAILTO}`;
            const data = await fetchJson(url);
            const work = formatWork(data.message);
            if (referencePage === undefined) return { work };

            // The reported count can exceed the entries available to page through.
            const entries = Array.isArray(data.message.reference)
                ? data.message.reference
                : [];
            const start = (referencePage - 1) * REFERENCES_PER_PAGE;
            const end = start + REFERENCES_PER_PAGE;
            return {
                work,
                references: {
                    total: entries.length,
                    nextPage: end < entries.length ? referencePage + 1 : null,
                    items: entries.slice(start, end),
                },
            };
        },
    ],
];
