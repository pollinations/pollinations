import { z } from "zod";
import { decodeEntities } from "./europe-pmc.js";
import { stripMarkupTags } from "./markup.js";

const API_ROOT = "https://api.crossref.org/works";
const MAILTO = "mailto=hello@pollinations.ai";
const ABSTRACT_LIMIT = 8_000;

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
        "Retrieve bibliographic metadata and citation metrics for a specific scholarly publication by DOI.",
        {
            doi: z
                .string()
                .min(1)
                .max(200)
                .describe(
                    "Digital Object Identifier (e.g. '10.1038/s41586-020-2649-2')",
                ),
        },
        async ({ doi }, fetchJson) => {
            let normalizedDoi = doi.trim();
            const resolverMatch = normalizedDoi.match(
                /^https?:\/\/(?:dx\.)?doi\.org\/(.*)$/i,
            );
            if (resolverMatch) {
                // Decode the resolver path once and drop any query/fragment
                // that belongs to the URL rather than the DOI itself.
                try {
                    const url = new URL(normalizedDoi);
                    normalizedDoi = decodeURIComponent(
                        url.pathname.replace(/^\/+/, ""),
                    );
                } catch {
                    try {
                        normalizedDoi = decodeURIComponent(resolverMatch[1]);
                    } catch {
                        normalizedDoi = resolverMatch[1];
                    }
                }
            }
            const url = `${API_ROOT}/${encodeURIComponent(normalizedDoi)}?${MAILTO}`;
            const data = await fetchJson(url);
            return {
                work: formatWork(data.message),
            };
        },
    ],
];
