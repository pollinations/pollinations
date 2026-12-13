// Adapted from Sugamdeol’s #17825.
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { getText } from "../fetch.js";

const array = (value) =>
    value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value) => (typeof value === "string" ? value : value?.["#text"]);
// An empty element such as <description/> must not hide a later candidate.
const firstText = (...values) =>
    values
        .flatMap(array)
        .map(text)
        .find((value) => value?.trim());
// Keep inline Atom XHTML in document order: escape its child markup so the
// parser returns it as one text value instead of a key-ordered object.
// Atom allows it in content, summary and title, optionally prefixed
// (<atom:summary>); the close tag must carry the same prefix.
const escapeXmlText = (value) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// One left-to-right scan with the same matches as the single regex
// /(<(name)\b[^>]*\btype\s*=\s*["']xhtml["'][^>]*?(?<!\/)>)([\s\S]*?)(<\/\2>)/gi
// but linear: the lazy inner of that regex restarted its hunt for a literal
// </name> at every start tag, so a feed of suffixed elements such as
// <content-x type='xhtml'> (the \b after the name matches before "-", yet
// </content> can never close it) re-scanned to end of input once per
// element — seconds at the 512 KiB fetch cap, and feed_discover pays it
// per candidate feed. Here every position is read a constant number of
// times: close tags and type attributes are indexed once up front, the
// next ">" only ever moves forward, and each candidate reads only its
// own name.
const closeTag = /<\/((?:[A-Za-z_][\w.-]*:)?(?:content|summary|title))>/gi;
const xhtmlType = /\btype\s*=\s*["']xhtml["']/gi;
const startsPrefix = /[A-Za-z_]/;
const continuesPrefix = /[\w.-]/;
const continuesName = /[A-Za-z0-9_]/;
const tagNames = ["content", "summary", "title"];
const tagNameAt = (xml, at) => {
    const head = xml.slice(at, at + 7).toLowerCase();
    return tagNames.find((name) => head.startsWith(name));
};
const firstAtOrAfter = (positions, from) => {
    let low = 0;
    let high = positions.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (positions[mid] < from) low = mid + 1;
        else high = mid;
    }
    return positions[low]; // undefined once every position is before "from"
};
export const escapeInlineXhtml = (xml) => {
    // Every literal close tag, grouped by lower-cased name, plus every type
    // attribute: two lookups answer what the regex re-scanned for from each
    // start tag.
    const closeTags = new Map();
    for (const match of xml.matchAll(closeTag)) {
        const key = match[1].toLowerCase();
        const positions = closeTags.get(key);
        if (positions) positions.push(match.index);
        else closeTags.set(key, [match.index]);
    }
    const typePositions = [...xml.matchAll(xhtmlType)].map(
        (match) => match.index,
    );
    let out = "";
    let copied = 0; // out already holds xml.slice(0, copied)
    let at = xml.indexOf("<");
    let gt = -1; // first ">" at or beyond the current candidate, monotone
    let gtEnd = false; // no ">" remains beyond the last candidate
    // The reading the regex committed to first: the prefixed name when the
    // first ":" allows one, then the bare name.
    const block = (start, name, nameEnd) => {
        if (gtEnd) return false;
        if (gt < start) {
            gt = xml.indexOf(">", start);
            if (gt === -1) {
                gtEnd = true;
                return false;
            }
        }
        // (?<!\/): self-closing (or slash-final) start tags are not openers.
        if (xml[gt - 1] === "/") return false;
        // The type attribute must sit between the name and that ">".
        const typeAt = firstAtOrAfter(typePositions, nameEnd);
        if (typeAt === undefined || typeAt >= gt) return false;
        const positions = closeTags.get(name.toLowerCase());
        if (!positions) return false;
        const closeAt = firstAtOrAfter(positions, gt + 1);
        if (closeAt === undefined) return false;
        out +=
            xml.slice(copied, start) +
            xml.slice(start, gt + 1) +
            escapeXmlText(xml.slice(gt + 1, closeAt)) +
            xml.slice(closeAt, closeAt + name.length + 3);
        copied = closeAt + name.length + 3;
        return true;
    };
    while (at !== -1) {
        const start = at;
        let matched = false;
        const nameStart = start + 1;
        if (startsPrefix.test(xml[nameStart] ?? "")) {
            // The greedy [\w.-]* of the prefix can only ever reach the
            // first ":" after the name start.
            let colon = nameStart + 1;
            while (continuesPrefix.test(xml[colon] ?? "")) colon++;
            if (xml[colon] === ":") {
                const name = tagNameAt(xml, colon + 1);
                if (
                    name &&
                    !continuesName.test(xml[colon + 1 + name.length] ?? "")
                )
                    matched = block(
                        start,
                        xml.slice(nameStart, colon + 1) + name,
                        colon + 1 + name.length,
                    );
            }
        }
        if (!matched) {
            const name = tagNameAt(xml, nameStart);
            if (name && !continuesName.test(xml[nameStart + name.length] ?? ""))
                matched = block(start, name, nameStart + name.length);
        }
        at = xml.indexOf("<", matched ? copied : start + 1);
    }
    return copied === 0 ? xml : out + xml.slice(copied);
};
const cutCharacters = (value, limit) => {
    const characters = [...value];
    return characters.length > limit
        ? characters.slice(0, limit).join("")
        : value;
};
const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    // Drop namespace prefixes, so <atom:link> reads as <link>, except for these
    // extensions: <media:description> is a photo caption and <itunes:title>
    // a shorter title, and neither may replace the feed's own element.
    transformTagName: (name) =>
        /^(?:media|itunes|googleplay):/.test(name)
            ? name
            : name.slice(name.indexOf(":") + 1),
    // Also decodes numeric references such as &#8217;, which WordPress feeds
    // use for apostrophes and quotes.
    htmlEntities: true,
});
const xmlBase = (element, fallback) => {
    const declared = element?.["@_base"] ?? element?.["@_xml:base"];
    try {
        return declared ? new URL(declared, fallback).href : fallback;
    } catch {
        return fallback;
    }
};
const link = (value, base) => {
    const selected = array(value).find(
        (v) =>
            typeof v === "string" || !v["@_rel"] || v["@_rel"] === "alternate",
    );
    // An RSS <link> with any attribute, even xmlns, is an object holding text.
    const href = selected?.["@_href"] ?? text(selected);
    if (!href) return undefined;
    try {
        const url = new URL(href, xmlBase(selected, base));
        return ["http:", "https:"].includes(url.protocol)
            ? url.href
            : undefined;
    } catch {
        return undefined;
    }
};

export function parseFeed(xml, base, limit) {
    if (
        /<!DOCTYPE|<!ENTITY/i.test(xml) ||
        XMLValidator.validate(xml) !== true
    ) {
        throw new Error(
            "Feed must be valid XML without DTDs or custom entities.",
        );
    }
    const parsed = parser.parse(escapeInlineXhtml(xml));
    // RSS 1.0 (RDF) keeps the channel and its items as separate children of
    // the RDF root; feed_discover already recognizes the format.
    const rdf = parsed.RDF;
    const root = parsed.rss?.channel ?? parsed.feed ?? rdf?.channel;
    if (!root) throw new Error("Response is not an RSS 1.0/2.0 or Atom feed.");
    const rootBase = xmlBase(root, xmlBase(parsed.rss ?? rdf, base));
    const entries = array(root.item ?? root.entry ?? rdf?.item);
    return {
        title: firstText(root.title, root["itunes:title"]),
        link: link(root.link, rootBase),
        entries: entries.slice(0, limit).map((entry) => ({
            title: firstText(
                entry.title,
                entry["itunes:title"],
                entry["media:title"],
            ),
            link: link(entry.link, xmlBase(entry, rootBase)),
            published: text(
                entry.pubDate ?? entry.date ?? entry.published ?? entry.updated,
            ),
            // Keep markup as data; do not promise an HTML sanitiser.
            summary: cutCharacters(
                firstText(
                    entry.description,
                    entry.encoded,
                    entry.summary,
                    entry.content,
                    entry["itunes:summary"],
                    entry["googleplay:description"],
                    entry["media:description"],
                ) ?? "",
                2000,
            ),
        })),
        more: entries.length > limit,
    };
}

export const feeds = [
    [
        "feed_read",
        "Read an RSS 1.0/2.0 or Atom feed in source order. Summaries may contain untrusted HTML, capped at 2,000 characters. No page scraping.",
        z.object({
            url: z.string().url().max(2048),
            limit: z.number().int().min(1).max(30).default(10),
        }),
        async ({ url, limit }) => {
            const result = await getText(url);
            return parseFeed(result.text, result.url, limit);
        },
    ],
];
