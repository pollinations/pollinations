import { z } from "zod";
import { fetchJson, fetchText } from "../fetch.js";

// Adapted from Brutus88Ai’s #18865; preserve RFC Editor metadata and text.

const rfcNumber = z.number().int().min(1).max(99999);

function cleanList(items) {
    return Array.isArray(items)
        ? items.map((x) => String(x).trim()).filter(Boolean)
        : [];
}

export function extractSection(text, { section, startLine, maxLines = 120 }) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (section !== undefined) {
        const normalized = section.trim().replace(/\.$/, "");
        const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // Top-level appendices are headed "Appendix A.  Title".
        const headingPattern = new RegExp(
            `^(?:(?:Section|Appendix)\\s+)?${escaped}[.:]?\\s+\\S`,
            "i",
        );
        const topLevelDepth = normalized.split(".").length;
        const findHeading = (rows) =>
            rows.findIndex(
                (line) =>
                    headingPattern.test(line) && !/\.{4,}\s*\d+\s*$/.test(line),
            );
        let headings = lines;
        let matchIndex = findHeading(headings);
        if (matchIndex === -1) {
            // Older RFCs such as 1122 and 2328 indent subsection headings. A
            // blank line before them tells them from a wrapped reference. RFC
            // 822's grammar headings start with (, *, #, ; or [.
            headings = lines.map((line, i) =>
                lines[i - 1]?.trim()
                    ? line
                    : line.replace(
                          /^ +(?=(?:\d+|[A-Z])(?:(?:\.\d+)+\.?|\.)\s+["(*#;[A-Z])/,
                          "",
                      ),
            );
            matchIndex = findHeading(headings);
        }
        if (matchIndex === -1)
            throw new Error(`Section ${normalized} not found in RFC text`);

        let endIndex = Math.min(lines.length, matchIndex + maxLines);
        let truncated = endIndex < lines.length;
        for (let i = matchIndex + 1; i <= endIndex && i < lines.length; i++) {
            // "Appendix B" may lack the period that bare "A.1" headings need.
            const m = headings[i].match(
                /^(?:Appendix\s+([A-Z](?:\.\d+)*)(?=[.:]?\s|$)|((?:\d+|[A-Z](?=\.))(?:\.\d+)*)\.?\s+\S)/,
            );
            if (
                m &&
                !/\.{4,}\s*\d+\s*$/.test(headings[i]) &&
                (m[1] ?? m[2]).split(".").length <= topLevelDepth
            ) {
                endIndex = i;
                truncated = false;
                break;
            }
        }
        return {
            startLine: matchIndex + 1,
            endLine: endIndex,
            totalLines: lines.length,
            truncated,
            content: lines.slice(matchIndex, endIndex).join("\n"),
        };
    }

    const start = Math.max(1, startLine ?? 1);
    if (start > lines.length)
        throw new Error(
            `startLine ${start} exceeds document length (${lines.length} lines)`,
        );
    const end = Math.min(lines.length, start - 1 + maxLines);
    return {
        startLine: start,
        endLine: end,
        totalLines: lines.length,
        truncated: end < lines.length,
        content: lines.slice(start - 1, end).join("\n"),
    };
}

// Datatracker links these fields as API paths: "/api/v1/name/stdlevelname/ps/".
const slug = (path) => path?.split("/").filter(Boolean).at(-1);
const STD_LEVELS = {
    bcp: "Best Current Practice",
    ds: "Draft Standard",
    exp: "Experimental",
    hist: "Historic",
    inf: "Informational",
    ps: "Proposed Standard",
    std: "Internet Standard",
    unkn: "Unknown",
};

export const rfcTools = [
    [
        "rfc_search",
        "Search published IETF RFCs by title using the IETF Datatracker API. Returns up to 25 matching RFC summaries with RFC number, title, abstract, Datatracker modification time and URLs.",
        {
            query: z.string().trim().min(1).max(200),
            limit: z.number().int().min(1).max(25).default(10),
        },
        async ({ query, limit }) => {
            const url = new URL(
                "https://datatracker.ietf.org/api/v1/doc/document/",
            );
            url.search = new URLSearchParams({
                format: "json",
                type: "rfc",
                title__icontains: query,
                limit: String(limit),
            });
            const data = await fetchJson(url);
            if (!Array.isArray(data?.objects))
                throw new Error("Invalid IETF Datatracker search response");
            return {
                totalCount: data.meta?.total_count ?? data.objects.length,
                rfcs: data.objects.slice(0, limit).map((doc) => {
                    const num =
                        doc.rfc_number ??
                        Number.parseInt(
                            String(doc.name ?? "").replace(/^rfc/i, ""),
                            10,
                        );
                    return {
                        rfc: Number.isFinite(num) ? num : doc.name,
                        title: doc.title,
                        abstract: doc.abstract?.trim(),
                        pages: doc.pages,
                        modifiedAt: doc.time,
                        stdLevel:
                            STD_LEVELS[slug(doc.std_level)] ??
                            slug(doc.std_level),
                        stream: slug(doc.stream),
                        url: Number.isFinite(num)
                            ? `https://www.rfc-editor.org/rfc/rfc${num}`
                            : undefined,
                    };
                }),
            };
        },
    ],
    [
        "rfc_metadata",
        "Inspect official RFC Editor metadata for an RFC number, including status, publication date, authors, abstract, obsoletes/obsoleted_by, updates/updated_by and errata URL.",
        {
            rfc: rfcNumber,
        },
        async ({ rfc }) => {
            const data = await fetchJson(
                `https://www.rfc-editor.org/rfc/rfc${rfc}.json`,
            );
            return {
                docId: data.doc_id ?? `RFC${rfc}`,
                rfc,
                title: data.title?.trim(),
                abstract: data.abstract?.trim(),
                status: data.status,
                pubStatus: data.pub_status,
                pubDate: data.pub_date,
                authors: cleanList(data.authors),
                keywords: cleanList(data.keywords),
                obsoletes: cleanList(data.obsoletes),
                obsoletedBy: cleanList(data.obsoleted_by),
                updates: cleanList(data.updates),
                updatedBy: cleanList(data.updated_by),
                seeAlso: cleanList(data.see_also),
                doi: data.doi,
                errataUrl: data.errata_url,
                url: `https://www.rfc-editor.org/rfc/rfc${rfc}`,
            };
        },
    ],
    [
        "rfc_section",
        "Read a specific section heading (such as '3.2' or '4.1.1') or a bounded line range from the canonical plain-text RFC on rfc-editor.org. Returns at most 250 lines per call.",
        {
            rfc: rfcNumber,
            section: z
                .string()
                .trim()
                .regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/)
                .optional()
                .describe("Section number such as '3', '4.1' or 'A.1'"),
            startLine: z.number().int().min(1).max(200000).optional(),
            maxLines: z.number().int().min(1).max(250).default(120),
        },
        async ({ rfc, section, startLine, maxLines }) => {
            const text = await fetchText(
                `https://www.rfc-editor.org/rfc/rfc${rfc}.txt`,
                "text/plain",
                8 * 1024 * 1024,
            );
            return {
                rfc,
                section: section ?? null,
                ...extractSection(text, { section, startLine, maxLines }),
                url: `https://www.rfc-editor.org/rfc/rfc${rfc}.txt`,
            };
        },
    ],
];
