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
const isXhtmlContainer = (name) =>
    /^(?:[A-Za-z_][\w.-]*:)?(?:content|summary|title)$/i.test(name);

// Read one tag or inert XML section starting at `<`, ignoring quoted `>`.
const readTag = (xml, start) => {
    if (xml.startsWith("<!--", start)) {
        const end = xml.indexOf("-->", start + 4);
        return { kind: "other", end: end < 0 ? xml.length : end + 3 };
    }
    if (xml.startsWith("<![CDATA[", start)) {
        const end = xml.indexOf("]]>", start + 9);
        return { kind: "other", end: end < 0 ? xml.length : end + 3 };
    }
    if (xml.startsWith("<?", start)) {
        const end = xml.indexOf("?>", start + 2);
        return { kind: "other", end: end < 0 ? xml.length : end + 2 };
    }
    let quote = null;
    let i = start + 1;
    for (; i < xml.length; i++) {
        const ch = xml[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === ">") {
            break;
        }
    }
    if (i >= xml.length) return { kind: "other", end: xml.length };
    const end = i + 1;
    const raw = xml.slice(start + 1, i);
    if (raw.startsWith("/")) {
        return { kind: "close", name: raw.slice(1).trim(), end };
    }
    if (raw.startsWith("!")) return { kind: "other", end };
    const nameMatch = /^([^\s/>]+)/.exec(raw);
    if (!nameMatch) return { kind: "other", end };
    const name = nameMatch[1];
    let pos = start + 1 + name.length;
    let selfClosing = false;
    let xhtmlType = false;
    while (pos < i) {
        const ch = xml[pos];
        if (/\s/.test(ch)) {
            pos++;
            continue;
        }
        if (ch === "/") {
            selfClosing = true;
            pos++;
            continue;
        }
        const attrStart = pos;
        while (pos < i && !/[\s=/]/.test(xml[pos])) pos++;
        const attrName = xml.slice(attrStart, pos);
        if (!attrName) {
            pos++;
            continue;
        }
        while (pos < i && /\s/.test(xml[pos])) pos++;
        let value = "";
        if (xml[pos] === "=") {
            pos++;
            while (pos < i && /\s/.test(xml[pos])) pos++;
            const q = xml[pos];
            if (q === '"' || q === "'") {
                pos++;
                const valueStart = pos;
                while (pos < i && xml[pos] !== q) pos++;
                value = xml.slice(valueStart, pos);
                pos++;
            } else {
                const valueStart = pos;
                while (pos < i && !/[\s/]/.test(xml[pos])) pos++;
                value = xml.slice(valueStart, pos);
            }
        }
        if (attrName === "type" && value.toLowerCase() === "xhtml") {
            xhtmlType = true;
        }
    }
    return {
        kind: "open",
        name,
        selfClosing,
        xhtml: isXhtmlContainer(name) && xhtmlType,
        end,
    };
};

const escapeInlineXhtml = (xml) => {
    const parts = [];
    let cursor = 0;
    let i = 0;
    while (i < xml.length) {
        const lt = xml.indexOf("<", i);
        if (lt < 0) break;
        const tag = readTag(xml, lt);
        if (tag.kind !== "open" || !tag.xhtml || tag.selfClosing) {
            i = tag.end;
            continue;
        }
        const name = tag.name.toLowerCase();
        let depth = 1;
        let scan = tag.end;
        let closeStart = -1;
        let closeEnd = -1;
        while (scan < xml.length) {
            const next = xml.indexOf("<", scan);
            if (next < 0) break;
            const inner = readTag(xml, next);
            if (
                inner.kind === "open" &&
                !inner.selfClosing &&
                inner.name.toLowerCase() === name
            ) {
                depth++;
            } else if (
                inner.kind === "close" &&
                inner.name.toLowerCase() === name
            ) {
                depth--;
                if (depth === 0) {
                    closeStart = next;
                    closeEnd = inner.end;
                    break;
                }
            }
            scan = inner.end;
        }
        if (closeStart < 0) {
            i = tag.end;
            continue;
        }
        parts.push(
            xml.slice(cursor, tag.end),
            escapeXmlText(xml.slice(tag.end, closeStart)),
            xml.slice(closeStart, closeEnd),
        );
        cursor = closeEnd;
        i = closeEnd;
    }
    if (cursor === 0) return xml;
    parts.push(xml.slice(cursor));
    return parts.join("");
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
    for (const candidate of array(value)) {
        const rel = candidate?.["@_rel"];
        if (rel && rel !== "alternate") continue;
        // An RSS <link> with any attribute, even xmlns, is an object holding text.
        const href = candidate?.["@_href"] ?? text(candidate);
        if (!href) continue;
        try {
            const url = new URL(href, xmlBase(candidate, base));
            if (["http:", "https:"].includes(url.protocol)) return url.href;
        } catch {}
    }
    return undefined;
};

const guidPermalink = (guid) => {
    if (
        guid?.["@_isPermaLink"] !== undefined &&
        guid["@_isPermaLink"] !== "true"
    )
        return undefined;
    // RSS permalink GUIDs are absolute; never resolve an opaque ID as a path.
    return link(guid, undefined);
};

// CDATA sections and comments are inert text. A DOCTYPE or ENTITY string
// inside one is not a declaration and must not trip the DTD check below.
// Scan left to right so the earliest opener wins: a comment opener inside
// CDATA and a CDATA opener inside a comment stay inert. Processing
// instructions are copied verbatim. That keeps DOCTYPE text inside one
// rejected as before and stops an opener inside an instruction from hiding
// a real declaration that follows it. An unterminated section is also copied
// verbatim so nothing inside it is hidden. The validator then rejects it.
const withoutInertSections = (xml) => {
    const parts = [];
    let index = 0;
    while (index < xml.length) {
        const start = xml.indexOf("<", index);
        if (start === -1) {
            parts.push(xml.slice(index));
            break;
        }
        const isCdata = xml.startsWith("<![CDATA[", start);
        const isComment = !isCdata && xml.startsWith("<!--", start);
        const isInstruction =
            !isCdata && !isComment && xml.startsWith("<?", start);
        if (!isCdata && !isComment && !isInstruction) {
            parts.push(xml.slice(index, start + 1));
            index = start + 1;
            continue;
        }
        const terminator = isCdata ? "]]>" : isComment ? "-->" : "?>";
        const contentStart = start + (isCdata ? 9 : isComment ? 4 : 2);
        const end = xml.indexOf(terminator, contentStart);
        if (end === -1) {
            parts.push(xml.slice(index));
            break;
        }
        parts.push(xml.slice(index, start));
        parts.push(isInstruction ? xml.slice(start, end + 2) : " ");
        index = end + terminator.length;
    }
    return parts.join("");
};

export function parseFeed(xml, base, limit) {
    if (
        /<!DOCTYPE|<!ENTITY/i.test(withoutInertSections(xml)) ||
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
            link:
                link(entry.link, xmlBase(entry, rootBase)) ??
                (parsed.rss ? guidPermalink(entry.guid) : undefined),
            published: firstText(
                entry.pubDate,
                entry.date,
                entry.published,
                entry.updated,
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
