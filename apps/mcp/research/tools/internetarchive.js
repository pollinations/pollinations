import { z } from "zod";
import { fetchJson } from "../fetch.js";
import { stripMarkupTags } from "./markup.js";

const SEARCH_URL = "https://archive.org/advancedsearch.php";
const METADATA_ROOT = "https://archive.org/metadata/";
const SEARCH_FIELDS = [
    "identifier",
    "title",
    "creator",
    "year",
    "date",
    "mediatype",
    "downloads",
    "licenseurl",
    "description",
];
const MEDIATYPES = [
    "audio",
    "collection",
    "data",
    "etree",
    "image",
    "movies",
    "software",
    "texts",
    "web",
];
const SORTS = {
    relevance: null,
    downloads: "downloads desc",
    newest: "publicdate desc",
};
const SEARCH_DESCRIPTION_LIMIT = 600;
const ITEM_DESCRIPTION_LIMIT = 6000;
const LIST_LIMIT = 20;
const FILE_LIMIT = 25;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function truncateCodePoints(text, limit) {
    const characters = [...text];
    return characters.length > limit
        ? characters.slice(0, limit).join("")
        : text;
}

function flattenText(value) {
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    if (!Array.isArray(value)) return "";
    return value.map(flattenText).filter(Boolean).join(" ");
}

function clean(value, limit) {
    const text = flattenText(value);
    if (!text) return "";
    return truncateCodePoints(
        stripMarkupTags(text)
            .replace(/\s+/g, " ")
            .replace(/\s+([.,;:!?)\]])/g, "$1")
            .trim(),
        limit,
    );
}

function textList(value, limit, length) {
    const items = Array.isArray(value) ? value : [value];
    return items
        .map((item) => clean(item, length))
        .filter(Boolean)
        .slice(0, limit);
}

function firstLine(value, limit) {
    return textList(value, 1, limit)[0] ?? null;
}

function normalizeUrl(value) {
    const text = clean(value, 500);
    if (!text) return null;
    if (!/^https?:\/\//i.test(text)) return null;
    return text.replace(/^http:/i, "https:");
}

function normalizeIdentifier(value) {
    const identifier = value.trim();
    if (!IDENTIFIER.test(identifier) || identifier.includes(".."))
        throw new Error(
            "Invalid Internet Archive identifier. Use only letters, numbers, dots, dashes and underscores, as shown in archive.org/details/<identifier>.",
        );
    return identifier;
}

function itemUrl(identifier) {
    return `https://archive.org/details/${encodeURIComponent(identifier)}`;
}

function fileUrl(identifier, name) {
    const encoded = name
        .split("/")
        .map((part) => encodeURIComponent(part))
        .join("/");
    return `https://archive.org/download/${encodeURIComponent(identifier)}/${encoded}`;
}

function formatSearchDoc(doc) {
    const identifier = firstLine(doc.identifier, 200);
    const downloads = Number(doc.downloads);
    return {
        identifier,
        title: firstLine(doc.title, 400),
        creators: textList(doc.creator, 5, 120),
        year: doc.year ?? null,
        date: firstLine(doc.date, 40),
        mediatype: firstLine(doc.mediatype, 40),
        downloads: Number.isFinite(downloads) ? downloads : null,
        licenseUrl: normalizeUrl(doc.licenseurl),
        description: clean(doc.description, SEARCH_DESCRIPTION_LIMIT) || null,
        url: identifier ? itemUrl(identifier) : null,
    };
}

function formatFile(identifier, file) {
    const name = clean(file?.name, 300);
    if (!name) return null;
    const size = Number(file.size);
    return {
        name,
        format: clean(file.format, 60) || null,
        size: Number.isFinite(size) ? size : null,
        length: clean(file.length, 40) || null,
        downloadUrl: fileUrl(identifier, name),
    };
}

export const internetArchiveTools = [
    [
        "archive_search",
        "Search the Internet Archive for books, films, audio, software, images, data and saved web collections. Returns item identifiers, titles, creators, year, media type, download counts, licence URLs and archive.org links. Licences vary by item, so check the licence URL before reuse. Supports Internet Archive advanced-search fields such as title:(moon) and subject:(astronomy). Free public metadata; no key needed.",
        {
            query: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .describe(
                    "Search query, for example apollo 11, title:(moon) or subject:(astronomy)",
                ),
            mediatype: z
                .enum(MEDIATYPES)
                .optional()
                .describe("Optional media type filter"),
            sort: z
                .enum(["relevance", "downloads", "newest"])
                .default("relevance")
                .describe("Result order; downloads sorts by most downloaded"),
            limit: z.number().int().min(1).max(20).default(5),
            page: z.number().int().min(1).max(100).default(1),
        },
        async (
            { query, mediatype, sort, limit, page },
            fetchJsonFn = fetchJson,
        ) => {
            const search = new URLSearchParams();
            search.set(
                "q",
                mediatype ? `(${query}) AND mediatype:(${mediatype})` : query,
            );
            for (const field of SEARCH_FIELDS) search.append("fl[]", field);
            search.set("rows", String(limit));
            search.set("page", String(page));
            search.set("output", "json");
            if (SORTS[sort]) search.append("sort[]", SORTS[sort]);
            const payload = await fetchJsonFn(`${SEARCH_URL}?${search}`);
            const response = payload?.response;
            if (!response || !Array.isArray(response.docs)) {
                const reason = clean(payload?.error, 300);
                throw new Error(
                    `Internet Archive rejected the search${reason ? `: ${reason}` : "."}`,
                );
            }
            const docs = response.docs;
            const total = Number(response.numFound);
            return {
                query,
                mediatype: mediatype ?? null,
                sort,
                page,
                total: Number.isFinite(total) ? total : docs.length,
                results: docs.slice(0, limit).map(formatSearchDoc),
            };
        },
    ],
    [
        "archive_item",
        "Get the metadata and a short file list for one Internet Archive item by its identifier from archive.org/details/<identifier>. Returns title, creators, date, media type, collections, subjects, licence URL, description, item size, file formats, lengths, sizes and download links. Licences vary by item; check the licence URL before reuse. Free public metadata; no key needed.",
        {
            identifier: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe(
                    "Internet Archive item identifier, for example Apollo1116mmOnboardFilm",
                ),
        },
        async ({ identifier }, fetchJsonFn = fetchJson) => {
            const id = normalizeIdentifier(identifier);
            const payload = await fetchJsonFn(
                `${METADATA_ROOT}${encodeURIComponent(id)}`,
            );
            const metadata = payload?.metadata;
            if (
                !payload ||
                typeof payload !== "object" ||
                !metadata ||
                typeof metadata !== "object" ||
                Array.isArray(metadata) ||
                (!metadata.identifier && !metadata.title)
            ) {
                throw new Error(
                    `Internet Archive has no item with identifier ${id}.`,
                );
            }
            const files = Array.isArray(payload.files) ? payload.files : [];
            const filesCount = Number(payload.files_count);
            const itemSize = Number(payload.item_size);
            const downloads = Number(metadata.downloads);
            return {
                identifier: firstLine(metadata.identifier, 200) ?? id,
                title: firstLine(metadata.title, 400),
                creators: textList(metadata.creator, 5, 120),
                date: firstLine(metadata.date, 40),
                year: metadata.year ?? null,
                mediatype: firstLine(metadata.mediatype, 40),
                language: firstLine(metadata.language, 80),
                licenseUrl: normalizeUrl(metadata.licenseurl),
                collections: textList(metadata.collection, LIST_LIMIT, 100),
                subjects: textList(metadata.subject, LIST_LIMIT, 100),
                description:
                    clean(metadata.description, ITEM_DESCRIPTION_LIMIT) || null,
                downloads: Number.isFinite(downloads) ? downloads : null,
                url: itemUrl(id),
                filesCount: Number.isFinite(filesCount)
                    ? filesCount
                    : files.length,
                itemSize: Number.isFinite(itemSize) ? itemSize : null,
                files: files
                    .slice(0, FILE_LIMIT)
                    .map((file) => formatFile(id, file))
                    .filter(Boolean),
                filesTruncated: files.length > FILE_LIMIT,
            };
        },
    ],
];
