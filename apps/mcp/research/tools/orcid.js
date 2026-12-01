import { z } from "zod";
import { fetchJson as defaultFetchJson } from "../fetch.js";

const API_ROOT = "https://pub.orcid.org/v3.0";
const ORCID_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;

function hasValidOrcidChecksum(orcid) {
    const digits = orcid.replace(/-/g, "");
    let total = 0;
    for (let i = 0; i < 15; i++) {
        total = (total + Number(digits[i])) * 2;
    }
    const remainder = total % 11;
    const result = (12 - remainder) % 11;
    const expected = result === 10 ? "X" : String(result);
    return digits[15] === expected;
}

function normalizeOrcid(input) {
    const normalized = input
        .trim()
        .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, "")
        .replace(/\/+$/, "")
        .toUpperCase();
    if (!ORCID_RE.test(normalized)) {
        throw new Error(
            "Invalid ORCID iD format. Use XXXX-XXXX-XXXX-XXX[X] (e.g. 0000-0002-1825-0097).",
        );
    }
    if (!hasValidOrcidChecksum(normalized)) {
        throw new Error(`Invalid ORCID iD checksum for ${normalized}.`);
    }
    return normalized;
}

function formatName(nameObj) {
    if (!nameObj) return null;
    const credit = nameObj["credit-name"]?.value?.trim();
    if (credit) return credit;
    const parts = [
        nameObj["given-names"]?.value?.trim(),
        nameObj["family-name"]?.value?.trim(),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" ") : null;
}

function formatAffiliations(employments) {
    const groups = employments?.["affiliation-group"] ?? [];
    return groups
        .map((group) => group?.summaries?.[0]?.["employment-summary"])
        .filter(Boolean)
        .map((summary) => ({
            organization: summary.organization?.name?.trim() || null,
            role: summary["role-title"]?.trim() || null,
            department: summary["department-name"]?.trim() || null,
            startYear: summary["start-date"]?.year?.value ?? null,
            endYear: summary["end-date"]?.year?.value ?? null,
        }))
        .filter((a) => a.organization || a.role);
}

function extractDoi(group, summary) {
    const ids = [
        ...(summary?.["external-ids"]?.["external-id"] ?? []),
        ...(group?.["external-ids"]?.["external-id"] ?? []),
    ];
    const doiEntry = ids.find(
        (id) => id?.["external-id-type"]?.toLowerCase() === "doi",
    );
    return doiEntry?.["external-id-value"]?.trim() || null;
}

function formatWork(group) {
    const summary = group?.["work-summary"]?.[0];
    if (!summary) return null;
    return {
        title: summary.title?.title?.value?.trim() || null,
        type: summary.type ?? null,
        year: summary["publication-date"]?.year?.value ?? null,
        journal: summary["journal-title"]?.value?.trim() || null,
        doi: extractDoi(group, summary),
    };
}

export const orcidTools = [
    [
        "orcid_lookup",
        "Look up a researcher's public ORCID profile by ORCID iD, returning name, biography, keywords, URLs, employment affiliations, and published works.",
        {
            orcid: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .describe(
                    "ORCID iD (e.g. '0000-0002-1825-0097' or 'https://orcid.org/0000-0002-1825-0097')",
                ),
            works_limit: z
                .number()
                .int()
                .min(0)
                .max(25)
                .default(10)
                .describe(
                    "Maximum number of works to return (0-25, default 10)",
                ),
        },
        async ({ orcid, works_limit }, fetchJson = defaultFetchJson) => {
            const normalized = normalizeOrcid(orcid);
            const data = await fetchJson(`${API_ROOT}/${normalized}/record`);

            const person = data?.person ?? {};
            const activities = data?.["activities-summary"] ?? {};
            const workGroups = activities?.works?.group ?? [];

            const keywords = (person.keywords?.keyword ?? [])
                .map((k) => k?.content?.trim())
                .filter(Boolean);

            const urls = (person["researcher-urls"]?.["researcher-url"] ?? [])
                .map((u) => ({
                    name: u?.["url-name"]?.trim() || null,
                    url: u?.url?.value?.trim() || null,
                }))
                .filter((u) => u.url);

            const works =
                works_limit === 0
                    ? []
                    : workGroups
                          .slice(0, works_limit)
                          .map(formatWork)
                          .filter(Boolean);

            return {
                orcid: normalized,
                url: `https://orcid.org/${normalized}`,
                name: formatName(person.name),
                biography: person.biography?.content?.trim() || null,
                keywords,
                urls,
                affiliations: formatAffiliations(activities.employments),
                totalWorks: workGroups.length,
                works,
            };
        },
    ],
];
