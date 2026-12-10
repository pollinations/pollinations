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

function attributes(tag) {
    const found = {};
    for (const match of tag.matchAll(
        /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    ))
        found[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
    return found;
}

// A tag longer than this is not a tag, and a page with more than this many
// of them is not a page but a flood: both bounds keep one marker from turning
// every scan into a scan of the whole input, which is quadratic. A real
// <link> tag fits comfortably: the hrefs it carries are URLs, and this tool
// already bounds the URL it is given at 2048 characters.
const MAX_TAG_LENGTH = 2048;
const MAX_TAGS = 200;

// Return whole tags, ending only at a > outside a quoted attribute. A plain
// /<link[^>]*>/ stops at a > inside a title such as "News > World". No >
// anywhere ahead ends every remaining match, so the scan stops there, and
// the bounds above cut floods.
export function findTags(html, name) {
    const tags = [];
    const opening = new RegExp(`<${name}\\b`, "gi");
    const lastClose = html.lastIndexOf(">");
    for (const match of html.matchAll(opening)) {
        if (match.index > lastClose || tags.length >= MAX_TAGS) break;
        let quote = "";
        const limit = Math.min(html.length, match.index + MAX_TAG_LENGTH);
        for (
            let index = match.index + match[0].length;
            index < limit;
            index++
        ) {
            const character = html[index];
            if (quote) {
                if (character === quote) quote = "";
            } else if (character === '"' || character === "'") {
                quote = character;
            } else if (character === ">") {
                tags.push(html.slice(match.index, index + 1));
                break;
            }
        }
    }
    return tags;
}

// A page can change the base for its relative links with <base href>. Feed
// links then resolve against that base, not the page URL.
function documentBase(html, fallback) {
    const [tag] = findTags(html, "base");
    if (!tag) return fallback;
    const href = attributes(tag).href;
    if (!href) return fallback;
    try {
        return new URL(href, fallback).href;
    } catch {
        return fallback;
    }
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
            // HTML escapes & in attribute values, e.g. "/feed?a=1&amp;b=2";
            // numeric forms such as &#38; are equally valid.
            const url = new URL(
                found.href.replace(/&(?:amp|#0*38|#x0*26);/gi, "&"),
                base,
            );
            if (url.protocol === "http:" || url.protocol === "https:")
                feeds.push(url.href);
        } catch {
            // A malformed href is not a reason to abandon the rest of the page.
        }
    }
    return [...new Set(feeds)];
}

// Script and style bodies are text, not markup; template strings often contain
// fake tags such as a base or feed link. HTML accepts an end tag such as
// </script\t\n bar>, not only </script>. Pairs are removed by scanning, as
// comments are, because one unclosed tag must not make every match scan the
// rest of the input, which one lazy regex pass does, quadratically.
export function withoutScripts(text) {
    return withoutTagPairs(
        withoutTagPairs(withoutTagPairs(text, "script"), "style"),
        "template",
    );
}

// The scan that replaces text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}(?=[\\s/>])[^>]*>`, "gi"), " "):
// a pair opens at <tag outside a word character, its opening tag ends at the
// first > after that, and the pair closes at the first </tag that is followed
// by whitespace, / or >.
function withoutTagPairs(text, tag) {
    const open = `<${tag}`;
    const close = `</${tag}`;
    const lower = text.toLowerCase();
    let out = "";
    let index = 0;
    for (;;) {
        let start = lower.indexOf(open, index);
        while (start >= 0 && isWord(text.charCodeAt(start + open.length))) {
            start = lower.indexOf(open, start + 1);
        }
        if (start < 0) return out + text.slice(index);
        const openEnd = text.indexOf(">", start + open.length);
        if (openEnd < 0) return out + text.slice(index);
        let end = lower.indexOf(close, openEnd + 1);
        while (end >= 0 && !/[\s/>]/.test(text.charAt(end + close.length))) {
            end = lower.indexOf(close, end + 1);
        }
        if (end < 0) return out + text.slice(index);
        const closeEnd = text.indexOf(">", end + close.length);
        if (closeEnd < 0) return out + text.slice(index);
        out += `${text.slice(index, start)} `;
        index = closeEnd + 1;
    }
}

function isWord(code) {
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95
    );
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

// The root element, with the XML declaration, comments, whitespace and a possible
// document type declaration removed first. XML namespace prefixes are optional
// markup, so <atom:feed> and <rss:rss> name the same roots as <feed> and <rss>.
function rootElement(xml) {
    const body = withoutComments(xml)
        .replace(/^\uFEFF/, "")
        .replace(/<\?xml[\s\S]*?\?>/g, "")
        .replace(/<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?[^>]*>/gi, "")
        .trimStart();
    const root = body.match(
        /^<(?:(?:[A-Za-z_][\w.-]*):)?([A-Za-z][\w.-]*)\b/,
    )?.[1];
    switch (root?.toLowerCase()) {
        case "rss":
            return "rss";
        case "feed":
            return "atom";
        case "rdf":
            return "rdf";
        default:
            return null;
    }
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

            // Remove script bodies before looking for comment markers: a
            // script string can contain "<!--" without a closing "-->".
            const markup = withoutComments(withoutScripts(page.text));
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
