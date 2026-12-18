import { z } from "zod";
import { getText } from "../fetch.js";
import { parseFeed } from "./feeds.js";

// A page declares its feed in a <link rel="alternate"> tag; a site that does not is
// usually still publishing one at a conventional path. Both are checked, and every
// candidate is read before it is reported, so a caller never gets a URL that turns out
// not to be a feed.
//
// A candidate is accepted on its root element rather than on parseFeed, because parseFeed
// refuses any document with a DOCTYPE, and that refusal is deliberate: it is what keeps a
// custom entity from expanding. WordPress feeds carry a DOCTYPE, so judging by parseFeed
// would report github.blog's comments feed and miss its main one, which is a false
// negative on the site that matters.
const DECLARED_TYPES = new Set(["application/rss+xml", "application/atom+xml"]);

const CONVENTIONAL_PATHS = [
    "feed",
    "feed.xml",
    "rss",
    "rss.xml",
    "atom.xml",
    "index.xml",
];

// The page fetch plus this many candidate reads is the whole cost of one call.
const MAX_CANDIDATES = 6;

// A name starts only where no name character precedes it, so a giant tag of
// name characters is read once instead of once per character.
function attributes(tag) {
    const found = {};
    for (const match of tag.matchAll(
        /(?<![-a-zA-Z0-9_:.])([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    ))
        found[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
    return found;
}

// Quoted attribute values may contain ">", so find the end of a tag only
// outside quotes. Returns the index after ">", or -1 when the tag never closes.
function tagEnd(html, start) {
    let quote = "";
    for (let index = start; index < html.length; index++) {
        const char = html[index];
        if (quote) {
            if (char === quote) quote = "";
        } else if (char === '"' || char === "'") quote = char;
        else if (char === ">") return index + 1;
    }
    return -1;
}

// HTML comments and the bodies of <script>/<style> are not markup, so a
// "<link>" inside them must not become a feed candidate. Tags are copied
// whole so a "<script>" inside a quoted attribute value stays part of the tag.
const RAW_TEXT_TAGS = ["script", "style"];

function rawTextTagAt(html, index, name) {
    const end = index + 1 + name.length;
    if (html.slice(index, end).toLowerCase() !== `<${name}`) return false;
    const next = html[end];
    return (
        next === undefined ||
        next === "/" ||
        next === ">" ||
        /\s/.test(next)
    );
}

function pageMarkup(html) {
    let out = "";
    let index = 0;
    for (;;) {
        const start = html.indexOf("<", index);
        if (start < 0) return out + html.slice(index);
        out += html.slice(index, start);
        if (html.startsWith("<!--", start)) {
            const close = html.indexOf("-->", start + 4);
            if (close < 0) return out;
            index = close + 3;
            continue;
        }
        const raw = RAW_TEXT_TAGS.find((name) =>
            rawTextTagAt(html, start, name),
        );
        if (raw) {
            const openEnd = tagEnd(html, start + 1 + raw.length);
            if (openEnd < 0) return out;
            const closing = new RegExp(`</${raw}\\b`, "gi");
            closing.lastIndex = openEnd;
            const closeStart = closing.exec(html);
            if (!closeStart) return out;
            const closeEnd = tagEnd(
                html,
                closeStart.index + 2 + raw.length,
            );
            if (closeEnd < 0) return out;
            index = closeEnd;
            continue;
        }
        const next = html[start + 1] ?? "";
        if (/[a-zA-Z!/?]/.test(next)) {
            const end = tagEnd(html, start + 1);
            if (end < 0) return out + html.slice(start);
            out += html.slice(start, end);
            index = end;
        } else {
            out += "<";
            index = start + 1;
        }
    }
}

function declaredFeeds(html, base) {
    const feeds = [];
    // An unclosed "<link" runs to the end of the page and ends the scan, so a
    // page of unclosed markers is read once instead of once per marker.
    const opening = /<link\b/gi;
    for (let match = opening.exec(html); match; match = opening.exec(html)) {
        const end = tagEnd(html, opening.lastIndex);
        if (end < 0) break;
        opening.lastIndex = end;
        const found = attributes(html.slice(match.index, end));
        const rel = (found.rel ?? "").toLowerCase().split(/\s+/);
        // A media type can carry parameters; only the type itself decides.
        const type = (found.type ?? "").toLowerCase().split(";")[0].trim();
        if (!rel.includes("alternate") || !DECLARED_TYPES.has(type)) continue;
        if (!found.href) continue;
        try {
            // HTML escapes & in attribute values, e.g. "/feed?a=1&amp;b=2".
            const url = new URL(found.href.replaceAll("&amp;", "&"), base);
            if (url.protocol === "http:" || url.protocol === "https:")
                feeds.push(url.href);
        } catch {
            // A malformed href is not a reason to abandon the rest of the page.
        }
    }
    return [...new Set(feeds)];
}

// A comment can contain its own opening marker, so remove them by scanning for
// each pair instead of trusting one regex pass.
function withoutComments(text) {
    let out = "";
    let index = 0;
    for (;;) {
        const start = text.indexOf("<!--", index);
        if (start < 0) return out + text.slice(index);
        const end = text.indexOf("-->", start + 4);
        if (end < 0) return out + text.slice(index);
        out += text.slice(index, start);
        index = end + 3;
    }
}

// Whitespace (including a BOM), processing instructions and a document type
// declaration, whose quoted identifiers may hold "[" or ">". Anchored, and no
// two neighbouring parts can match the same character, so a page built to
// make it backtrack is still read once.
const PROLOG =
    /^\s*(?:(?:<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>"'[]|"[^"]*"|'[^']*')*(?:\[[^\]]*\]\s*)?>)\s*)*/i;

// The root element, with comments and the prolog removed first.
function rootElement(xml) {
    const body = withoutComments(xml).replace(PROLOG, "");
    if (/^<rss\b/i.test(body)) return "rss";
    if (/^<feed\b/i.test(body)) return "atom";
    if (/^<rdf:RDF\b/i.test(body)) return "rdf";
    return null;
}

// Comparison only: /rss and /rss/ are the same resource, and a site that lists both
// should not fill the answer with one feed twice.
function canonical(url) {
    return url.replace(/\/$/, "");
}

// Description of a document that is already in hand, or null when it is not a feed.
function describeFeed(text, url) {
    const type = rootElement(text);
    if (!type) return null;
    let title = null;
    try {
        title = parseFeed(text, url, 1).title ?? null;
    } catch {
        // Readable as a feed but not by feed_read, which rejects a DOCTYPE.
    }
    return { url, type, title };
}

function isTemporaryFailure(error) {
    return (
        error instanceof TypeError ||
        error?.name === "TimeoutError" ||
        error?.status === 408 ||
        error?.status === 429 ||
        error?.status >= 500
    );
}

export const discoverTools = [
    [
        "feed_discover",
        'Find the RSS or Atom feed of a website. Checks the <link rel="alternate"> tags the page declares, then the conventional paths, and reads each candidate before reporting it, so every URL returned is one that answered with a feed. Each feed is reported with its root element and its title when the title could be read; a feed that carries a document type declaration has no title here, because reading it is refused by the entity-expansion guard in feed_read. Returns an empty list when no candidate is a feed. If no feed could be verified and a candidate failed temporarily, retry after the error. Use the returned URL with feed_read. No page text is returned, only the feeds.',
        {
            url: z
                .string()
                .url()
                .max(2048)
                .describe(
                    "The page or feed URL to start from, for example https://github.blog.",
                ),
        },
        async ({ url }) => {
            // Large news homepages exceed 512 KiB, but their feed links sit in
            // the <head>, so only the start of the page is read.
            const page = await getText(url, undefined, true);
            // A page that is itself a feed has already been read, so it is described
            // from what is in hand rather than fetched a second time.
            const direct = describeFeed(page.text, page.url);
            if (direct) return { url: page.url, feeds: [direct] };

            const markup = pageMarkup(page.text);
            const candidates = [
                ...declaredFeeds(markup, documentBase(markup, page.url)),
                // Conventional paths sit at the site root. Resolving them against a post
                // URL would probe /2024/01/post/feed instead of /feed.
                ...CONVENTIONAL_PATHS.map(
                    (path) => new URL(`/${path}`, page.url).href,
                ),
            ].slice(0, MAX_CANDIDATES);

            const feeds = [];
            const seen = new Set();
            let incomplete = false;
            for (const candidate of candidates) {
                let result;
                try {
                    result = await getText(candidate);
                } catch (error) {
                    incomplete ||= isTemporaryFailure(error);
                    continue;
                }
                const feed = describeFeed(result.text, result.url);
                if (!feed || seen.has(canonical(feed.url))) continue;
                seen.add(canonical(feed.url));
                feeds.push(feed);
            }
            if (!feeds.length && incomplete)
                throw new Error(
                    "Feed discovery is incomplete because a candidate could not be read. Try again later.",
                );
            return { url: page.url, feeds };
        },
    ],
];

// A <base href> sets the document base for every relative URL, so a declared
// feed link resolves against it rather than the page's own path. Only the first
// <base> tag is read: one search and one indexOf keep a page of unclosed markers
// linear.
function documentBase(html, fallback) {
    const start = html.search(/<base\b/i);
    const end = start < 0 ? -1 : tagEnd(html, start + 5);
    const href = end < 0 ? null : attributes(html.slice(start, end)).href;
    if (!href) return fallback;
    try {
        const url = new URL(href.replaceAll("&amp;", "&"), fallback);
        if (url.protocol === "http:" || url.protocol === "https:")
            return url.href;
    } catch {
        // A malformed base leaves the page URL as the document base.
    }
    return fallback;
}
