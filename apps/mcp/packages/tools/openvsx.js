import { z } from "zod";
import { fetchJson } from "../fetch.js";

const ID =
    /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;

function textOrNull(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed || null;
}

function truncate(value, max) {
    if (!value || value.length <= max) return value;
    return `${value.slice(0, max).trimEnd()}...`;
}

function numberOrNull(value) {
    return Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
    return typeof value === "boolean" ? value : null;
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

function stringArray(value, max = 20) {
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry) => typeof entry === "string" && entry.trim())
        .map((entry) => truncate(entry.trim(), 80))
        .slice(0, max);
}

export async function openVsxExtension({ id }) {
    const match = ID.exec(String(id).trim());
    if (!match)
        throw new Error(
            'Use an Open VSX extension id in namespace/name form, such as "vscodevim/vim".',
        );
    const [, namespace, name] = match;
    const url = new URL(
        `https://open-vsx.org/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
    );
    let data;
    try {
        data = await fetchJson(url);
    } catch (error) {
        if (/HTTP 404\b/.test(error.message))
            throw new Error(
                `Open VSX has no extension with id "${namespace}/${name}".`,
            );
        throw error;
    }
    if (
        !data ||
        typeof data !== "object" ||
        data.error ||
        typeof data.namespace !== "string" ||
        typeof data.name !== "string" ||
        typeof data.version !== "string"
    )
        throw new Error("Open VSX returned an unexpected response.");
    const publisher = data.publishedBy;
    return {
        id: `${data.namespace}.${data.name}`,
        namespace: data.namespace,
        name: data.name,
        displayName: truncate(textOrNull(data.displayName), 200),
        version: data.version,
        description: truncate(textOrNull(data.description), 300),
        verified: booleanOrNull(data.verified),
        publisher:
            publisher && typeof publisher === "object"
                ? {
                      login: textOrNull(publisher.loginName),
                      name: textOrNull(publisher.fullName),
                      provider: textOrNull(publisher.provider),
                      homepage: httpUrl(publisher.homepage),
                  }
                : null,
        downloadCount: numberOrNull(data.downloadCount),
        averageRating: numberOrNull(data.averageRating),
        reviewCount: numberOrNull(data.reviewCount),
        license: textOrNull(data.license),
        engine: textOrNull(data.engines?.vscode),
        preRelease: booleanOrNull(data.preRelease),
        deprecated: booleanOrNull(data.deprecated),
        timestamp: textOrNull(data.timestamp),
        homepage: httpUrl(data.homepage),
        repository: httpUrl(data.repository),
        bugs: httpUrl(data.bugs),
        downloadUrl: httpUrl(data.files?.download ?? data.downloads?.universal),
        categories: stringArray(data.categories),
        tags: stringArray(data.tags),
        openVsxUrl: `https://open-vsx.org/extension/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
    };
}

export const openVsxTools = [
    [
        "openvsx_extension",
        "Look up an extension on the open-source Open VSX registry by its namespace/name id, e.g. vscodevim/vim. Returns the latest version, publisher, description, verification, download count, rating, engine requirement, categories, tags and links. Open VSX hosts VS Code-compatible extensions separately from the Microsoft Marketplace, so paid or Microsoft-only extensions may not be listed. No key needed.",
        {
            id: z
                .string()
                .trim()
                .min(1)
                .max(201)
                .regex(
                    /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
                    'Use an Open VSX extension id in namespace/name form, such as "vscodevim/vim".',
                )
                .describe(
                    "Exact namespace/name extension id from its open-vsx.org/extension/<namespace>/<name> URL",
                ),
        },
        openVsxExtension,
    ],
];
