import { z } from "zod";
import { fetchJson } from "../fetch.js";

const API_ROOT = "https://api.wordpress.org/plugins/info/1.2/";
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

const NAMED_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
};

function decodeEntity(match, decimal, hex, name) {
    if (decimal || hex) {
        const code = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
        try {
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        } catch {
            return match;
        }
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? match;
}

function stripHtml(value) {
    if (typeof value !== "string") return null;
    const text = value
        .replace(/<[^>]*>/g, " ")
        .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, decodeEntity)
        .replace(/\s+/g, " ")
        .trim();
    return text || null;
}

function truncate(text, max) {
    if (!text || text.length <= max) return text;
    return `${text.slice(0, max).trimEnd()}...`;
}

function textOrNull(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed || null;
}

function numberOrNull(value) {
    return Number.isFinite(value) ? value : null;
}

function httpUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:"
            ? url.href
            : null;
    } catch {
        return null;
    }
}

export async function wordpressPlugin({ slug }) {
    if (!SLUG.test(slug))
        throw new Error('Use a WordPress.org plugin slug such as "akismet".');
    const url = new URL(API_ROOT);
    url.searchParams.set("action", "plugin_information");
    url.searchParams.set("request[slug]", slug);
    let data;
    try {
        data = await fetchJson(url);
    } catch (error) {
        if (/HTTP 404\b/.test(error.message))
            throw new Error(`WordPress.org has no plugin with slug "${slug}".`);
        throw error;
    }
    if (
        !data ||
        typeof data !== "object" ||
        data.error ||
        typeof data.name !== "string"
    )
        throw new Error("WordPress.org returned an unexpected response.");
    const description = stripHtml(data.sections?.description);
    const tags = (
        data.tags && typeof data.tags === "object"
            ? Object.values(data.tags)
            : []
    )
        .filter((tag) => typeof tag === "string" && tag.trim())
        .slice(0, 20);
    return {
        slug: data.slug ?? slug,
        name: data.name,
        version: textOrNull(data.version),
        author: stripHtml(data.author),
        authorProfile: httpUrl(data.author_profile),
        description: truncate(description, 300),
        rating: numberOrNull(data.rating),
        numRatings: numberOrNull(data.num_ratings),
        activeInstalls: numberOrNull(data.active_installs),
        requires: textOrNull(data.requires),
        tested: textOrNull(data.tested),
        requiresPhp: textOrNull(data.requires_php),
        lastUpdated: textOrNull(data.last_updated),
        added: textOrNull(data.added),
        homepage: httpUrl(data.homepage),
        supportUrl: httpUrl(data.support_url),
        downloadLink: httpUrl(data.download_link),
        tags,
        wordpressUrl: `https://wordpress.org/plugins/${encodeURIComponent(data.slug ?? slug)}/`,
    };
}

export const wordpressTools = [
    [
        "wordpress_plugin",
        "Look up a plugin on WordPress.org by its exact slug, e.g. akismet or woocommerce. Returns the name, version, author, short description, rating, active installs, WordPress and PHP requirements, last update, tags and links. The WordPress.org directory covers free plugins hosted there; commercial and custom plugins are not listed. No key needed.",
        {
            slug: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .regex(
                    SLUG,
                    'Use a lowercase WordPress.org plugin slug such as "akismet".',
                )
                .describe(
                    'Exact plugin slug from its wordpress.org/plugins/<slug>/ URL, e.g. "akismet"',
                ),
        },
        wordpressPlugin,
    ],
];
