import { SOCIAL_LINKS } from "./copy/content/socialLinks";

type RouteMeta = { title: string; description: string };

export const ROUTE_META: Record<string, RouteMeta> = {
    "/": {
        title: "Pollinations.ai – AI API for Images, Text, Video & Audio",
        description:
            "One OpenAI-compatible API for image, text, video, audio, 3D, realtime and embedding models, plus agents and MCP tools. Open source, pay as you go.",
    },
    "/play": {
        title: "AI Playground: Images, Video, Audio, 3D and Chat | pollinations.ai",
        description:
            "Chat with agents or generate images, video, audio and 3D models in your browser using your own balance.",
    },
    "/apps": {
        title: "Apps Built with Pollinations | pollinations.ai",
        description:
            "Discover apps listed by the Pollinations community, from creative experiments to tools used at scale.",
    },
    "/community": {
        title: "Community | pollinations.ai",
        description:
            "Contribute to Pollinations, vote on ideas and meet the builders.",
    },
    "/terms": {
        title: "Terms | pollinations.ai",
        description: "Terms of service for pollinations.ai",
    },
    "/privacy": {
        title: "Privacy | pollinations.ai",
        description: "Privacy policy for pollinations.ai",
    },
    "/subprocessors": {
        title: "Service Providers | pollinations.ai",
        description: "Pollinations.ai service providers",
    },
    "/refunds": {
        title: "Refunds | pollinations.ai",
        description: "Refunds and cancellations policy for pollinations.ai",
    },
};

export const NOT_FOUND_META: RouteMeta = {
    title: "Page not found | pollinations.ai",
    description: "The requested page could not be found.",
};

// The known page a URL path shows, or undefined for the 404 page. The router
// matches paths in any case and with a trailing slash, so this must too.
export function knownPage(pathname: string): string | undefined {
    const path = (
        pathname !== "/" && pathname.endsWith("/")
            ? pathname.slice(0, -1)
            : pathname
    ).toLowerCase();
    return path in ROUTE_META ? path : undefined;
}

export function routeHead(path?: string) {
    const known = path ? ROUTE_META[path] : undefined;
    const meta = known ?? NOT_FOUND_META;
    const canonical = known
        ? `https://pollinations.ai${path === "/" ? "" : path}`
        : null;
    const jsonLd = path ? getJsonLd(path) : null;
    return {
        meta: [
            { title: meta.title },
            { name: "description", content: meta.description },
            { property: "og:title", content: meta.title },
            { property: "og:description", content: meta.description },
            { name: "twitter:title", content: meta.title },
            { name: "twitter:description", content: meta.description },
            ...(canonical ? [{ property: "og:url", content: canonical }] : []),
        ],
        links: canonical ? [{ rel: "canonical", href: canonical }] : [],
        scripts: jsonLd
            ? [{ type: "application/ld+json", children: jsonLd }]
            : [],
    };
}

export function getJsonLd(path: string): string | null {
    if (path === "/")
        return JSON.stringify({
            "@context": "https://schema.org",
            "@type": "Organization",
            name: "Pollinations.ai",
            alternateName: "Pollinations",
            legalName: "Myceli.AI OÜ",
            url: "https://pollinations.ai",
            logo: "https://pollinations.ai/icon-512.png",
            email: "hello@pollinations.ai",
            address: {
                "@type": "PostalAddress",
                streetAddress: "Tornimäe tn 5",
                postalCode: "10145",
                addressLocality: "Tallinn",
                addressRegion: "Harju maakond",
                addressCountry: "EE",
            },
            sameAs: [
                "https://github.com/pollinations",
                "https://discord.gg/k9F7SyTgqn",
                "https://x.com/pollinations_ai",
                SOCIAL_LINKS.linkedin.url,
                SOCIAL_LINKS.instagram.url,
                SOCIAL_LINKS.reddit.url,
            ],
            description: ROUTE_META["/"].description,
        });
    if (path === "/play")
        return JSON.stringify({
            "@context": "https://schema.org",
            "@type": "WebApplication",
            name: "Pollinations Play",
            url: "https://pollinations.ai/play",
            applicationCategory: "MultimediaApplication",
            description: ROUTE_META["/play"].description,
        });
    return null;
}
