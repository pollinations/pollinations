import { z } from "zod";

// NSF's public awards API needs no key. Request one page of awards and keep
// only the fields useful to a research client; full award records can be large.
const API_ROOT = "https://api.nsf.gov/services/v1/awards.json";
const ABSTRACT_LIMIT = 1_500;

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

function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function formatAward(item) {
    const award = item && typeof item === "object" ? item : {};
    const abstract = limitText(award.abstractText, ABSTRACT_LIMIT);
    const firstName = cleanText(award.piFirstName);
    const lastName = cleanText(award.piLastName);
    const investigator =
        [firstName, lastName].filter(Boolean).join(" ") ||
        cleanText(award.pdPIName) ||
        null;
    const id = cleanText(award.id) || null;
    return {
        id,
        title: cleanText(award.title) || null,
        awardee: cleanText(award.awardeeName) || null,
        principal_investigator: investigator,
        start_date: cleanText(award.startDate) || null,
        end_date: cleanText(award.endDate) || null,
        funds_obligated: numberOrNull(award.fundsObligatedAmt),
        estimated_total: numberOrNull(award.estimatedTotalAmt),
        program: cleanText(award.fundProgramName) || null,
        active:
            award.activeAwd === "true"
                ? true
                : award.activeAwd === "false"
                  ? false
                  : null,
        city: cleanText(award.awardeeCity) || null,
        state: cleanText(award.awardeeStateCode) || null,
        country: cleanText(award.awardeeCountryCode) || null,
        abstract: abstract.text || null,
        abstract_truncated: abstract.truncated,
        url: id
            ? `https://www.nsf.gov/awardsearch/showAward?AWD_ID=${encodeURIComponent(id)}`
            : null,
    };
}

export const nsfAwardsTools = [
    [
        "nsf_awards",
        "Search National Science Foundation awards by keyword. Returns compact award metadata, funding amounts, investigators, institutions, programs, abstracts (capped at 1,500 characters) and award-page links. No API key is needed; the API reports a capped total for very broad queries.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe("Award keyword or research topic"),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .default(10)
                .describe("Maximum number of awards (1-20, default 10)"),
        },
        async ({ query, limit }, fetchJson) => {
            const params = new URLSearchParams({
                keyword: query,
                rpp: String(limit),
                offset: "0",
            });
            const data = await fetchJson(`${API_ROOT}?${params}`);
            const response = data?.response;
            if (!response || !Array.isArray(response.award)) {
                throw new Error("NSF returned an unexpected response");
            }
            const awards = response.award.slice(0, limit).map(formatAward);
            return {
                query,
                total:
                    typeof response.metadata?.totalCount === "number"
                        ? response.metadata.totalCount
                        : awards.length,
                returned: awards.length,
                awards,
            };
        },
    ],
];
