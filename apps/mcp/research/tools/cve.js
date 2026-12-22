import { z } from "zod";
import { fetchJson } from "../fetch.js";

// Canonical CVE record from the CVE Program (CVE.org), the source NVD copies from.
// An NVD-based CVE lookup was rejected in #18214: NVD allows only five keyless
// requests per 30 seconds, which one shared server for every user would hit.
// CVE Services answers 25,000 requests per 60 seconds (live RateLimit headers),
// so that objection does not apply here.

function isNA(value) {
    return !value || /^n\/a$/i.test(String(value).trim());
}

function cleanList(items) {
    return Array.isArray(items)
        ? items.map((x) => String(x).trim()).filter(Boolean)
        : [];
}

function englishText(items) {
    if (!Array.isArray(items)) return null;
    const pick =
        items.find(
            (d) =>
                d?.lang === "en" &&
                typeof d?.value === "string" &&
                d.value.trim(),
        ) ?? items.find((d) => typeof d?.value === "string" && d.value.trim());
    return pick?.value?.trim() ?? null;
}

function cvssScore(metrics) {
    if (!Array.isArray(metrics)) return null;
    for (const entry of metrics) {
        for (const key of ["cvssV4_0", "cvssV3_1", "cvssV3_0", "cvssV2_0"]) {
            const score = entry?.[key];
            if (score && typeof score === "object")
                return {
                    version: score.version ?? null,
                    baseScore: score.baseScore ?? null,
                    baseSeverity: score.baseSeverity ?? null,
                    vectorString: score.vectorString ?? null,
                };
        }
    }
    return null;
}

function cweList(problemTypes) {
    if (!Array.isArray(problemTypes)) return [];
    const out = [];
    for (const type of problemTypes) {
        for (const d of Array.isArray(type?.descriptions)
            ? type.descriptions
            : []) {
            const description =
                typeof d?.description === "string" ? d.description.trim() : "";
            if (!description || isNA(description)) continue;
            out.push({ id: d.cweId ?? null, description });
        }
    }
    return out;
}

function affectedList(affected) {
    if (!Array.isArray(affected)) return [];
    return affected
        .filter(
            (a) =>
                a &&
                typeof a === "object" &&
                !(isNA(a.vendor) && isNA(a.product)),
        )
        .slice(0, 10)
        .map((a) => ({
            vendor: a.vendor ?? null,
            product: a.product ?? null,
            defaultStatus: a.defaultStatus ?? null,
            versions: (Array.isArray(a.versions) ? a.versions : [])
                .slice(0, 10)
                .map((v) => ({
                    version: v.version ?? null,
                    status: v.status ?? null,
                    lessThan: v.lessThan ?? null,
                    lessThanOrEqual: v.lessThanOrEqual ?? null,
                    versionType: v.versionType ?? null,
                })),
        }));
}

export const cveTools = [
    [
        "cve_record",
        "Look up the canonical CVE record for one CVE ID from the CVE Program (CVE.org): title, description, affected vendor/product/version ranges, CWE types, references and publication dates, plus the CNA's CVSS score when the CNA published one. No key needed.",
        {
            cve: z.string().trim().min(1).max(30),
        },
        async ({ cve }) => {
            const id = cve.trim().toUpperCase();
            if (!/^CVE-\d{4}-\d{4,}$/.test(id))
                throw new Error("Use a CVE ID like CVE-2021-44228");
            let data;
            try {
                data = await fetchJson(
                    `https://cveawg.mitre.org/api/cve/${id}`,
                );
            } catch (error) {
                if (/HTTP 404/.test(error.message))
                    throw new Error(`CVE record ${id} not found`);
                throw error;
            }
            const meta = data?.cveMetadata;
            const cna = data?.containers?.cna;
            if (!meta || !cna || typeof cna !== "object")
                throw new Error("Unexpected CVE Services response");
            const description = englishText(cna.descriptions);
            const descriptionTruncated =
                description !== null && description.length > 2000;
            return {
                cve: meta.cveId ?? id,
                state: meta.state ?? null,
                title: cna.title?.trim() || null,
                description: descriptionTruncated
                    ? description.slice(0, 2000)
                    : description,
                descriptionTruncated,
                assigner: meta.assignerShortName ?? null,
                datePublished: meta.datePublished ?? null,
                dateReserved: meta.dateReserved ?? null,
                dateUpdated: meta.dateUpdated ?? null,
                cvss: cvssScore(cna.metrics),
                cwes: cweList(cna.problemTypes),
                affected: affectedList(cna.affected),
                references: (Array.isArray(cna.references)
                    ? cna.references
                    : []
                )
                    .filter((r) => typeof r?.url === "string" && r.url.trim())
                    .slice(0, 20)
                    .map((r) => ({
                        url: r.url,
                        name: r.name ?? null,
                        tags: cleanList(r.tags),
                    })),
                url: `https://www.cve.org/CVERecord?id=${meta.cveId ?? id}`,
            };
        },
    ],
];
