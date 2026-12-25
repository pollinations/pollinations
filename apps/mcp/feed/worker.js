import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 512 * 1024;
const MAX_ITEMS = 200;
const MAX_DISCOVERED = 50;
const MAX_TEXT_CHARS = 4000;

const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    cdataPropName: "#cdata",
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    processEntities: true,
});

const FEED_TYPES = new Set([
    "application/rss+xml",
    "application/atom+xml",
    "application/rdf+xml",
    "application/feed+json",
]);

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function first(value) {
    return Array.isArray(value) ? value[0] : value;
}

function asArray(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function plain(value) {
    if (value == null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    if (Array.isArray(value)) return plain(value[0]);
    if (typeof value === "object") {
        const parts = [];
        for (const key of ["#text", "#cdata"]) {
            if (typeof value[key] === "string") parts.push(value[key]);
        }
        return parts.join(" ");
    }
    return "";
}

function normalizeText(value) {
    return plain(value).replace(/\s+/g, " ").trim();
}

function stripHtml(value) {
    return normalizeText(
        plain(value)
            .replace(/<!--[\s\S]*?-->/g, " ")
            .replace(/<[^>]+>/g, " "),
    );
}

function clip(value, max = MAX_TEXT_CHARS) {
    if (!value) return null;
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

function normalizeDate(value) {
    const raw = normalizeText(value);
    if (!raw) return null;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? raw : date.toISOString();
}

function linkFromValue(value) {
    if (value == null) return "";
    if (typeof value === "string") return value.trim();
    if (typeof value === "object") {
        const href = first(value)["@_href"];
        if (typeof href === "string") return href.trim();
        return normalizeText(value);
    }
    return "";
}

function atomLink(entry) {
    let fallback = "";
    for (const link of asArray(entry?.link)) {
        if (typeof link === "string") {
            if (!fallback) fallback = link.trim();
            continue;
        }
        if (!link || typeof link !== "object") continue;
        const href = typeof link["@_href"] === "string" ? link["@_href"].trim() : "";
        if (!href) continue;
        const rel = String(link["@_rel"] ?? "alternate").toLowerCase();
        if (rel === "alternate") return href;
        if (!fallback) fallback = href;
    }
    return fallback;
}

function categoriesOf(value) {
    return asArray(value)
        .map((entry) => {
            if (entry && typeof entry === "object") {
                return normalizeText(entry["@_term"] ?? entry);
            }
            return normalizeText(entry);
        })
        .filter(Boolean)
        .slice(0, 20);
}

function itemFromRss(item) {
    const title = normalizeText(item.title);
    const link = linkFromValue(item.link) || normalizeText(item.guid);
    return {
        title: title || null,
        link: link || null,
        id: normalizeText(item.guid) || link || null,
        published: normalizeDate(item.pubDate ?? item["dc:date"]),
        updated: normalizeDate(item["atom:updated"]) || null,
        summary: clip(stripHtml(item.description ?? item["dc:description"])) || null,
        content: clip(stripHtml(item["content:encoded"])) || null,
        author: normalizeText(item.author ?? item["dc:creator"]) || null,
        categories: categoriesOf(item.category),
    };
}

function itemFromAtom(entry) {
    return {
        title: normalizeText(entry.title) || null,
        link: atomLink(entry) || null,
        id: normalizeText(entry.id) || null,
        published: normalizeDate(entry.published ?? entry.issued) || null,
        updated: normalizeDate(entry.updated ?? entry.modified) || null,
        summary: clip(stripHtml(entry.summary)) || null,
        content: clip(stripHtml(entry.content)) || null,
        author: normalizeText(entry.author?.name ?? entry.author) || null,
        categories: categoriesOf(entry.category),
    };
}

function parseFeed(xml, limit = MAX_ITEMS) {
    let doc;
    try {
        doc = xmlParser.parse(xml);
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Invalid XML",
        };
    }
    if (!doc || typeof doc !== "object") {
        return { error: "Invalid XML document" };
    }

    const rss = doc.rss;
    if (rss) {
        const channel = first(rss.channel) ?? {};
        const all = asArray(channel.item);
        const items = all.slice(0, limit).map(itemFromRss);
        return {
            format: "rss",
            title: normalizeText(channel.title) || null,
            link: linkFromValue(channel.link) || null,
            description: clip(stripHtml(channel.description)) || null,
            items,
            total: all.length,
            truncated: all.length > items.length,
        };
    }

    const atom = doc.feed;
    if (atom) {
        const root = first(atom);
        const all = asArray(root.entry);
        const items = all.slice(0, limit).map(itemFromAtom);
        return {
            format: "atom",
            title: normalizeText(root.title) || null,
            link: atomLink(root) || null,
            description: clip(stripHtml(root.subtitle)) || null,
            items,
            total: all.length,
            truncated: all.length > items.length,
        };
    }

    const rdf = doc["rdf:RDF"];
    if (rdf) {
        const root = first(rdf);
        const channel = first(root.channel) ?? {};
        const all = asArray(root.item);
        const items = all.slice(0, limit).map(itemFromRss);
        return {
            format: "rdf",
            title: normalizeText(channel.title) || null,
            link: linkFromValue(channel.link) || null,
            description: clip(stripHtml(channel.description)) || null,
            items,
            total: all.length,
            truncated: all.length > items.length,
        };
    }

    return {
        error: "Unsupported document: expected an RSS 2.0, RSS 1.0 RDF or Atom 1.0 feed",
    };
}

function parseAttributes(tag) {
    const attrs = {};
    const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    for (const match of tag.matchAll(pattern)) {
        attrs[match[1].toLowerCase()] = match[3] ?? match[4] ?? match[5] ?? "";
    }
    return attrs;
}

function decodeHref(value) {
    return value
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">");
}

function resolveUrl(href, baseUrl) {
    try {
        return baseUrl
            ? new URL(href, baseUrl).toString()
            : new URL(href).toString();
    } catch {
        return href;
    }
}

function discoverFeeds(html, baseUrl) {
    const seen = new Set();
    const feeds = [];
    let total = 0;
    for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
        const attrs = parseAttributes(match[0]);
        const type = (attrs.type ?? "").split(";")[0].trim().toLowerCase();
        if (!FEED_TYPES.has(type)) continue;
        const rel = (attrs.rel ?? "alternate").trim().toLowerCase();
        if (!rel.split(/\s+/).includes("alternate")) continue;
        const rawHref = attrs.href ? decodeHref(attrs.href.trim()) : "";
        if (!rawHref) continue;
        total += 1;
        const url = resolveUrl(rawHref, baseUrl);
        if (seen.has(url)) continue;
        seen.add(url);
        if (feeds.length < MAX_DISCOVERED) {
            feeds.push({
                url,
                type,
                title: attrs.title ? decodeHref(attrs.title).trim() : null,
            });
        }
    }
    return { feeds, total, truncated: total > MAX_DISCOVERED };
}

function buildServer() {
    const server = new McpServer(
        { name: "feed-mcp", title: "Feed Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "feed_parse",
        {
            description:
                "Parse an RSS 2.0, RSS 1.0 (RDF) or Atom 1.0 XML feed into normalized JSON: feed metadata and items with title, link, id, ISO dates, plain-text summary/content, author and categories. HTML tags are stripped from text fields.",
            inputSchema: z.object({
                xml: z.string().min(1).max(MAX_INPUT_CHARS),
                limit: z.number().int().min(1).max(MAX_ITEMS).optional(),
            }),
        },
        async ({ xml, limit }) => json(parseFeed(xml, limit ?? 50)),
    );

    server.registerTool(
        "feed_discover",
        {
            description:
                "Find RSS, Atom and JSON Feed links in an HTML page head (<link rel=\"alternate\" type=\"application/rss+xml\" ...>). Resolves relative hrefs against baseUrl when given and deduplicates URLs.",
            inputSchema: z.object({
                html: z.string().min(1).max(MAX_INPUT_CHARS),
                baseUrl: z.string().max(2048).optional(),
            }),
        },
        async ({ html, baseUrl }) => json(discoverFeeds(html, baseUrl)),
    );

    server.registerTool(
        "feed_search",
        {
            description:
                "Filter items of an RSS/RDF/Atom feed by case-insensitive keywords (all whitespace-separated terms must appear in title, summary, content, author or categories) and/or a since date, returning matching items in feed order.",
            inputSchema: z.object({
                xml: z.string().min(1).max(MAX_INPUT_CHARS),
                query: z.string().max(500).optional(),
                since: z.string().max(64).optional(),
                limit: z.number().int().min(1).max(MAX_ITEMS).optional(),
            }),
        },
        async ({ xml, query, since, limit }) => {
            const parsed = parseFeed(xml, MAX_ITEMS);
            if (parsed.error) return json(parsed);
            let sinceDate = null;
            if (since) {
                const parsedSince = new Date(since);
                if (Number.isNaN(parsedSince.getTime())) {
                    return json({ error: `Invalid since date: ${since}` });
                }
                sinceDate = parsedSince;
            }
            const terms = (query ?? "")
                .toLowerCase()
                .split(/\s+/)
                .filter(Boolean);
            const matched = parsed.items.filter((item) => {
                if (terms.length) {
                    const haystack = [
                        item.title,
                        item.summary,
                        item.content,
                        item.author,
                        ...(item.categories ?? []),
                    ]
                        .filter(Boolean)
                        .join(" ")
                        .toLowerCase();
                    if (!terms.every((term) => haystack.includes(term))) {
                        return false;
                    }
                }
                if (sinceDate) {
                    const when = item.published ?? item.updated;
                    if (!when) return false;
                    const date = new Date(when);
                    if (Number.isNaN(date.getTime()) || date < sinceDate) {
                        return false;
                    }
                }
                return true;
            });
            const max = limit ?? 20;
            const items = matched.slice(0, max);
            return json({
                feed: { title: parsed.title, link: parsed.link },
                items,
                count: items.length,
                total: parsed.total,
                matched: matched.length,
                truncated: matched.length > items.length || parsed.truncated,
            });
        },
    );

    return server;
}

const mcpHandler = createMcpHandler(() => buildServer(), {
    legacy: "stateless",
    onerror: () => console.error("MCP transport failed"),
});

function readBearerToken(request) {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;
    const [scheme, token] = authorization.trim().split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;
    return token;
}

export default {
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health" && request.method === "GET") {
            return Response.json({
                name: "feed-mcp",
                transport: "streamable-http",
                endpoint: "/",
                stateless: true,
            });
        }
        if (url.pathname !== "/") return new Response("Not found", { status: 404 });
        const token = readBearerToken(request);
        if (!token) {
            return Response.json(
                { error: "unauthorized", message: "Send a Pollinations API key as a bearer token." },
                { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="gen.pollinations.ai"' } },
            );
        }
        const body = await readMcpRequestBody(request, readRequestBody);
        if (body instanceof Response) return body;
        return mcpHandler.fetch(request, {
            ...body,
            authInfo: { token, clientId: "pollinations-api-key", scopes: [] },
        });
    },
};
