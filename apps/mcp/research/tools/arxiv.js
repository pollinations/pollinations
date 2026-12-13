import { z } from "zod";
import { fetchText } from "../fetch.js";
import { decodeEntities } from "./europe-pmc.js";

// arXiv's public API is keyless and asks for at most one request every three
// seconds, so each tool call makes exactly one upstream request.
const API = "https://export.arxiv.org/api/query";
const ID = /^(?:\d{4}\.\d{4,5}|[A-Za-z][A-Za-z0-9.-]*\/\d{7})(?:v\d+)?$/;
const SORTS = {
    relevance: "relevance",
    submitted: "submittedDate",
    updated: "lastUpdatedDate",
};

const text = (xml, tag) => {
    const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
    return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim() : null;
};

function categories(entry) {
    let primary = null;
    const terms = [];
    // The documented primary category declares its namespace before term.
    const tags =
        /<(arxiv:primary_category|category)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>/g;
    const attributes = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    for (const [, name, raw] of entry.matchAll(tags)) {
        for (const [, key, double, single] of raw.matchAll(attributes)) {
            if (key !== "term") continue;
            const term = decodeEntities(double ?? single);
            if (name === "arxiv:primary_category") primary ??= term;
            else terms.push(term);
            break;
        }
    }
    return { primary_category: primary, categories: terms };
}

function parse(xml) {
    const papers = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(
        ([, entry]) => {
            const match = text(entry, "id")?.match(/abs\/(.+?)(?:v(\d+))?$/);
            // arXiv reports a bad query as an entry with an error id.
            if (!match)
                throw new Error(
                    `arXiv: ${text(entry, "summary") ?? "unrecognised entry"}`,
                );
            const [, id, version] = match;
            return {
                id,
                version: version ? Number(version) : null,
                title: text(entry, "title"),
                authors: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map(
                    ([, name]) => decodeEntities(name).trim(),
                ),
                published: text(entry, "published"),
                updated: text(entry, "updated"),
                ...categories(entry),
                abstract: text(entry, "summary"),
                comment: text(entry, "arxiv:comment"),
                journal_ref: text(entry, "arxiv:journal_ref"),
                doi: text(entry, "arxiv:doi"),
                url: `https://arxiv.org/abs/${id}`,
                pdf_url: `https://arxiv.org/pdf/${id}`,
            };
        },
    );
    return { total: Number(text(xml, "opensearch:totalResults") ?? 0), papers };
}

const query = async (params) =>
    parse(
        await fetchText(
            `${API}?${new URLSearchParams(params)}`,
            "application/atom+xml",
        ),
    );

export const arxivTools = [
    [
        "arxiv_search",
        'Search arXiv preprints in physics, mathematics, computer science, biology, finance and statistics. Returns titles, authors, dates, categories and abstracts. Plain words match any field, so quote exact phrases with a field prefix, for example ti:"attention is all you need", ti:transformer AND cat:cs.CL or au:Hinton.',
        {
            query: z.string().trim().min(1).max(500),
            limit: z.number().int().min(1).max(50).default(10),
            sort: z
                .enum(["relevance", "submitted", "updated"])
                .default("relevance")
                .describe(
                    "Order by relevance, newest submission or newest update.",
                ),
        },
        async ({ query: q, limit, sort }) => {
            const { total, papers } = await query({
                search_query: q,
                max_results: limit,
                sortBy: SORTS[sort],
                sortOrder: "descending",
            });
            return { query: q, total, papers };
        },
    ],
    [
        "arxiv_paper",
        "Read one arXiv paper by ID: title, authors, abstract, categories, comment, journal reference and DOI. Omit the version to get the latest.",
        {
            id: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .describe(
                    "arXiv ID, for example 1706.03762, 1706.03762v5 or hep-th/9901001.",
                ),
        },
        async ({ id }) => {
            const clean = id.replace(/^arxiv:/i, "");
            if (!ID.test(clean))
                throw new Error(
                    "Use an arXiv ID such as 1706.03762, 1706.03762v5 or hep-th/9901001.",
                );
            const [paper] = (await query({ id_list: clean })).papers;
            if (!paper) throw new Error(`No arXiv paper found for ${clean}.`);
            // An explicit version must link to that revision, not the latest.
            if (/v\d+$/.test(clean) && paper.version !== null) {
                const versionedId = `${paper.id}v${paper.version}`;
                return {
                    ...paper,
                    url: `https://arxiv.org/abs/${versionedId}`,
                    pdf_url: `https://arxiv.org/pdf/${versionedId}`,
                };
            }
            return paper;
        },
    ],
];
