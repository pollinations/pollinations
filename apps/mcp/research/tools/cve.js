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
    if (!Array.isArray(affected))
        return { items: [], total: 0, truncated: false };
    // Some records name the product only by packageName/collectionURL
    // (CVE-2024-3094's xz entry has no vendor or product), so those
    // entries are kept too; only fully unnamed placeholders are dropped.
    const usable = affected.filter(
        (a) =>
            a &&
            typeof a === "object" &&
            !(
                isNA(a.vendor) &&
                isNA(a.product) &&
                isNA(a.packageName) &&
                isNA(a.collectionURL)
            ),
    );
    return {
        total: usable.length,
        truncated: usable.length > 10,
        items: usable.slice(0, 10).map((a) => {
            const versions = Array.isArray(a.versions) ? a.versions : [];
            const platforms = cleanList(a.platforms).filter((p) => !isNA(p));
            return {
                vendor: a.vendor ?? null,
                product: a.product ?? null,
                ...(!isNA(a.packageName)
                    ? { packageName: String(a.packageName).trim() }
                    : {}),
                ...(!isNA(a.collectionURL)
                    ? { collectionURL: String(a.collectionURL).trim() }
                    : {}),
                ...(platforms.length ? { platforms } : {}),
                defaultStatus: a.defaultStatus ?? null,
                versionsTotal: versions.length,
                versionsTruncated: versions.length > 10,
                versions: versions.slice(0, 10).map((v) => {
                    const changes = Array.isArray(v.changes) ? v.changes : [];
                    return {
                        version: v.version ?? null,
                        status: v.status ?? null,
                        lessThan: v.lessThan ?? null,
                        lessThanOrEqual: v.lessThanOrEqual ?? null,
                        versionType: v.versionType ?? null,
                        changesTotal: changes.length,
                        changesTruncated: changes.length > 10,
                        changes: changes.slice(0, 10).map((c) => ({
                            at: c.at ?? null,
                            status: c.status ?? null,
                        })),
                    };
                }),
            };
        }),
    };
}

export const cveTools = [
    [
        "cve_record",
        "Look up the canonical CVE record for one CVE ID from the CVE Program (CVE.org): title, description, affected vendor/product/package and version ranges, CWE types, references and publication dates, plus the CNA's CVSS score when the CNA published one. affectedByOthers lists products added by other publishers such as CISA or Siemens; CWE types, references and CVSS come from the CNA only. No key needed.",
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
            const affected = affectedList(cna.affected);
            // Other publishers (ADP containers) can add products the CNA lacks:
            // CVE-2023-44487's CNA names none, CISA and Siemens name eight.
            const adp = data.containers.adp;
            const affectedByOthers = (Array.isArray(adp) ? adp : [])
                .map((entry) => ({
                    publisher: entry?.providerMetadata?.shortName ?? null,
                    ...affectedList(entry?.affected),
                }))
                .filter((entry) => entry.total > 0);
            const references = (
                Array.isArray(cna.references) ? cna.references : []
            ).filter((r) => typeof r?.url === "string" && r.url.trim());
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
                affected: affected.items,
                affectedTotal: affected.total,
                affectedTruncated: affected.truncated,
                affectedByOthers,
                referencesTotal: references.length,
                referencesTruncated: references.length > 20,
                references: references.slice(0, 20).map((r) => ({
                    url: r.url,
                    name: r.name ?? null,
                    tags: cleanList(r.tags),
                })),
                url: `https://www.cve.org/CVERecord?id=${meta.cveId ?? id}`,
            };
        },
    ],
];
