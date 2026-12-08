// Adapted from Sugamdeol’s #17825.
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { getText } from "../fetch.js";

const array = (value) =>
    value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value) => (typeof value === "string" ? value : value?.["#text"]);
// Keep inline Atom XHTML in document order: escape its child markup so the
// parser returns it as one text value instead of a key-ordered object.
const escapeXmlText = (value) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// One left-to-right scan with the same matches as
// /(<content\b[^>]*\btype\s*=\s*["']xhtml["'][^>]*?(?<!\/)>)([\s\S]*?)(<\/content>)/gi
// but linear: every index is read a constant number of times. That regex's
// lazy inner group restarted its search for a literal </content> at every
// start tag, so a feed of prefixed elements such as <content-x …>…</content-x>
// (valid XML — a word boundary follows "content") made it re-scan to the end
// of input once per element, quadratically. Here a missing close ends the
// whole search once, and each scan starts where the last one stopped.
const openTagFinder = /<content/gi;
const closeTagFinder = /<\/content>/gi;
const nameContinues = /[A-Za-z0-9_]/;
const xhtmlType = /\btype\s*=\s*["']xhtml["']/i;
const escapeInlineXhtml = (xml) => {
    let out = "";
    let copied = 0; // out already holds xml.slice(0, copied)
    let at = 0;
    for (;;) {
        openTagFinder.lastIndex = at;
        const found = openTagFinder.exec(xml);
        if (!found) break;
        const start = found.index;
        // Same name boundary as the regex's \b: <content-x and <content:x
        // were start-tag candidates there too (only [A-Za-z0-9_] blocked it).
        const afterName = start + "<content".length;
        if (nameContinues.test(xml[afterName] ?? "")) {
            at = afterName;
            continue;
        }
        const openEnd = xml.indexOf(">", afterName);
        if (openEnd === -1) break;
        const tag = xml.slice(start, openEnd + 1);
        // The regex rejected an open whose first ">" follows "/": a
        // self-closing tag, or an attribute value ending in a slash.
        if (xml[openEnd - 1] === "/" || !xhtmlType.test(tag)) {
            at = openEnd + 1;
            continue;
        }
        closeTagFinder.lastIndex = openEnd + 1;
        const close = closeTagFinder.exec(xml);
        // No close ahead of this open means none exists for any later open
        // either; stop instead of re-scanning per start tag.
        if (!close) break;
        out +=
            xml.slice(copied, start) +
            tag +
            escapeXmlText(xml.slice(openEnd + 1, close.index)) +
            close[0];
        copied = close.index + close[0].length;
        at = copied;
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
    removeNSPrefix: true,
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
    const href = typeof selected === "string" ? selected : selected?.["@_href"];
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
        title: text(root.title),
        link: link(root.link, rootBase),
        entries: entries.slice(0, limit).map((entry) => ({
            title: text(entry.title),
            link: link(entry.link, xmlBase(entry, rootBase)),
            published: text(
                entry.pubDate ?? entry.date ?? entry.published ?? entry.updated,
            ),
            // Keep markup as data; do not promise an HTML sanitiser.
            summary: cutCharacters(
                text(
                    entry.description ??
                        entry.encoded ??
                        entry.summary ??
                        entry.content,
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
