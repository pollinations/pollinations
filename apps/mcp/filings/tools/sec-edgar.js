// SEC EDGAR public data (data.sec.gov, www.sec.gov, efts.sec.gov). SEC fair
// access requires a declared User-Agent and at most 10 requests a second; no
// API key is needed and no caller credential is ever forwarded upstream. The
// daily ticker list is large and shared by every tool that resolves a ticker,
// so it is cached in the isolate for an hour; everything else is per-company.
import * as z from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

const USER_AGENT =
    "Pollinations-Filings/0.1 (+https://pollinations.ai; hello@pollinations.ai)";
const TICKERS_URL = "https://www.sec.gov/files/company_tickers_exchange.json";
const MAX_BYTES = 8 * 1024 * 1024;
const TICKERS_TTL_MS = 60 * 60 * 1000;

async function secJson(url) {
    const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
        redirect: "follow",
    });
    try {
        if (response.status === 404) return null;
        if (response.status === 429)
            throw new Error(
                "SEC rate limited the request (HTTP 429); try again shortly.",
            );
        if (!response.ok)
            throw new Error(`SEC answered HTTP ${response.status}.`);
        return JSON.parse(
            await readResponseText(
                response,
                MAX_BYTES,
                () =>
                    new Error("SEC response exceeds 8 MiB; narrow the query."),
            ),
        );
    } finally {
        await response.body?.cancel();
    }
}

let tickersCache = null;

/** Every SEC-listed company as {cik, name, ticker, exchange}, cached hourly. */
async function tickers() {
    if (tickersCache && Date.now() - tickersCache.at < TICKERS_TTL_MS)
        return tickersCache.rows;
    const data = await secJson(TICKERS_URL);
    if (!data || !Array.isArray(data.data))
        throw new Error("SEC answered with an unexpected ticker list.");
    const rows = data.data.map(([cik, name, ticker, exchange]) => ({
        cik: String(cik).padStart(10, "0"),
        name,
        ticker,
        exchange: exchange || null,
    }));
    tickersCache = { at: Date.now(), rows };
    return rows;
}

const padCik = (cik) => String(cik).padStart(10, "0");

/** The 10-digit CIK for exactly one of a cik or ticker argument. */
async function resolveCik({ cik, ticker }) {
    if ((cik === undefined) === (ticker === undefined))
        throw new Error("Give exactly one of cik or ticker.");
    if (cik !== undefined) return padCik(cik);
    const wanted = ticker.toUpperCase();
    const match = (await tickers()).find((row) => row.ticker === wanted);
    if (!match)
        throw new Error(
            `No SEC company with ticker "${ticker}". Use company_search to find its CIK.`,
        );
    return match.cik;
}

function archiveUrl(cik, accession, document) {
    if (!accession || !document) return null;
    const file = document.split("/").pop();
    return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${file}`;
}

const dayMs = (day) => {
    const ms = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day)
        ? ms
        : NaN;
};

const isoDay = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
    .refine((day) => !Number.isNaN(dayMs(day)), "Not a real calendar date.")
    .describe("Calendar day, YYYY-MM-DD");

const companyRef = {
    cik: z
        .string()
        .regex(/^\d{1,10}$/, "CIK is 1-10 digits, for example 0000320193.")
        .describe("SEC CIK, 1-10 digits. Give exactly one of cik or ticker.")
        .optional(),
    ticker: z
        .string()
        .regex(
            /^[A-Za-z0-9.-]{1,12}$/,
            'Use a ticker such as "AAPL" or "BRK-B".',
        )
        .describe(
            "Exchange ticker such as AAPL. Give exactly one of cik or ticker.",
        )
        .optional(),
};

export const secTools = [
    [
        "company_search",
        "Search SEC-listed US companies by ticker or name. An exact ticker match comes first, then name matches. Returns cik (10 digits, for company_filings and company_concept), name, ticker and exchange for each match.",
        z.object({
            query: z
                .string()
                .refine(
                    (value) => value.trim().length > 0,
                    "Query must not be blank.",
                )
                .describe('Ticker or company name, such as "AAPL" or "Apple".'),
            limit: z.number().int().min(1).max(50).default(10),
        }),
        async ({ query, limit }) => {
            const wanted = query.trim().toUpperCase();
            const rows = await tickers();
            const exact = rows.filter((row) => row.ticker === wanted);
            const named = rows.filter(
                (row) =>
                    row.ticker !== wanted &&
                    row.name.toUpperCase().includes(wanted),
            );
            const matches = [...exact, ...named];
            return {
                query: query.trim(),
                total: matches.length,
                companies: matches.slice(0, limit),
            };
        },
    ],
    [
        "company_filings",
        "List a US company's recent SEC filings (the submissions feed, newest first), optionally filtered to form types such as 10-K, 10-Q or 8-K. Give the company by cik or ticker. Returns the company profile (name, tickers, exchanges, SIC, fiscal year end) plus each filing's accession number, form, filing and report dates, primary document and its SEC Archives URL. Older filings beyond the recent feed are not included.",
        z.object({
            ...companyRef,
            forms: z
                .array(
                    z
                        .string()
                        .regex(
                            /^[A-Za-z0-9.-]{1,12}$/,
                            'Use a form type such as "10-K".',
                        ),
                )
                .max(10)
                .describe('Only these form types, e.g. ["10-K", "10-Q"].')
                .optional(),
            limit: z.number().int().min(1).max(50).default(10),
        }),
        async ({ cik, ticker, forms, limit }) => {
            const resolved = await resolveCik({ cik, ticker });
            const data = await secJson(
                `https://data.sec.gov/submissions/CIK${resolved}.json`,
            );
            if (!data)
                throw new Error(`No SEC submissions for CIK ${resolved}.`);
            const recent = data.filings?.recent ?? {};
            const filings = (recent.accessionNumber ?? [])
                .map((accession, i) => ({
                    accession_number: accession,
                    form: recent.form?.[i] ?? null,
                    filed: recent.filingDate?.[i] ?? null,
                    report_date: recent.reportDate?.[i] ?? null,
                    primary_document: recent.primaryDocument?.[i] ?? null,
                    url: archiveUrl(
                        resolved,
                        accession,
                        recent.primaryDocument?.[i],
                    ),
                    is_xbrl:
                        recent.isXBRL?.[i] == null
                            ? null
                            : Boolean(recent.isXBRL[i]),
                    size_bytes: recent.size?.[i] ?? null,
                }))
                .filter((filing) => !forms || forms.includes(filing.form));
            return {
                cik: resolved,
                name: data.name ?? null,
                tickers: data.tickers ?? [],
                exchanges: data.exchanges ?? [],
                entity_type: data.entityType ?? null,
                sic: data.sic ?? null,
                sic_description: data.sicDescription ?? null,
                fiscal_year_end: data.fiscalYearEnd ?? null,
                state_of_incorporation: data.stateOfIncorporation ?? null,
                total_filings: filings.length,
                filings: filings.slice(0, limit),
            };
        },
    ],
    [
        "filing_search",
        'Full-text search across SEC filing documents. query is plain words or a quoted phrase such as "supply chain". Optionally restrict to comma-separated form types and a date range (start_date and end_date together, by filing date). Returns total_hits and the first page (at most 10) with accession number, form, filing date, company, period end, file type and the document\'s SEC Archives URL.',
        z.object({
            query: z
                .string()
                .refine(
                    (value) => value.trim().length > 0,
                    "Query must not be blank.",
                )
                .describe('Words or a quoted phrase, e.g. "supply chain".'),
            forms: z
                .string()
                .regex(
                    /^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$/,
                    'Use comma-separated form types such as "10-K,10-Q".',
                )
                .describe('Comma-separated form types, e.g. "10-K,10-Q".')
                .optional(),
            start_date: isoDay.optional(),
            end_date: isoDay.optional(),
            limit: z.number().int().min(1).max(10).default(10),
        }),
        async ({ query, forms, start_date, end_date, limit }) => {
            if ((start_date === undefined) !== (end_date === undefined))
                throw new Error(
                    "start_date and end_date must be given together.",
                );
            if (start_date !== undefined && dayMs(start_date) > dayMs(end_date))
                throw new Error("start_date must be on or before end_date.");
            const params = new URLSearchParams({ q: query.trim() });
            if (forms) params.set("forms", forms);
            if (start_date) {
                params.set("dateRange", "custom");
                params.set("startdt", start_date);
                params.set("enddt", end_date);
            }
            const data = await secJson(
                `https://efts.sec.gov/LATEST/search-index?${params}`,
            );
            if (!data)
                throw new Error("SEC full-text search answered HTTP 404.");
            const hits = (data.hits?.hits ?? []).slice(0, limit).map((hit) => {
                const source = hit._source ?? {};
                const document = String(hit._id ?? "")
                    .split(":")
                    .slice(1)
                    .join(":");
                const cik = source.ciks?.[0];
                return {
                    accession_number: source.adsh ?? null,
                    form: source.form ?? null,
                    filed: source.file_date ?? null,
                    company: source.display_names?.[0] ?? null,
                    cik: cik ? padCik(cik) : null,
                    period_ending: source.period_ending ?? null,
                    file_type: source.file_type ?? null,
                    document: document || null,
                    url: cik ? archiveUrl(cik, source.adsh, document) : null,
                };
            });
            return {
                query: query.trim(),
                total_hits: data.hits?.total?.value ?? null,
                hits,
            };
        },
    ],
    [
        "company_concept",
        "Read one reported XBRL financial concept for a US company, newest values first: value, period end, fiscal year and period, form and filing date. Give the company by cik or ticker and a concept name such as Assets, Revenues or NetIncomeLoss, optionally with a unit such as USD or shares (defaults to USD when reported, else the first unit). Common concepts are in the us-gaap taxonomy; dei and srt are also accepted.",
        z.object({
            ...companyRef,
            concept: z
                .string()
                .regex(
                    /^[A-Za-z][A-Za-z0-9_]*$/,
                    'Use an XBRL concept name such as "Assets" or "NetIncomeLoss".',
                )
                .describe('XBRL concept name, e.g. "Assets".'),
            taxonomy: z.enum(["us-gaap", "dei", "srt"]).default("us-gaap"),
            unit: z
                .string()
                .regex(/^[A-Za-z0-9_-]{1,30}$/, 'Use a unit such as "USD".')
                .describe('Unit such as "USD" or "shares".')
                .optional(),
            limit: z.number().int().min(1).max(40).default(8),
        }),
        async ({ cik, ticker, concept, taxonomy, unit, limit }) => {
            const resolved = await resolveCik({ cik, ticker });
            const data = await secJson(
                `https://data.sec.gov/api/xbrl/companyconcept/CIK${resolved}/${taxonomy}/${concept}.json`,
            );
            if (!data)
                throw new Error(
                    `No ${taxonomy} concept "${concept}" is reported by the company with CIK ${resolved}.`,
                );
            const units = data.units ?? {};
            const available = Object.keys(units);
            const chosen =
                unit ?? (available.includes("USD") ? "USD" : available[0]);
            const points = units[chosen];
            if (!points)
                throw new Error(
                    `Concept "${concept}" has no ${chosen} values; available units: ${available.join(", ") || "none"}.`,
                );
            const values = [...points]
                .sort((a, b) => String(b.end).localeCompare(String(a.end)))
                .slice(0, limit)
                .map((point) => ({
                    end: point.end,
                    value: point.val,
                    fiscal_year: point.fy ?? null,
                    fiscal_period: point.fp ?? null,
                    form: point.form ?? null,
                    filed: point.filed ?? null,
                    ...(point.frame ? { frame: point.frame } : {}),
                }));
            return {
                cik: resolved,
                entity_name: data.entityName ?? null,
                concept: `${taxonomy}:${concept}`,
                label: data.label ?? null,
                description: data.description ?? null,
                unit: chosen,
                total_values: points.length,
                values,
            };
        },
    ],
];
