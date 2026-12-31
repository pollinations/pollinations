import { z } from "zod";
import { stripMarkupTags } from "./markup.js";

// bioRxiv and medRxiv share this API and the 10.1101 DOI prefix.
const API_ROOT = "https://api.biorxiv.org/details";
const DOI_PREFIX = /^https?:\/\/(?:dx\.)?doi\.org\//i;
const DOI_PATTERN = /^10\.1101\/[A-Za-z0-9][A-Za-z0-9._()\-;]*$/;
const AUTHORS_LIMIT = 20;
const VERSIONS_LIMIT = 20;
const TITLE_LIMIT = 500;
const INSTITUTION_LIMIT = 500;
const ABSTRACT_LIMIT = 2_000;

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

function normalizeDoi(input) {
    const trimmed = input.trim();
    const doi = DOI_PREFIX.test(trimmed)
        ? trimmed.replace(DOI_PREFIX, "").split(/[?#]/, 1)[0]
        : trimmed;
    if (!DOI_PATTERN.test(doi) || doi.includes("..")) {
        throw new Error(
            "Invalid bioRxiv/medRxiv DOI. Use a 10.1101/... DOI or https://doi.org/10.1101/... URL.",
        );
    }
    return doi;
}

function encodeDoi(doi) {
    // Keep the DOI's slash as a path separator; the API expects an unencoded slash.
    return doi.split("/").map(encodeURIComponent).join("/");
}

function parseAuthors(value) {
    const text = cleanText(value);
    const all = text
        ? text
              .split(";")
              .map((name) => cleanText(name))
              .filter(Boolean)
        : [];
    return {
        authors: all.slice(0, AUTHORS_LIMIT),
        authors_total: all.length,
        authors_truncated: all.length > AUTHORS_LIMIT,
    };
}

function versionNumber(version) {
    const number = Number.parseInt(String(version ?? ""), 10);
    return Number.isFinite(number) ? number : 0;
}

function publishedDoi(value) {
    const text = cleanText(value);
    return text && text.toUpperCase() !== "NA" ? text : null;
}

function pageUrl(server, doi, version) {
    const host = server === "medrxiv" ? "www.medrxiv.org" : "www.biorxiv.org";
    return `https://${host}/content/${encodeDoi(doi)}${
        version === null || version === undefined
            ? ""
            : `v${encodeURIComponent(String(version))}`
    }`;
}

function formatVersion(server, doi, record) {
    return {
        version: record.version ?? null,
        date: cleanText(record.date) || null,
        type: cleanText(record.type) || null,
        license: cleanText(record.license) || null,
        category: cleanText(record.category) || null,
        published_doi: publishedDoi(record.published),
        url: pageUrl(server, doi, record.version),
    };
}

export const preprintTools = [
    [
        "preprint_lookup",
        "Look up a bioRxiv or medRxiv preprint by DOI. Returns the latest version's title, authors (capped at 20), corresponding author and institution, category, type, license, journal DOI, page URL, abstract (capped at 2,000 characters) and version history (up to 20 versions). bioRxiv and medRxiv share the 10.1101 DOI prefix, so specify the server; no API key is needed and a lookup makes one request.",
        {
            server: z
                .enum(["biorxiv", "medrxiv"])
                .describe("Preprint server: biorxiv or medrxiv"),
            doi: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe(
                    "Bare 10.1101/... DOI or https://doi.org/10.1101/... URL",
                ),
        },
        async ({ server, doi }, fetchJson) => {
            const normalizedDoi = normalizeDoi(doi);
            const url = `${API_ROOT}/${server}/${encodeDoi(normalizedDoi)}/na/json`;
            const data = await fetchJson(url);
            if (!data || !Array.isArray(data.collection)) {
                throw new Error("bioRxiv API returned an unexpected response");
            }
            const records = data.collection.filter(
                (record) => record && typeof record === "object",
            );
            if (records.length === 0) {
                throw new Error(
                    `No ${server} preprint found for DOI ${normalizedDoi}`,
                );
            }
            records.sort(
                (a, b) => versionNumber(a.version) - versionNumber(b.version),
            );
            const latest = records[records.length - 1];
            const recordDoi = cleanText(latest.doi) || normalizedDoi;
            const authors = parseAuthors(latest.authors);
            const title = limitText(latest.title, TITLE_LIMIT);
            const institution = limitText(
                latest.author_corresponding_institution,
                INSTITUTION_LIMIT,
            );
            const abstract = limitText(latest.abstract, ABSTRACT_LIMIT);
            return {
                server,
                doi: recordDoi,
                versions_total: records.length,
                title: title.text || null,
                title_truncated: title.truncated,
                ...authors,
                corresponding_author:
                    cleanText(latest.author_corresponding) || null,
                corresponding_institution: institution.text || null,
                corresponding_institution_truncated: institution.truncated,
                category: cleanText(latest.category) || null,
                type: cleanText(latest.type) || null,
                license: cleanText(latest.license) || null,
                date: cleanText(latest.date) || null,
                version: latest.version ?? null,
                published_doi: publishedDoi(latest.published),
                url: pageUrl(server, recordDoi, latest.version),
                abstract: abstract.text || null,
                abstract_truncated: abstract.truncated,
                versions: [...records]
                    .reverse()
                    .slice(0, VERSIONS_LIMIT)
                    .map((record) => formatVersion(server, recordDoi, record)),
                versions_truncated: records.length > VERSIONS_LIMIT,
            };
        },
    ],
];
