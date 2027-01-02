import { z } from "zod";
import { fetchJson } from "../fetch.js";

const packageShape = {
    ecosystem: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(500),
    version: z.string().trim().min(1).max(200),
};

// A batch query returns ids only. These bound the follow-up requests.
const MAX_PAGES = 5;
const MAX_ADVISORIES = 30;

// PyPI, NuGet and crates.io treat differently written names as the same package.
function sameName(ecosystem, a, b) {
    const key = (name) =>
        ecosystem === "PyPI"
            ? name.toLowerCase().replace(/[-_.]+/g, "-")
            : ecosystem === "NuGet"
              ? name.toLowerCase()
              : ecosystem === "crates.io"
                ? name.toLowerCase().replaceAll("_", "-")
                : name;
    return key(a) === key(b);
}

function describe(advisory, { ecosystem, name }) {
    const fixed = (advisory.affected ?? [])
        .filter(
            (x) =>
                x.package?.ecosystem === ecosystem &&
                sameName(ecosystem, x.package.name, name),
        )
        .flatMap((x) => x.ranges ?? [])
        // GIT ranges name commits, not versions that can be installed.
        .filter((range) => range.type !== "GIT")
        .flatMap((range) => range.events ?? [])
        .flatMap((event) => event.fixed ?? []);
    return {
        id: advisory.id,
        aliases: advisory.aliases,
        summary: advisory.summary ?? advisory.details?.slice(0, 200),
        severity: advisory.database_specific?.severity,
        cvss: advisory.severity?.map((x) => x.score),
        withdrawn: advisory.withdrawn,
        fixedVersions: [...new Set(fixed)],
    };
}

const readAdvisory = (id) =>
    fetchJson(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`);

export async function queryBatch({ packages }) {
    const results = packages.map((input) => ({ input, ids: [] }));
    let pending = results.map((result) => ({ result }));
    for (let page = 0; pending.length && page < MAX_PAGES; page++) {
        const data = await fetchJson("https://api.osv.dev/v1/querybatch", {
            queries: pending.map(({ result: { input }, token }) => ({
                package: { ecosystem: input.ecosystem, name: input.name },
                version: input.version,
                page_token: token,
            })),
        });
        // Results are matched to packages by position.
        if (data.results?.length !== pending.length)
            throw new Error("OSV returned an unexpected number of results");
        pending = pending.flatMap(({ result }, i) => {
            const { vulns = [], next_page_token: token } = data.results[i];
            result.ids.push(...vulns.map((x) => x.id));
            return token ? [{ result, token }] : [];
        });
    }
    const unfinished = new Set(pending.map((x) => x.result));

    // All malicious-package reports first, then one advisory per package in turn,
    // so a package with a long history cannot use up every detail read.
    const malwareFirst = (a, b) => b.startsWith("MAL-") - a.startsWith("MAL-");
    for (const { ids } of results) ids.sort(malwareFirst);
    const total = new Set(results.flatMap((x) => x.ids)).size;
    const ordered = new Set();
    for (let i = 0; ordered.size < total; i++)
        for (const { ids } of results) if (ids[i]) ordered.add(ids[i]);
    const wanted = [...ordered].sort(malwareFirst).slice(0, MAX_ADVISORIES);
    // One unreadable advisory must not hide the rest of the audit.
    const read = await Promise.allSettled(wanted.map(readAdvisory));
    const advisories = new Map(
        read.flatMap((x, i) =>
            x.status === "fulfilled" ? [[wanted[i], x.value]] : [],
        ),
    );

    return {
        vulnerablePackages: results.filter((x) => x.ids.length).length,
        incompletePackages: unfinished.size,
        advisoriesWithoutDetails: total - advisories.size,
        packages: results.map((result) => ({
            ...result.input,
            complete: !unfinished.has(result),
            vulnerabilities: result.ids.map((id) =>
                advisories.has(id)
                    ? describe(advisories.get(id), result.input)
                    : { id },
            ),
        })),
    };
}

// Preserve OSV records and pagination from Saauf's #17753.
export const osvTools = [
    [
        "osv_query",
        "Query known OSV vulnerabilities for a package version. Use OSV ecosystem names (npm, PyPI, crates.io, Go, Maven). Pass next_page_token as pageToken with the same query to continue. No findings is not proof of safety. Package identifiers are sent to OSV.",
        {
            ...packageShape,
            pageToken: z.string().min(1).max(4096).optional(),
        },
        ({ ecosystem, name, version, pageToken }) =>
            fetchJson("https://api.osv.dev/v1/query", {
                package: { ecosystem, name },
                version,
                page_token: pageToken,
            }),
    ],
    [
        "osv_query_batch",
        "Check up to 100 pinned packages for known OSV vulnerabilities in one call, for example the contents of a lockfile. Returns every advisory id per package, with summary, severity and fixed versions for up to 30 advisories; read others with osv_vulnerability. fixedVersions covers all release lines, so choose the one for your line; an empty list does not prove that no fix exists. A package with complete=false has more results: query it with osv_query. Use OSV ecosystem names (npm, PyPI, crates.io, Go, Maven) and write Go versions without the leading v. No findings is not proof of safety. Package identifiers are sent to OSV.",
        {
            packages: z.array(z.object(packageShape)).min(1).max(100),
        },
        queryBatch,
    ],
    [
        "osv_vulnerability",
        "Read a full OSV advisory, including aliases, affected ranges, fix events and references. Assess reachability separately; records describe known vulnerabilities, not a complete security audit.",
        {
            id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/),
        },
        ({ id }) => readAdvisory(id),
    ],
];
