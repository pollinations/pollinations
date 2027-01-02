import { z } from "zod";
import { fetchJson } from "../fetch.js";

const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;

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

export async function cpanModule({ module }) {
    const moduleName = String(module).trim();
    if (!MODULE_NAME.test(moduleName))
        throw new Error(
            'Use a Perl module name such as "Test::More" or "Moose".',
        );
    const url = `https://fastapi.metacpan.org/v1/module/${encodeURIComponent(moduleName)}`;
    let data;
    try {
        data = await fetchJson(url);
    } catch (error) {
        if (/HTTP 404\b/.test(error.message))
            throw new Error(`CPAN has no module with name "${moduleName}".`);
        throw error;
    }
    if (
        !data ||
        typeof data !== "object" ||
        data.error ||
        typeof data.distribution !== "string" ||
        typeof data.version !== "string"
    )
        throw new Error("MetaCPAN returned an unexpected response.");
    return {
        module: moduleName,
        distribution: data.distribution,
        version: data.version,
        abstract: truncate(textOrNull(data.abstract), 300),
        description: truncate(textOrNull(data.description), 300),
        author: textOrNull(data.author),
        release: textOrNull(data.release),
        date: textOrNull(data.date),
        status: textOrNull(data.status),
        maturity: textOrNull(data.maturity),
        deprecated: booleanOrNull(data.deprecated),
        indexed: booleanOrNull(data.indexed),
        downloadUrl: httpUrl(data.download_url),
        favorites: numberOrNull(data.dist_fav_count),
        sloc: numberOrNull(data.sloc),
        metaCpanUrl: `https://metacpan.org/pod/${encodeURIComponent(moduleName)}`,
    };
}

export const cpanTools = [
    [
        "cpan_module",
        "Look up a Perl module on CPAN through MetaCPAN by its module name, e.g. Test::More or Moose. Returns the distribution, latest indexed version, abstract, author, release date, maturity, status, source download link and MetaCPAN documentation link. Covers modules indexed by MetaCPAN; private or unindexed distributions are not listed. No key needed.",
        {
            module: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .regex(
                    MODULE_NAME,
                    'Use a Perl module name such as "Test::More" or "Moose".',
                )
                .describe(
                    "Perl module name using :: separators, e.g. Test::More",
                ),
        },
        cpanModule,
    ],
];
