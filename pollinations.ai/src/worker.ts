/**
 * Worker entry point for pollinations.ai
 * Serves static assets and rewrites meta tags per route for SEO.
 *
 * The site talks to the public APIs (gen/enter) directly from the browser using
 * the key a user approves through BYOP sign-in with the app key in src/config.ts.
 */

import { getJsonLd, knownPage, ROUTE_META } from "./routeMeta";

/**
 * RFC 8288 Link headers for every page this worker rewrites, so an agent that
 * fetches a page learns where the machine-readable surface lives. Registered
 * relations only: service-desc and service-doc (RFC 8631), api-catalog
 * (RFC 9727) and describedby. Same set as gen.pollinations.ai, with absolute
 * URLs because the targets live on that host.
 */
const AGENT_LINKS = [
    '<https://gen.pollinations.ai/openapi.json>; rel="service-desc"',
    '<https://gen.pollinations.ai/docs/llm.txt>; rel="service-doc"',
    '<https://gen.pollinations.ai/.well-known/api-catalog>; rel="api-catalog"',
    '<https://gen.pollinations.ai/.well-known/ai-catalog.json>; rel="describedby"',
].join(", ");

/**
 * Discovery documents that live on gen. Agents and scanners that receive the
 * marketing domain probe these well-known paths on that origin; a permanent
 * redirect keeps one source of truth (the same approach enter.pollinations.ai
 * takes for its API catalog) instead of serving a second copy.
 */
const GEN_DISCOVERY_PATHS = new Set([
    "/.well-known/api-catalog",
    "/.well-known/agent-skills/index.json",
]);

// The skills index references SKILL.md files by relative path, so clients
// resolve them against this origin; redirect the whole prefix, not just the
// index, or that second request 404s.
const GEN_DISCOVERY_PREFIXES = ["/.well-known/agent-skills/"];

// Only the homepage has a summary; other pages need their full HTML content.
const HOME_MARKDOWN = `# ${ROUTE_META["/"].title}\n\n${ROUTE_META["/"].description}\n\nAgent entry point: https://gen.pollinations.ai/llms.txt\n`;

function acceptsMarkdown(accept: string): boolean {
    return accept.split(",").some((range) => {
        const [type, ...params] = range.trim().toLowerCase().split(";");
        if (type.trim() !== "text/markdown") return false;
        const q = params.find((param) => param.trim().startsWith("q="));
        const quality = q === undefined ? 1 : Number(q.split("=")[1]);
        return quality > 0 && quality <= 1;
    });
}

// Cloudflare Workers types (minimal, avoids conflicts with DOM types)
interface CfElement {
    setAttribute(name: string, value: string): void;
    setInnerContent(content: string): void;
    append(content: string, options?: { html: boolean }): void;
}
interface CfElementHandler {
    element(el: CfElement): void;
}
declare class HTMLRewriter {
    on(selector: string, handler: CfElementHandler): HTMLRewriter;
    transform(response: Response): Response;
}

function varyOnAccept(headers: Headers) {
    const varies = headers
        .get("Vary")
        ?.split(",")
        .some((field) => {
            const name = field.trim().toLowerCase();
            return name === "accept" || name === "*";
        });
    if (!varies) headers.append("Vary", "Accept");
}

interface Env {
    ASSETS: { fetch: (request: Request) => Promise<Response> };
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);

        if (url.hostname === "old.pollinations.ai") {
            return Response.redirect("https://pollinations.ai/", 301);
        }

        if (url.hostname === "playground.pollinations.ai") {
            return Response.redirect("https://pollinations.ai/play", 301);
        }

        // The Myceli mirror duplicates the site; send it to the canonical host.
        if (url.hostname === "pollinations.myceli.ai") {
            url.hostname = "pollinations.ai";
            return Response.redirect(url.toString(), 301);
        }

        // www is routed only so it can redirect to the canonical apex host.
        if (url.hostname.startsWith("www.")) {
            url.hostname = url.hostname.slice(4);
            return Response.redirect(url.toString(), 301);
        }

        const genOrigin = url.hostname.startsWith("staging.")
            ? "https://staging.gen.pollinations.ai"
            : "https://gen.pollinations.ai";
        if (
            (GEN_DISCOVERY_PATHS.has(url.pathname) ||
                GEN_DISCOVERY_PREFIXES.some((prefix) =>
                    url.pathname.startsWith(prefix),
                )) &&
            (request.method === "GET" || request.method === "HEAD")
        ) {
            return Response.redirect(`${genOrigin}${url.pathname}`, 308);
        }

        if (
            (request.method === "GET" || request.method === "HEAD") &&
            (url.pathname === "/docs" || url.pathname === "/docs/")
        ) {
            return Response.redirect("https://gen.pollinations.ai/docs", 301);
        }

        // Old image links (pollinations.ai/p/<prompt>, /prompt/<prompt>) still
        // arrive from sites that embed them. Netlify redirected them to the
        // image API until the move to Workers; keep sending them there.
        const legacyImage = url.pathname.match(/^\/(?:p|prompt)\/(.+)$/);
        if (
            legacyImage &&
            (request.method === "GET" || request.method === "HEAD")
        ) {
            return Response.redirect(
                `https://image.pollinations.ai/prompt/${legacyImage[1]}${url.search}`,
                301,
            );
        }

        const page = knownPage(url.pathname);
        if (
            page === "/" &&
            (request.method === "GET" || request.method === "HEAD") &&
            acceptsMarkdown(request.headers.get("accept") ?? "")
        ) {
            return new Response(
                request.method === "HEAD" ? null : HOME_MARKDOWN,
                {
                    headers: {
                        "Content-Type": "text/markdown; charset=utf-8",
                        Vary: "Accept",
                        // Cloudflare ignores Vary on cached responses: keep it private.
                        "Cache-Control": "private, max-age=3600",
                        Link: AGENT_LINKS,
                    },
                },
            );
        }

        // Known pages share the homepage shell. For everything else the asset
        // binding serves the file or the prebuilt 404 in one lookup.
        const assetRequest =
            page &&
            page !== "/" &&
            (request.method === "GET" || request.method === "HEAD")
                ? new Request(new URL("/", url), request)
                : request;
        let response = await env.ASSETS.fetch(assetRequest);
        // A bodyless 304 may omit Content-Type, but must still carry the
        // same Vary field as the selected homepage representation's 200.
        if (page === "/" && response.status === 304) {
            const validated = new Response(null, response);
            varyOnAccept(validated.headers);
            return validated;
        }
        const isHtml = response.headers
            .get("content-type")
            ?.includes("text/html");
        if (!isHtml) return response;
        if (!page) {
            if (response.status === 404) return response;
            // Direct visits to the generated 404 asset still represent a miss.
            // A validator for its body must not turn a missing page into a 304.
            if (response.status === 304) {
                response = await env.ASSETS.fetch(
                    new Request(url, { method: request.method }),
                );
            }
            return new Response(response.body, {
                status: 404,
                statusText: "Not Found",
                headers: response.headers,
            });
        }

        const meta = ROUTE_META[page];
        const canonical = `https://pollinations.ai${page === "/" ? "" : page}`;
        const jsonLd = getJsonLd(page);
        const htmlResponse = new Response(response.body, response);

        const rewriter = new HTMLRewriter().on("title", {
            element: (el) => el.setInnerContent(meta.title),
        });
        for (const [selector, content] of [
            ['meta[name="description"]', meta.description],
            ['meta[property="og:title"]', meta.title],
            ['meta[property="og:description"]', meta.description],
            ['meta[name="twitter:title"]', meta.title],
            ['meta[name="twitter:description"]', meta.description],
        ]) {
            rewriter.on(selector, {
                element: (el) => el.setAttribute("content", content),
            });
        }
        for (const [selector, attribute] of [
            ['link[rel="canonical"]', "href"],
            ['meta[property="og:url"]', "content"],
        ]) {
            rewriter.on(selector, {
                element: (el) => el.setAttribute(attribute, canonical),
            });
        }
        if (jsonLd) {
            rewriter.on("head", {
                element: (el) =>
                    el.append(
                        `<script data-route-meta type="application/ld+json">${jsonLd}</script>`,
                        { html: true },
                    ),
            });
        }
        htmlResponse.headers.set("Link", AGENT_LINKS);
        if (page === "/") varyOnAccept(htmlResponse.headers);
        return rewriter.transform(htmlResponse);
    },
};
