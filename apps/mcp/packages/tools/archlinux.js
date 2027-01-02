import { z } from "zod";
import { fetchJson } from "../fetch.js";

const SEARCH_ROOT = "https://archlinux.org/packages/search/json/";
// Official Arch package names are lowercase and use letters, digits and @ . _ + -.
const PACKAGE_NAME = /^[a-z0-9@._+-]{1,100}$/;

function stringList(value) {
    const items = Array.isArray(value) ? value : value == null ? [] : [value];
    return items
        .map((item) => (typeof item === "string" ? item : String(item)))
        .filter(Boolean);
}

function numberOrNull(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function versionOf(pkg) {
    const epoch = Number(pkg.epoch);
    const prefix = Number.isFinite(epoch) && epoch > 0 ? `${epoch}:` : "";
    return `${prefix}${pkg.pkgver ?? ""}-${pkg.pkgrel ?? ""}`;
}

function formatPackage(pkg) {
    const repo = pkg.repo ?? null;
    const arch = pkg.arch ?? null;
    const name = pkg.pkgname ?? null;
    return {
        name,
        base: pkg.pkgbase ?? null,
        version: versionOf(pkg),
        description: pkg.pkgdesc ?? null,
        repo,
        arch,
        url: pkg.url ?? null,
        licenses: stringList(pkg.licenses),
        groups: stringList(pkg.groups),
        provides: stringList(pkg.provides),
        depends: stringList(pkg.depends),
        optionalDepends: stringList(pkg.optdepends),
        conflicts: stringList(pkg.conflicts),
        replaces: stringList(pkg.replaces),
        maintainers: stringList(pkg.maintainers),
        packager: pkg.packager ?? null,
        compressedSize: numberOrNull(pkg.compressed_size),
        installedSize: numberOrNull(pkg.installed_size),
        buildDate: pkg.build_date ?? null,
        lastUpdate: pkg.last_update ?? null,
        flaggedDate: pkg.flag_date ?? null,
        packageUrl:
            repo && arch && name
                ? `https://archlinux.org/packages/${encodeURIComponent(repo)}/${encodeURIComponent(arch)}/${encodeURIComponent(name)}/`
                : null,
    };
}

export const archLinuxTools = [
    [
        "archlinux_package",
        "Look up an official Arch Linux package by exact name, or search package names and descriptions by keyword. Returns the current version (with epoch when present), repository, architecture, description, project URL, licences, groups, provides, dependencies, optional dependencies, conflicts, replaces, maintainers, packager, compressed and installed sizes, build and update dates, flag date and the package page URL. Covers official repositories such as core, extra, multilib and testing; it does not search the AUR or install packages. Public metadata; no key is needed and nothing of the caller is forwarded.",
        {
            name: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "Exact lowercase package name, for example firefox or python-requests.",
                ),
            query: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "Keyword to search package names and descriptions, for example image viewer.",
                ),
            limit: z.number().int().min(1).max(20).default(10),
        },
        async ({ name, query, limit }) => {
            if (Boolean(name) === Boolean(query))
                throw new Error("Provide exactly one of name or query.");
            if (name && !PACKAGE_NAME.test(name))
                throw new Error(
                    "An Arch Linux package name uses lowercase letters, digits and @ . _ + -, with no spaces.",
                );
            const params = new URLSearchParams();
            if (name) params.set("name", name);
            else params.set("q", query);
            params.set("limit", String(limit));
            const payload = await fetchJson(`${SEARCH_ROOT}?${params}`);
            if (payload?.valid === false || !Array.isArray(payload?.results))
                throw new Error(
                    "Arch Linux package search rejected the request.",
                );
            const results = payload.results;
            if (name && results.length === 0)
                throw new Error(
                    `Arch Linux has no official package named ${name}.`,
                );
            const total = Number(payload.count);
            return {
                lookup: name ? { name } : { query },
                total: Number.isFinite(total) ? total : results.length,
                results: results.slice(0, limit).map(formatPackage),
            };
        },
    ],
];
