import { z } from "zod";
import { stripMarkupTags } from "./markup.js";

// FederalRegister.gov's public API needs no key. Ask for specific fields so a
// search returns a compact document list rather than every upstream property.
const API_ROOT = "https://www.federalregister.gov/api/v1/documents.json";
const FIELDS = [
    "document_number",
    "title",
    "type",
    "publication_date",
    "agencies",
    "abstract",
    "html_url",
    "pdf_url",
    "citation",
];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const AGENCY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TITLE_LIMIT = 500;
const ABSTRACT_LIMIT = 500;

function cleanText(value) {
    if (typeof value !== "string") return "";
    return stripMarkupTags(value).replace(/\s+/g, " ").trim();
}

function limitText(value, limit) {
    const text = cleanText(value);
    const characters = [...text];
    return {
        text:
            characters.length > limit
                ? characters.slice(0, limit).join("")
                : text,
        truncated: characters.length > limit,
    };
}

function isValidDate(value) {
    if (!DATE_PATTERN.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return (
        Number.isFinite(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
}

function httpsUrl(value) {
    if (typeof value !== "string") return null;
    try {
        const url = new URL(value);
        return url.protocol === "https:" ? url.href : null;
    } catch {
        return null;
    }
}

function formatAgencies(agencies) {
    if (!Array.isArray(agencies)) return [];
    const seen = new Set();
    const names = [];
    for (const agency of agencies) {
        const value =
            typeof agency === "string"
                ? agency
                : (agency?.name ?? agency?.raw_name ?? agency?.slug);
        const name = cleanText(value);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
        if (names.length === 10) break;
    }
    return names;
}

function formatDocument(item) {
    const document = item && typeof item === "object" ? item : {};
    const title = limitText(document.title, TITLE_LIMIT);
    const abstract = limitText(document.abstract, ABSTRACT_LIMIT);
    return {
        document_number: cleanText(document.document_number) || null,
        title: title.text || null,
        title_truncated: title.truncated,
        type: cleanText(document.type) || null,
        publication_date: cleanText(document.publication_date) || null,
        citation: cleanText(document.citation) || null,
        agencies: formatAgencies(document.agencies),
        abstract: abstract.text || null,
        abstract_truncated: abstract.truncated,
        html_url: httpsUrl(document.html_url),
        pdf_url: httpsUrl(document.pdf_url),
    };
}

export const federalRegisterTools = [
    [
        "federal_register_search",
        "Search U.S. Federal Register documents (rules, proposed rules, notices and presidential documents) published since 1994. Supports full-text terms, agency slug, document type and publication-date range; returns newest-first compact metadata with links. No API key is needed; omit query to browse the latest documents.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .optional()
                .describe(
                    "Full-text search terms; wrap phrases in double quotes",
                ),
            agency: z
                .string()
                .trim()
                .max(100)
                .regex(
                    AGENCY_PATTERN,
                    "Use a lowercase agency slug such as health-and-human-services-department",
                )
                .optional()
                .describe(
                    "Optional agency slug, e.g. health-and-human-services-department",
                ),
            document_type: z
                .enum(["RULE", "PRORULE", "NOTICE", "PRESDOCU"])
                .optional()
                .describe(
                    "Optional document type: RULE, PRORULE (proposed rule), NOTICE or PRESDOCU (presidential document)",
                ),
            start_date: z
                .string()
                .regex(DATE_PATTERN, "Use YYYY-MM-DD")
                .optional()
                .describe("Earliest publication date (YYYY-MM-DD)"),
            end_date: z
                .string()
                .regex(DATE_PATTERN, "Use YYYY-MM-DD")
                .optional()
                .describe("Latest publication date (YYYY-MM-DD)"),
            order: z
                .enum(["newest", "oldest", "relevance"])
                .default("newest")
                .describe("Sort order (default newest)"),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .default(10)
                .describe("Maximum number of results (1-20, default 10)"),
        },
        async (
            {
                query,
                agency,
                document_type,
                start_date,
                end_date,
                order,
                limit,
            },
            fetchJson,
        ) => {
            if (start_date && !isValidDate(start_date)) {
                throw new Error(
                    "start_date must be a valid calendar date in YYYY-MM-DD format",
                );
            }
            if (end_date && !isValidDate(end_date)) {
                throw new Error(
                    "end_date must be a valid calendar date in YYYY-MM-DD format",
                );
            }
            if (start_date && end_date && start_date > end_date) {
                throw new Error("start_date must not be after end_date");
            }
            const params = new URLSearchParams();
            if (query) params.set("conditions[term]", query);
            if (agency) params.append("conditions[agencies][]", agency);
            if (document_type) {
                params.append("conditions[type][]", document_type);
            }
            if (start_date) {
                params.set("conditions[publication_date][gte]", start_date);
            }
            if (end_date) {
                params.set("conditions[publication_date][lte]", end_date);
            }
            params.set("order", order);
            // The API silently ignores per_page=1 and returns 20; ask for 2 and
            // slice so limit=1 still means one result.
            params.set("per_page", String(Math.max(limit, 2)));
            for (const field of FIELDS) params.append("fields[]", field);
            const data = await fetchJson(`${API_ROOT}?${params}`);
            if (!data || !Array.isArray(data.results)) {
                throw new Error(
                    "Federal Register returned an unexpected response",
                );
            }
            const results = data.results.slice(0, limit).map(formatDocument);
            return {
                query: query ?? null,
                agency: agency ?? null,
                document_type: document_type ?? null,
                start_date: start_date ?? null,
                end_date: end_date ?? null,
                order,
                total:
                    typeof data.count === "number"
                        ? data.count
                        : results.length,
                returned: results.length,
                results,
            };
        },
    ],
];
