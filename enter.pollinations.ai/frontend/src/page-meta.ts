import type { FileRoutesByFullPath } from "./routeTree.gen";

// Keep the built page HTML and dashboard navigation on the same page identity.
// The generated route type makes adding a page require an entry here.
export const PAGE_TITLES: Record<keyof FileRoutesByFullPath, string> = {
    "/": "Dashboard",
    "/news": "News",
    "/help": "Help",
    "/models": "Models",
    "/agents": "Agents & MCP",
    "/quests": "Quests",
    "/account": "Account",
    "/activity": "Activity",
    "/media": "Media",
    "/keys": "Keys",
    "/my-apps": "My listings",
    "/my-models": "My listings",
    "/pollen": "Credits",
    "/sandboxes": "Sandboxes",
    "/sign-in": "Sign in",
    "/app/sign-in": "Sign in",
    "/authorize": "Allow this app",
    "/device": "Allow your device",
    "/edit-key": "Edit access",
    "/error": "Sign in",
    "/merge": "Merge accounts",
    "/grant": "Allow access",
    "/top-up": "Top-up",
    "/privacy": "Privacy",
    "/terms": "Terms",
    "/refunds": "Refunds",
};

export const NOT_FOUND_META = {
    title: "Page not found | pollinations.ai",
    description: "The requested page could not be found.",
    canonical: null,
};

// Longer search titles for public pages; navigation keeps PAGE_TITLES.
const SEARCH_TITLES: Partial<Record<keyof FileRoutesByFullPath, string>> = {
    "/help": "Help and FAQ on API keys, pricing and Quests",
    "/models": "AI Models and Pricing: Image, Text, Video, Audio",
};

export function pageTitle(path: keyof FileRoutesByFullPath) {
    return `${SEARCH_TITLES[path] ?? PAGE_TITLES[path]} | pollinations.ai`;
}

const DESCRIPTIONS: Partial<Record<keyof FileRoutesByFullPath, string>> = {
    "/news":
        "See Pollinations product updates and the changelog for models and API endpoints.",
    "/help":
        "Get started with Pollinations, earn credits through Quests, compare model prices, manage API keys and fix problems with requests or payments.",
    "/models":
        "Browse Pollinations models, capabilities, and pricing for image, text, video, and audio generation.",
    "/agents":
        "Browse Pollinations agents, which you call like any text model, and hosted MCP servers for any Model Context Protocol client.",
    "/sandboxes":
        "Cloud Linux computers on E2B or Azure that you open with SSH or VS Code, billed to your Pollinations balance.",
    "/quests":
        "Explore Pollinations community quests and earn credits by contributing apps, tools, and improvements.",
};

export function pageMeta(pathname: string) {
    const path = (pathname.replace(/\/$/, "") || "/").toLowerCase();
    if (!Object.hasOwn(PAGE_TITLES, path)) return undefined;
    const page = path as keyof FileRoutesByFullPath;
    return {
        title: pageTitle(page),
        description:
            DESCRIPTIONS[page] ??
            "Pollinations dashboard for AI generation APIs. Create API keys, track usage, monitor your balance, and connect apps across image, text, video, and audio.",
        canonical: `https://enter.pollinations.ai${page === "/" ? "" : page}`,
    };
}

type PageMeta =
    | NonNullable<ReturnType<typeof pageMeta>>
    | typeof NOT_FOUND_META;

// [tag, key, name, attribute, value]; a null value removes the tag.
export function metaTags(meta: PageMeta) {
    return [
        ["link", "rel", "canonical", "href", meta.canonical],
        ["meta", "property", "og:url", "content", meta.canonical],
        ["meta", "property", "og:title", "content", meta.title],
        ["meta", "name", "twitter:title", "content", meta.title],
        ["meta", "name", "description", "content", meta.description],
        ["meta", "property", "og:description", "content", meta.description],
        ["meta", "name", "twitter:description", "content", meta.description],
    ] as const;
}

const escapeHtml = (value: string) =>
    value
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;");

// The build writes a copy of index.html per page (and 404.html) so crawlers
// see each page's tags without running JavaScript. A missing tag fails the
// build instead of shipping the homepage's metadata.
export function pageHtml(html: string, meta: PageMeta, content?: string) {
    const swap = (pattern: RegExp, tag: string) => {
        if (!pattern.test(html))
            throw new Error(`index.html has no ${pattern}`);
        html = html.replace(pattern, () => tag);
    };
    swap(/<title>[^<]*<\/title>/, `<title>${escapeHtml(meta.title)}</title>`);
    for (const [tag, key, name, attribute, value] of metaTags(meta))
        swap(
            new RegExp(`<${tag} ${key}="${name}"[^>]*>`),
            value === null
                ? ""
                : `<${tag} ${key}="${name}" ${attribute}="${escapeHtml(value)}">`,
        );
    if (content)
        swap(/<div id="root"><\/div>/, `<div id="root">${content}</div>`);
    return html;
}
