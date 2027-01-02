import { prerelease, rcompare, valid } from "semver";
import { z } from "zod";
import { fetchJson, fetchText } from "../fetch.js";

// Older PyPI packages name their licence only in a classifier, and some put the
// whole licence text in `license`.
function pypiLicense({ license_expression, license, classifiers }) {
    const named = classifiers
        ?.filter((c) => c.startsWith("License :: "))
        .map((c) => c.split(" :: ").at(-1))
        .join(", ");
    // setuptools wrote UNKNOWN when the package declared no license.
    const declared =
        license?.trim().toUpperCase() === "UNKNOWN" ? undefined : license;
    const short = declared?.length <= 100 && declared;
    return license_expression || short || named || license;
}

// Registry metadata selection from xiaotian1171 (#17699).
export async function lookup({ ecosystem, name, version }) {
    const patterns = {
        npm: /^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/,
        pypi: /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/,
        crates: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
        rubygems: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
        // Go path elements allow letters, digits and -._~ but cannot start with a dot.
        golang: /^[A-Za-z0-9][-A-Za-z0-9_.]*(?:\/[-A-Za-z0-9_~][-A-Za-z0-9_.~]*)*$/,
        // groupId:artifactId, with no empty or traversal segment in the group path.
        maven: /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)*:[A-Za-z0-9][A-Za-z0-9._-]*$/,
        // repository/chart, or a bare chart name resolved through the search index.
        helm: /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/,
        packagist:
            /^[a-z0-9]+(?:[_.-][a-z0-9]+)*\/[a-z0-9]+(?:[_.-][a-z0-9]+)*$/,
        pubdev: /^[a-z_][a-z0-9_]{0,63}$/,
        homebrew: /^(?!.*\.\.)[a-z0-9][a-z0-9+_@.-]{0,127}$/,
        clojars:
            /^(?!.*\.\.)[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?(?:\/[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?)?$/,
        cran: /^(?!.*\.\.)[A-Za-z][A-Za-z0-9.]{0,63}[A-Za-z0-9]$/,
        hex: /^[a-z][a-z0-9_]{0,63}$/,
    };
    if (!patterns[ecosystem].test(name))
        throw new Error(`Invalid ${ecosystem} package name`);
    const encoded = encodeURIComponent(name);
    if (ecosystem === "npm") {
        const data = await fetchJson(
            `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version ?? "latest")}`,
        );
        return {
            ecosystem,
            name: data.name,
            version: data.version,
            description: data.description,
            license: data.license,
            homepage: data.homepage,
            repository: data.repository,
            engines: data.engines,
            os: data.os,
            cpu: data.cpu,
            dependencies: data.dependencies ?? {},
            optionalDependencies: data.optionalDependencies,
            peerDependencies: data.peerDependencies,
            peerDependenciesMeta: data.peerDependenciesMeta,
            deprecated: data.deprecated,
            registryUrl: `https://www.npmjs.com/package/${encoded}/v/${encodeURIComponent(data.version)}`,
        };
    }
    if (ecosystem === "pypi") {
        const data = await fetchJson(
            `https://pypi.org/pypi/${encoded}/${version ? `${encodeURIComponent(version)}/` : ""}json`,
            undefined,
            // Without a version PyPI lists every file ever released: about
            // 10 MB for aiohttp and grpcio.
            16,
        );
        const info = data.info;
        return {
            ecosystem,
            name: info.name,
            version: info.version,
            description: info.summary,
            license: pypiLicense(info),
            projectUrls: info.project_urls,
            requiresPython: info.requires_python,
            dependencies: info.requires_dist,
            yanked: info.yanked,
            yankedReason: info.yanked_reason,
            registryUrl:
                info.package_url ?? `https://pypi.org/project/${encoded}/`,
        };
    }
    if (ecosystem === "rubygems") {
        const data = await fetchJson(
            version
                ? `https://rubygems.org/api/v2/rubygems/${encoded}/versions/${encodeURIComponent(version)}.json`
                : `https://rubygems.org/api/v1/gems/${encoded}.json`,
        );
        const resolved = data.version ?? data.number;
        return {
            ecosystem,
            name: data.name,
            version: resolved,
            description: data.info,
            licenses: data.licenses,
            homepage: data.homepage_uri,
            repository: data.source_code_uri,
            documentation: data.documentation_uri,
            platform: data.platform,
            downloads: data.downloads,
            versionDownloads: data.version_downloads,
            yanked: data.yanked,
            dependencies: data.dependencies,
            registryUrl: `https://rubygems.org/gems/${encodeURIComponent(data.name)}/versions/${encodeURIComponent(resolved)}`,
        };
    }
    if (ecosystem === "packagist") {
        const [vendor, pkg] = name.split("/");
        const data = await fetchJson(
            `https://packagist.org/p2/${encodeURIComponent(vendor)}/${encodeURIComponent(pkg)}.json`,
        );
        // p2 lists are minified: only the first entry is complete, each later one
        // lists the fields that changed and "__unset" removes a field, as in
        // Composer's MetadataMinifier::expand.
        let previous = {};
        const versions = (data.packages?.[name] ?? []).map((entry) => {
            previous = { ...previous, ...entry };
            for (const [key, value] of Object.entries(previous))
                if (value === "__unset") delete previous[key];
            return previous;
        });
        if (versions.length === 0)
            throw new Error(`Packagist package ${name} not found`);
        // Tags are spelled v8.1.11 or 8.1.11; accept either for an exact version.
        const bare = (value) => value.replace(/^v/, "");
        // Composer allows tags such as 2.1 that semver rejects, so stable
        // releases are ranked by version_normalized: four numbers (3.2.0.0),
        // or -patchN on a stable patch release, which ranks above its base.
        // Prereleases carry other suffixes such as -RC1.
        const numbers = (v) =>
            v.version_normalized
                .replace(/-patch(\d*)$/, (_, n) => `.${Number(n) + 1}`)
                .split(".")
                .map(Number);
        const byNewest = (a, b) => {
            const x = numbers(a);
            const y = numbers(b);
            for (let k = 0; k < 5; k++)
                if (x[k] !== y[k]) return (y[k] ?? 0) - (x[k] ?? 0);
            return 0;
        };
        const selected = version
            ? versions.find((v) => bare(v.version) === bare(version))
            : versions
                  .filter((v) =>
                      /^\d+(\.\d+){3}(-patch\d*)?$/.test(v.version_normalized),
                  )
                  .sort(byNewest)[0] || versions[0];
        if (!selected)
            throw new Error(
                `Packagist version ${version} not found for ${name}`,
            );
        return {
            ecosystem,
            name: selected.name,
            version: selected.version,
            description: selected.description,
            license: selected.license,
            homepage: selected.homepage,
            source: selected.source,
            dependencies: selected.require ?? {},
            requireDev: selected["require-dev"] ?? {},
            suggest: selected.suggest,
            registryUrl: `https://packagist.org/packages/${encodeURIComponent(vendor)}/${encodeURIComponent(pkg)}`,
        };
    }
    if (ecosystem === "homebrew") {
        if (version !== undefined)
            throw new Error(
                "Homebrew formula lookup only returns the current formula version; omit version",
            );
        const data = await fetchJson(
            `https://formulae.brew.sh/api/formula/${encoded}.json`,
        );
        return {
            ecosystem,
            name: data.name,
            fullName: data.full_name,
            version: data.versions?.stable,
            revision: data.revision,
            description: data.desc,
            license: data.license,
            homepage: data.homepage,
            tap: data.tap,
            dependencies: data.dependencies ?? [],
            buildDependencies: data.build_dependencies ?? [],
            deprecated: Boolean(data.deprecated),
            deprecationReason: data.deprecation_reason ?? undefined,
            disabled: Boolean(data.disabled),
            registryUrl: `https://formulae.brew.sh/formula/${encodeURIComponent(data.name)}`,
        };
    }
    if (ecosystem === "golang") {
        // The Go proxy writes each capital as "!" plus the lowercase letter.
        const goEscape = (value) =>
            encodeURIComponent(
                value.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`),
            );
        const base = `https://proxy.golang.org/${name.split("/").map(goEscape).join("/")}`;
        const info = await fetchJson(
            version
                ? `${base}/@v/${goEscape(version)}.info`
                : `${base}/@latest`,
        );
        return {
            ecosystem,
            name,
            version: info.Version,
            time: info.Time,
            origin: info.Origin ?? null,
            goMod: await fetchText(`${base}/@v/${goEscape(info.Version)}.mod`),
            registryUrl: `https://pkg.go.dev/${name}@${encodeURIComponent(info.Version)}`,
        };
    }
    if (ecosystem === "pubdev") {
        const data = await fetchJson(`https://pub.dev/api/packages/${encoded}`);
        const target = version
            ? data.versions?.find((v) => v.version === version)
            : data.latest;
        if (!target) throw new Error("pub.dev package version not found");
        const pubspec = target.pubspec ?? {};
        return {
            ecosystem,
            name: data.name,
            version: target.version,
            description: pubspec.description ?? null,
            homepage: pubspec.homepage ?? null,
            repository: pubspec.repository ?? null,
            environment: pubspec.environment ?? null,
            dependencies: pubspec.dependencies ?? {},
            isDiscontinued: Boolean(data.isDiscontinued),
            registryUrl: `https://pub.dev/packages/${encoded}/versions/${encodeURIComponent(target.version)}`,
        };
    }
    if (ecosystem === "clojars") {
        if (version)
            throw new Error(
                "Clojars artifact lookup returns the latest release and recent versions; omit version",
            );
        const [group, artifact = group] = name.split("/");
        const data = await fetchJson(
            `https://clojars.org/api/artifacts/${encodeURIComponent(group)}/${encodeURIComponent(artifact)}`,
        );
        return {
            ecosystem,
            name: `${data.group_name}/${data.jar_name}`,
            group: data.group_name,
            artifact: data.jar_name,
            version: data.latest_release ?? data.latest_version,
            description: data.description,
            homepage: data.homepage,
            downloads: data.downloads,
            recentVersions: (data.recent_versions ?? [])
                .slice(0, 10)
                .map((v) => v.version),
            registryUrl: `https://clojars.org/${encodeURIComponent(data.group_name)}/${encodeURIComponent(data.jar_name)}`,
        };
    }
    if (ecosystem === "cran") {
        const data = await fetchJson(
            `https://crandb.r-pkg.org/${encoded}${version ? `/${encodeURIComponent(version)}` : ""}`,
        );
        return {
            ecosystem,
            name: data.Package,
            version: data.Version,
            title: data.Title,
            description: data.Description,
            license: data.License,
            maintainer: data.Maintainer,
            url: data.URL,
            depends: data.Depends,
            imports: data.Imports,
            publishedAt: data["Date/Publication"],
            registryUrl: `https://cran.r-project.org/package=${encoded}`,
        };
    }
    if (ecosystem === "hex") {
        if (version) {
            const release = await fetchJson(
                `https://hex.pm/api/packages/${encoded}/releases/${encodeURIComponent(version)}`,
            );
            return {
                ecosystem,
                name,
                version: release.version,
                hasDocs: release.has_docs,
                retirement: release.retirement ?? undefined,
                requirements: release.requirements,
                insertedAt: release.inserted_at,
                registryUrl:
                    release.html_url ??
                    `https://hex.pm/packages/${encoded}/${encodeURIComponent(release.version)}`,
            };
        }
        const data = await fetchJson(`https://hex.pm/api/packages/${encoded}`);
        return {
            ecosystem,
            name: data.name,
            version:
                data.latest_stable_version ??
                data.latest_version ??
                data.releases?.[0]?.version,
            latestVersion: data.latest_version,
            description: data.meta?.description,
            licenses: data.meta?.licenses ?? [],
            links: data.meta?.links,
            downloads: data.downloads,
            updatedAt: data.updated_at,
            registryUrl: data.html_url ?? `https://hex.pm/packages/${encoded}`,
        };
    }
    if (ecosystem === "maven") {
        const [group, artifact] = name.split(":");
        // Maven Central's search index lags behind the repository (for guava it still
        // reported 33.4.8-jre when 33.8.0-jre was out), so read the version list the
        // repository itself publishes next to the artifact.
        const path = `${group
            .split(".")
            .map((part) => encodeURIComponent(part))
            .join("/")}/${encodeURIComponent(artifact)}`;
        let xml;
        try {
            xml = await fetchText(
                `https://repo1.maven.org/maven2/${path}/maven-metadata.xml`,
            );
        } catch (error) {
            if (/HTTP 404/.test(String(error?.message)))
                throw new Error(
                    `Maven Central has no artifact ${group}:${artifact}.`,
                );
            throw error;
        }
        const field = (tag) =>
            xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`))?.[1] ?? null;
        const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(
            (match) => match[1],
        );
        const latest = field("latest");
        const release = field("release");
        const resolved = version ?? release ?? latest;
        if (!resolved)
            throw new Error(
                `Maven Central lists no version for ${group}:${artifact}.`,
            );
        if (!versions.includes(resolved))
            throw new Error(
                `Maven Central lists ${versions.length} versions of ${group}:${artifact} and none is ${resolved}.`,
            );
        return {
            ecosystem,
            name: `${group}:${artifact}`,
            groupId: group,
            artifactId: artifact,
            version: resolved,
            latestVersion: latest,
            releaseVersion: release,
            isSnapshot: resolved.endsWith("-SNAPSHOT"),
            versionCount: versions.length,
            recentVersions: versions.slice(-20).reverse(),
            lastUpdated: field("lastUpdated"),
            registryUrl: `https://central.sonatype.com/artifact/${encodeURIComponent(group)}/${encodeURIComponent(artifact)}/${encodeURIComponent(resolved)}`,
        };
    }
    if (ecosystem === "helm") {
        // Artifact Hub indexes every public Helm repository, so the repository is
        // part of the name. A bare chart name is resolved through its search index
        // when exactly one repository publishes that chart.
        let repository;
        let chart;
        if (name.includes("/")) {
            [repository, chart] = name.split("/");
        } else {
            const limit = 20;
            const found = await fetchJson(
                `https://artifacthub.io/api/v1/packages/search?ts_query_web=${encodeURIComponent(name)}&kind=0&limit=${limit}`,
            );
            const matches = (found.packages ?? []).filter(
                (entry) => entry.name === name && entry.repository?.name,
            );
            if (matches.length === 1) {
                chart = name;
                repository = matches[0].repository.name;
            } else if (!matches.length) {
                throw new Error(
                    `Artifact Hub has no Helm chart named ${name}.`,
                );
            } else {
                const names = matches
                    .slice(0, 3)
                    .map((entry) => `${entry.repository.name}/${name}`)
                    .join(", ");
                const count =
                    matches.length === limit ? `${limit}+` : matches.length;
                throw new Error(
                    `Artifact Hub lists ${count} Helm charts named ${name}; pass repository/chart, for example ${names}.`,
                );
            }
        }
        let data;
        try {
            data = await fetchJson(
                `https://artifacthub.io/api/v1/packages/helm/${encodeURIComponent(repository)}/${encodeURIComponent(chart)}`,
            );
        } catch (error) {
            if (/HTTP 404/.test(String(error?.message)))
                throw new Error(
                    `Artifact Hub has no Helm chart ${repository}/${chart}.`,
                );
            throw error;
        }
        const versions = (data.available_versions ?? []).filter(
            (entry) => entry?.version,
        );
        // Charts are published out of order (backports, retracted builds), so the
        // default is the newest stable semver version rather than the API's latest.
        const newestStable = versions
            .map((entry) => entry.version)
            .filter((candidate) => valid(candidate) && !prerelease(candidate))
            .sort(rcompare)[0];
        const resolved = version ?? newestStable ?? data.version;
        const release = versions.find((entry) => entry.version === resolved);
        if (!release)
            throw new Error(
                `Artifact Hub lists ${versions.length} versions of ${repository}/${chart} and none is ${resolved}.`,
            );
        return {
            ecosystem,
            name: data.name ?? chart,
            repository: data.repository?.name ?? repository,
            repositoryUrl: data.repository?.url,
            version: resolved,
            appVersion: release.app_version ?? data.app_version,
            description: data.description,
            license: data.license ?? undefined,
            homeUrl: data.home_url,
            keywords: data.keywords,
            kubeVersion: data.kube_version ?? undefined,
            deprecated: data.deprecated === true ? true : undefined,
            prerelease: release.prerelease === true ? true : undefined,
            containsSecurityUpdates:
                release.contains_security_updates === true ? true : undefined,
            signed: data.signed === true ? true : undefined,
            contentUrl: data.content_url,
            maintainers: [
                ...new Set((data.maintainers ?? []).map((owner) => owner.name)),
            ]
                .filter(Boolean)
                .slice(0, 5),
            versionCount: versions.length,
            recentVersions: [...versions]
                .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
                .slice(0, 10)
                .map((entry) => entry.version),
            publishedAt: release.ts
                ? new Date(release.ts * 1000).toISOString()
                : undefined,
            registryUrl: `https://artifacthub.io/packages/helm/${encodeURIComponent(data.repository?.name ?? repository)}/${encodeURIComponent(data.name ?? chart)}`,
        };
    }
    // crates.io asks clients to prefer its unlimited sparse index to the 1 rps API.
    const lower = name.toLowerCase();
    const index = (crate) => {
        const path =
            crate.length < 3
                ? `${crate.length}/${crate}`
                : crate.length === 3
                  ? `3/${crate[0]}/${crate}`
                  : `${crate.slice(0, 2)}/${crate.slice(2, 4)}/${crate}`;
        return fetchText(`https://index.crates.io/${path}`);
    };
    // crates.io treats - and _ as the same, but its index has only the
    // published spelling. Rust code writes async-trait as async_trait.
    const other = lower.includes("_")
        ? lower.replaceAll("_", "-")
        : lower.replaceAll("-", "_");
    const releases = (
        await index(lower).catch((error) => {
            if (other === lower || !error.message.endsWith("HTTP 404"))
                throw error;
            return index(other);
        })
    )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const selected = version
        ? releases.find((r) => r.vers === version)
        : releases
              .filter((r) => !r.yanked && valid(r.vers) && !prerelease(r.vers))
              .sort((a, b) => rcompare(a.vers, b.vers))[0];
    if (!selected)
        throw new Error(
            version
                ? "Crate version not found"
                : "No non-yanked stable release; request an exact version",
        );
    return {
        ecosystem,
        name: selected.name,
        version: selected.vers,
        rustVersion: selected.rust_version,
        dependencies: selected.deps,
        features: { ...selected.features, ...selected.features2 },
        yanked: selected.yanked,
        registryUrl: `https://crates.io/crates/${encodeURIComponent(selected.name)}/${encodeURIComponent(selected.vers)}`,
    };
}
export const packageTools = [
    [
        "package_lookup",
        "Read live npm/PyPI/RubyGems/Packagist (PHP)/pub.dev (Dart)/Homebrew formula/Clojars (Clojure)/CRAN (R)/Hex.pm (Elixir/Erlang) metadata, Maven Central versions for Java/Kotlin/Java artifacts, Artifact Hub metadata for Helm charts, Go module proxy info and go.mod, or crates.io sparse-index versions, dependencies and runtime requirements. Default: npm latest tag, PyPI latest, RubyGems current version, Maven Central release version, Helm newest stable chart version, Go latest, Rust highest non-yanked stable version, PHP highest stable version, pub.dev latest, Homebrew current formula version (version parameter not supported for homebrew), Clojars latest release and recent versions (omit version), CRAN latest version, Hex latest stable version. Rust descriptive metadata (license/homepage) is at registryUrl. Maven artifacts are named groupId:artifactId. Helm charts are named repository/chart, or a bare chart name when only one repository publishes it. Does not install or execute packages.",
        {
            ecosystem: z
                .enum([
                    "npm",
                    "pypi",
                    "crates",
                    "rubygems",
                    "maven",
                    "helm",
                    "golang",
                    "packagist",
                    "pubdev",
                    "homebrew",
                    "clojars",
                    "cran",
                    "hex",
                ])
                .default("npm"),
            name: z.string().trim().min(1).max(214),
            version: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .regex(/^[A-Za-z0-9][A-Za-z0-9.+!_-]*$/)
                .optional()
                .describe(
                    "Exact version, or an npm dist-tag; Maven versions are exact, for example 33.4.8-jre",
                ),
        },
        lookup,
    ],
    [
        "package_downloads",
        "Read npm download counts for a package per day over a period: last-day, last-week, last-month, last-year, or a custom YYYY-MM-DD:YYYY-MM-DD range (npm caps ranges at 18 months). npm packages only.",
        {
            name: z.string().trim().min(1).max(214),
            range: z
                .string()
                .trim()
                .regex(
                    /^(last-(day|week|month|year)|\d{4}-\d{2}-\d{2}:\d{4}-\d{2}-\d{2})$/,
                )
                .default("last-week"),
        },
        async ({ name, range }) => {
            if (
                !/^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/.test(
                    name,
                )
            )
                throw new Error("Invalid npm package name");
            return fetchJson(
                `https://api.npmjs.org/downloads/range/${range}/${encodeURIComponent(name)}`,
            );
        },
    ],
];
