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

// A tag longer than this is not a tag, and a page with more than this many
// of them is not a page but a flood: both bounds keep one marker from
// turning every scan into a scan of the whole input, which is quadratic.
// A real <link> tag fits comfortably: the hrefs it carries are URLs, and
// this tool already bounds the URL it is given at 2048 characters.
const MAX_TAG_LENGTH = 2048;
const MAX_TAGS = 200;

function attributes(tag) {
    const found = {};
    for (const match of tag.matchAll(
        /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    ))
        found[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
    return found;
}

// Return whole tags by scanning, not by one regex pass: a page that never
// closes its tags makes /<link[^>]*>/ scan the whole input once per match,
// which is quadratic. The scan ends at the first > as before, a match that
// lies inside the tag before it is part of that tag, as before, and floods
// are cut at the bounds above.
export function findTags(html, name) {
    const tags = [];
    const lastClose = html.lastIndexOf(">");
    let inside = -1;
    for (const match of html.matchAll(new RegExp(`<${name}\\b`, "gi"))) {
        if (match.index > lastClose || tags.length >= MAX_TAGS) break;
        if (match.index <= inside) continue;
        const end = html.indexOf(">", match.index + match[0].length);
        if (end < 0 || end - match.index >= MAX_TAG_LENGTH) continue;
        tags.push(html.slice(match.index, end + 1));
        inside = end;
    }
    return tags;
}

function declaredFeeds(html, base) {
    const feeds = [];
    for (const tag of findTags(html, "link")) {
        const found = attributes(tag);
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

// The root element, with the XML declaration, comments, whitespace and a
// possible document type declaration removed first. Each item is skipped
// by scanning, because a page that never closes one of them would turn
// every marker into a scan of the whole input, which one regex backtracker
// does catastrophically.
export function rootElement(xml) {
    const text = withoutComments(xml);
    let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    for (;;) {
        while (index < text.length && /\s/.test(text[index])) index += 1;
        if (!text.startsWith("<", index)) break;
        if (text.startsWith("<?xml", index)) {
            // An XML declaration ends at its first ?>.
            const end = text.indexOf("?>", index + 5);
            if (end < 0) return null;
            index = end + 2;
            continue;
        }
        if (/^<!doctype/i.test(text.slice(index, index + 9))) {
            // A document type declaration ends at its first >, bracketed
            // subset included: the regex this replaced stops there too,
            // wherever the subset would have been able to close.
            const end = text.indexOf(">", index);
            if (end < 0) return null;
            index = end + 1;
            continue;
        }
        break;
    }
    if (/^<rss\b/i.test(text.slice(index))) return "rss";
    if (/^<feed\b/i.test(text.slice(index))) return "atom";
    if (/^<rdf:RDF\b/i.test(text.slice(index))) return "rdf";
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

            const candidates = [
                ...declaredFeeds(page.text, page.url),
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
