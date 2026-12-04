import type { MiddlewareHandler } from "hono";
import type { Env } from "@/env.ts";

// Pages whose responses advertise the machine entry points. Agents that start
// from the human-facing URL find the docs and catalogs without knowing their
// paths first.
const DISCOVERY_PATHS = new Set(["/", "/docs"]);

// Search for Agents: the endpoint and the two strings every surface repeats.
export const AGENT_SEARCH_INSTRUCTIONS =
    "Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown.";
export const AGENT_SEARCH_DOCUMENTATION =
    "https://developers.cloudflare.com/ai-search/how-to/search-for-agents/";

// RFC 8288 Web Linking, with relations from the IANA registry (RFC 8288
// §2.1.2) plus RFC 8631 (service-desc, service-doc) and RFC 9727
// (api-catalog). SEP-2127 discovery stays catalog-first; the describedby link
// only points agents at the AI catalog for agents that never fetch it.
export const AGENT_DISCOVERY_LINKS = [
    '</openapi.json>; rel="service-desc"',
    '</docs/llm.txt>; rel="service-doc"',
    '</.well-known/api-catalog>; rel="api-catalog"',
    '</.well-known/ai-catalog.json>; rel="describedby"',
].join(", ");

export function acceptsMarkdown(accept: string): boolean {
    // RFC 9110 §12.5.1: q is a 0..1 weight; a malformed q drops the range.
    const weights = new Map<string, number>();
    for (const range of accept.toLowerCase().split(",")) {
        const [type, ...params] = range.split(";").map((part) => part.trim());
        const q = params.find((param) => param.startsWith("q="));
        const quality = q === undefined ? 1 : Number(q.slice(2));
        if (quality >= 0 && quality <= 1) {
            weights.set(type, Math.max(weights.get(type) ?? 0, quality));
        }
    }
    // Markdown must be listed explicitly. The most specific range sets HTML's
    // weight, so a bare `*/*` or a heavier HTML range keeps the HTML page.
    const markdown = weights.get("text/markdown") ?? 0;
    const html =
        weights.get("text/html") ??
        weights.get("text/*") ??
        weights.get("*/*") ??
        0;
    return markdown > 0 && markdown >= html;
}

/**
 * Advertise the machine entry points on the landing and API reference pages.
 * Appends to an existing Link header, and only touches successful GET/HEAD
 * responses so redirects and machine endpoints keep their own metadata.
 */
export function agentDiscoveryLinks(): MiddlewareHandler<Env> {
    return async (c, next) => {
        await next();
        if (
            (c.req.method === "GET" || c.req.method === "HEAD") &&
            DISCOVERY_PATHS.has(c.req.path) &&
            c.res.status >= 200 &&
            c.res.status < 300
        ) {
            const existing = c.res.headers.get("Link");
            c.header(
                "Link",
                existing
                    ? `${existing}, ${AGENT_DISCOVERY_LINKS}`
                    : AGENT_DISCOVERY_LINKS,
            );
        }
    };
}
