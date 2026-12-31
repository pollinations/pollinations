import { z } from "zod";

// Internet Archive's public advanced-search endpoint returns item metadata,
// not full text. No key is needed; ask only for the fields used in the result.
const API_ROOT = "https://archive.org/advancedsearch.php";
const FIELDS = ["identifier", "title", "creator", "date", "mediatype"];
const TITLE_LIMIT = 500;

function cleanText(value) {
    if (typeof value !== "string") return "";
    return value.replace(/\s+/g, " ").trim();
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

function firstText(value) {
    if (Array.isArray(value)) return cleanText(value[0]);
    return cleanText(value);
}

function creators(value) {
    if (!Array.isArray(value)) {
        return cleanText(value) ? [cleanText(value)] : [];
    }
    return [...new Set(value.map(cleanText).filter(Boolean))].slice(0, 20);
}

function formatItem(item) {
    const doc = item && typeof item === "object" ? item : {};
    const identifier = firstText(doc.identifier);
    const titleValue = Array.isArray(doc.title)
        ? doc.title.map(cleanText).filter(Boolean).join(" / ")
        : doc.title;
    const title = limitText(titleValue, TITLE_LIMIT);
    return {
        identifier: identifier || null,
        title: title.text || null,
        title_truncated: title.truncated,
        creators: creators(doc.creator),
        date: firstText(doc.date) || null,
        mediatype: firstText(doc.mediatype) || null,
        url: identifier
            ? `https://archive.org/details/${encodeURIComponent(identifier)}`
            : null,
    };
}

export const archiveTools = [
    [
        "internet_archive_search",
        "Search Internet Archive item metadata by keyword. Returns item identifiers, titles, creators, dates, media types and archive.org item links. No API key is needed; this searches catalog metadata, not the full contents of every item.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe("Keywords or phrase to search for"),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .default(10)
                .describe("Maximum number of items (1-20, default 10)"),
        },
        async ({ query, limit }, fetchJson) => {
            const params = new URLSearchParams({
                q: query,
                rows: String(limit),
                page: "1",
                output: "json",
            });
            for (const field of FIELDS) params.append("fl[]", field);
            const data = await fetchJson(`${API_ROOT}?${params}`);
            const response = data?.response;
            if (!response || !Array.isArray(response.docs)) {
                throw new Error(
                    "Internet Archive returned an unexpected response",
                );
            }
            const results = response.docs.slice(0, limit).map(formatItem);
            return {
                query,
                total:
                    typeof response.numFound === "number"
                        ? response.numFound
                        : results.length,
                returned: results.length,
                results,
            };
        },
    ],
];
