import { z } from "zod";

// Wikimedia edition codes are 2-12 letter language tags with optional
// hyphen-separated variants; `mul` is Wikisource's multilingual edition.
const language = z
    .string()
    .regex(/^[a-z]{2,12}(?:-[a-z0-9]{1,12})*$/)
    .default("en")
    .describe("Wikisource edition, e.g. en, fr, de, zh-min-nan or mul.");
const title = z.string().trim().min(1).max(300);
const TEXT_LIMIT = 20_000;

function pageUrl(language, title) {
    return `https://${language}.wikisource.org/wiki/${encodeURIComponent(
        title.replace(/ /g, "_"),
    )}`;
}

export const wikisourceTools = [
    [
        "wikisource_search",
        "Search Wikisource, the free library of public-domain and openly licensed texts, by full text. Returns page titles, snippets (HTML markup), page IDs, word counts, byte sizes, last-touch timestamps and source URLs. Cite the source URL; each page carries its own licence.",
        {
            query: title,
            language,
            limit: z.number().int().min(1).max(10).default(5),
        },
        async ({ query, language, limit }, fetchJson) => {
            const params = new URLSearchParams({
                action: "query",
                list: "search",
                srsearch: query,
                srnamespace: "0",
                srlimit: String(limit),
                srprop: "snippet|wordcount|size|timestamp",
                format: "json",
                formatversion: "2",
            });
            const data = await fetchJson(
                `https://${language}.wikisource.org/w/api.php?${params}`,
            );
            if (data.error) throw new Error(data.error.info);
            const search = data?.query?.search;
            if (!Array.isArray(search))
                throw new Error("Wikisource returned no search results list.");
            const total = Number(data.query.searchinfo?.totalhits);
            return {
                query,
                language,
                total: Number.isFinite(total) ? total : search.length,
                results: search.slice(0, limit).map((page) => ({
                    pageId: page.pageid ?? null,
                    title: page.title,
                    snippet: page.snippet ?? "",
                    wordCount: page.wordcount ?? null,
                    size: page.size ?? null,
                    timestamp: page.timestamp ?? null,
                    url: pageUrl(language, page.title),
                })),
            };
        },
    ],
    [
        "wikisource_page",
        "Read the plain text of a Wikisource page by title (at most 20000 characters). Returns the page ID, title, text, a truncated flag and the source URL. Cite the source URL; each page carries its own licence.",
        {
            title: title.regex(/^[^|]+$/),
            language,
        },
        async ({ title, language }, fetchJson) => {
            const params = new URLSearchParams({
                action: "query",
                prop: "extracts",
                explaintext: "1",
                redirects: "1",
                titles: title,
                format: "json",
                formatversion: "2",
            });
            const data = await fetchJson(
                `https://${language}.wikisource.org/w/api.php?${params}`,
            );
            if (data.error) throw new Error(data.error.info);
            const page = data?.query?.pages?.[0];
            if (!page)
                throw new Error(`Wikisource returned no page for: ${title}`);
            if (page.invalid)
                throw new Error(`Invalid Wikisource page title: ${title}`);
            if (page.missing)
                throw new Error(`Wikisource page not found: ${title}`);
            const extract = page.extract ?? "";
            const characters = [...extract];
            return {
                pageId: page.pageid ?? null,
                title: page.title,
                text: characters.slice(0, TEXT_LIMIT).join(""),
                truncated: characters.length > TEXT_LIMIT,
                url: pageUrl(language, page.title),
            };
        },
    ],
];
