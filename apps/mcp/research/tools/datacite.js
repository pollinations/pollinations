import { z } from "zod";
import { fetchJson as defaultFetchJson } from "../fetch.js";
import { stripMarkupTags } from "./markup.js";

const API_ROOT = "https://api.datacite.org/dois";
const DESCRIPTION_LIMIT = 8_000;
// Only a tag-like character after "<" starts markup. Descriptions carry raw
// comparisons such as p<0.05 ... p>0.01, which a broad <[^>]+> would delete.
const DOI_PREFIX = /^https?:\/\/(?:dx\.)?doi\.org\//i;
const DOI_PATTERN = /^10\.\d{4,}(?:\.\d+)*\/[^\s\\?#%]+$/;
// DataCite's resourceTypeGeneral values, as https://api.datacite.org/resource-types lists them.
const RESOURCE_TYPES = (
    "audiovisual award book book-chapter collection computational-notebook " +
    "conference-paper conference-proceeding data-paper dataset dissertation " +
    "event image instrument interactive-resource journal journal-article model " +
    "output-management-plan peer-review physical-object poster preprint " +
    "presentation project report service software sound standard " +
    "study-registration text workflow other"
).split(" ");

function cleanText(val) {
    if (!val) return "";
    return stripMarkupTags(val).replace(/\s+/g, " ").trim();
}

function truncateCodePoints(text, limit) {
    const characters = [...text];
    return characters.length > limit
        ? characters.slice(0, limit).join("")
        : text;
}

function normalizeDoi(input) {
    const doi = input.trim().replace(DOI_PREFIX, "");
    if (!DOI_PATTERN.test(doi) || doi.includes("..")) {
        throw new Error(
            "Invalid DOI. Use a DataCite DOI such as 10.5281/zenodo.1234567 or https://doi.org/10.5281/zenodo.1234567.",
        );
    }
    return doi;
}

function formatCreators(creators) {
    if (!Array.isArray(creators)) return [];
    return creators
        .map((c) => {
            if (!c) return null;
            const fullName = [c.givenName, c.familyName]
                .filter(Boolean)
                .join(" ")
                .trim();
            return fullName || cleanText(c.name) || null;
        })
        .filter(Boolean);
}

function formatPublisher(publisher) {
    if (typeof publisher === "string") return cleanText(publisher) || null;
    if (publisher && typeof publisher === "object") {
        return cleanText(publisher.name) || null;
    }
    return null;
}

function formatTitle(titles) {
    if (!Array.isArray(titles)) return null;
    const entries = titles
        .map((entry) => ({
            text: cleanText(typeof entry === "string" ? entry : entry?.title),
            type: cleanText(
                typeof entry === "object" ? entry?.titleType : "",
            ).toLowerCase(),
        }))
        .filter((entry) => entry.text);
    if (entries.length === 0) return null;
    const main = entries.find(
        (entry) =>
            !entry.type ||
            entry.type === "main title" ||
            entry.type === "maintitle",
    );
    return (main ?? entries[0]).text;
}

function formatSummary(item) {
    const attrs = item?.attributes ?? {};
    const doi = attrs.doi ?? item?.id ?? null;
    return {
        doi,
        title: formatTitle(attrs.titles),
        creators: formatCreators(attrs.creators),
        publisher: formatPublisher(attrs.publisher),
        year: attrs.publicationYear ?? null,
        resourceType:
            attrs.types?.resourceTypeGeneral ??
            attrs.types?.resourceType ??
            null,
        url: attrs.url || (doi ? `https://doi.org/${doi}` : null),
        citationCount: attrs.citationCount ?? null,
    };
}

function formatLicense(rightsList) {
    if (!Array.isArray(rightsList) || rightsList.length === 0) return null;
    const first = rightsList[0];
    return (
        cleanText(first?.rightsIdentifier) ||
        cleanText(first?.rights) ||
        cleanText(first?.rightsUri) ||
        null
    );
}

function formatDescription(descriptions) {
    if (!Array.isArray(descriptions) || descriptions.length === 0) return null;
    const preferred =
        descriptions.find(
            (d) =>
                typeof d?.descriptionType === "string" &&
                d.descriptionType.toLowerCase() === "abstract",
        ) ?? descriptions[0];
    const text = cleanText(preferred?.description);
    return text ? truncateCodePoints(text, DESCRIPTION_LIMIT) : null;
}

function formatSubjects(subjects) {
    if (!Array.isArray(subjects)) return [];
    return subjects
        .map((s) => cleanText(typeof s === "string" ? s : s?.subject))
        .filter(Boolean);
}

function formatDetail(item) {
    const attrs = item?.attributes ?? {};
    return {
        ...formatSummary(item),
        license: formatLicense(attrs.rightsList),
        version: attrs.version ?? null,
        description: formatDescription(attrs.descriptions),
        subjects: formatSubjects(attrs.subjects),
    };
}

export const dataciteTools = [
    [
        "datacite_search",
        "Search DataCite for research outputs such as datasets, software, articles, dissertations and reports by keyword.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe("Search query (keywords, title, creator, or topic)"),
            resource_type: z
                .enum(RESOURCE_TYPES)
                .optional()
                .describe(
                    "Optional DataCite resource type filter, such as dataset, software, journal-article, dissertation or image",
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
        },
        async (
            { query, resource_type, limit },
            fetchJson = defaultFetchJson,
        ) => {
            const params = new URLSearchParams({
                query,
                "page[size]": String(limit),
            });
            if (resource_type) {
                params.set("resource-type-id", resource_type);
            }
            let data = await fetchJson(`${API_ROOT}?${params}`);
            // DataCite reads "Data from: soil" as a search of a field named
            // "from" and finds nothing. Search again with the colon as text.
            const literal = query.replace(/(?<!\\):(?=\s)/g, "\\:");
            if (data?.meta?.total === 0 && literal !== query) {
                params.set("query", literal);
                data = await fetchJson(`${API_ROOT}?${params}`);
            }
            const items = Array.isArray(data?.data) ? data.data : [];
            return {
                query,
                total: data?.meta?.total ?? 0,
                results: items.map(formatSummary),
            };
        },
    ],
    [
        "datacite_doi",
        "Retrieve full DataCite metadata for a dataset, software package, or research object by DOI.",
        {
            doi: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe(
                    "DataCite DOI (e.g. '10.5281/zenodo.1234567' or 'https://doi.org/10.5281/zenodo.1234567')",
                ),
        },
        async ({ doi }, fetchJson = defaultFetchJson) => {
            const normalized = normalizeDoi(doi);
            const data = await fetchJson(
                `${API_ROOT}/${encodeURIComponent(normalized)}`,
            );
            return formatDetail(data?.data);
        },
    ],
];
