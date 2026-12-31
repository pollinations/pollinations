import { z } from "zod";

// SEC EDGAR full-text search is public and keyless, but the SEC asks for a
// descriptive User-Agent; the shared research fetcher supplies one with a
// contact address. The endpoint returns at most 100 hits per query, so total
// can be a lower bound when relation is "gte".
const API_ROOT = "https://efts.sec.gov/LATEST/search-index";
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FORM_PATTERN = /^[A-Za-z0-9/-]{1,20}$/;
const DESCRIPTION_LIMIT = 500;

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

function isValidDate(value) {
    if (!DATE_PATTERN.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return (
        Number.isFinite(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
}

function filingUrl(cik, accession) {
    if (!cik || !accession) return null;
    const cikPath = String(cik).replace(/^0+(?=\d)/, "");
    const accessionPath = accession.replace(/-/g, "");
    return `https://www.sec.gov/Archives/edgar/data/${cikPath}/${accessionPath}/${accession}-index.htm`;
}

function formatFiling(hit) {
    const source = hit && typeof hit._source === "object" ? hit._source : {};
    const ciks = Array.isArray(source.ciks) ? source.ciks : [];
    const cik = cleanText(ciks[0]) || null;
    const accession = cleanText(source.adsh) || null;
    const displayNames = Array.isArray(source.display_names)
        ? source.display_names.map(cleanText).filter(Boolean)
        : [];
    const description = limitText(source.file_description, DESCRIPTION_LIMIT);
    const locations = Array.isArray(source.biz_locations)
        ? source.biz_locations.map(cleanText).filter(Boolean).slice(0, 10)
        : [];
    const sics = Array.isArray(source.sics)
        ? source.sics.map(cleanText).filter(Boolean).slice(0, 10)
        : [];
    return {
        company: displayNames[0] ?? null,
        cik,
        accession,
        form: cleanText(source.form) || null,
        file_type: cleanText(source.file_type) || null,
        file_date: cleanText(source.file_date) || null,
        period_ending: cleanText(source.period_ending) || null,
        description: description.text || null,
        description_truncated: description.truncated,
        business_locations: locations,
        sics,
        filing_url: filingUrl(cik, accession),
    };
}

export const secFilingsTools = [
    [
        "sec_filings_search",
        "Search SEC EDGAR full-text filing documents (10-K, 10-Q, 8-K and other forms) by keyword. Returns compact filing metadata and a link to the filing index. No API key is needed; results are capped at 20, and SEC returns at most 100 matches per query, so a total marked as a lower bound may be larger.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe("Full-text search terms; quote phrases as needed"),
            form: z
                .string()
                .trim()
                .max(20)
                .regex(
                    FORM_PATTERN,
                    "Use a form type such as 10-K, 10-Q or 8-K",
                )
                .optional()
                .describe("Optional SEC form type, e.g. 10-K"),
            start_date: z
                .string()
                .regex(DATE_PATTERN, "Use YYYY-MM-DD")
                .optional()
                .describe("Earliest filing date (YYYY-MM-DD)"),
            end_date: z
                .string()
                .regex(DATE_PATTERN, "Use YYYY-MM-DD")
                .optional()
                .describe("Latest filing date (YYYY-MM-DD)"),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .default(10)
                .describe("Maximum number of filings (1-20, default 10)"),
        },
        async ({ query, form, start_date, end_date, limit }, fetchJson) => {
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
            if (Boolean(start_date) !== Boolean(end_date)) {
                throw new Error(
                    "Provide both start_date and end_date, or neither",
                );
            }
            const params = new URLSearchParams({ q: query });
            if (form) params.set("forms", form);
            if (start_date && end_date) {
                params.set("dateRange", "custom");
                params.set("startdt", start_date);
                params.set("enddt", end_date);
            }
            const data = await fetchJson(`${API_ROOT}?${params}`);
            const hits = data?.hits;
            if (!hits || !Array.isArray(hits.hits)) {
                throw new Error("SEC EDGAR returned an unexpected response");
            }
            const filings = hits.hits.slice(0, limit).map(formatFiling);
            return {
                query,
                form: form ?? null,
                start_date: start_date ?? null,
                end_date: end_date ?? null,
                total:
                    typeof hits.total?.value === "number"
                        ? hits.total.value
                        : filings.length,
                total_is_lower_bound: hits.total?.relation === "gte",
                returned: filings.length,
                filings,
            };
        },
    ],
];
