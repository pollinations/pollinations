import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { fetchText } from "./fetch.js";
import { cpanModule } from "./tools/cpan.js";
import { imageTags } from "./tools/docker.js";
import { fdroidVersions } from "./tools/fdroid.js";
import { lookup } from "./tools/packages.js";
import { terraformModule } from "./tools/terraform.js";
import { wordpressPlugin } from "./tools/wordpress.js";
import worker from "./worker.js";

async function clientFor(t, modern = false) {
    const client = new Client(
        { name: "packages-tests", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(
            new URL("https://packages.internal/"),
            {
                requestInit: {
                    headers: {
                        Authorization: "Bearer test-only",
                        Cookie: "session=test-only",
                    },
                },
                fetch: (input, init) =>
                    worker.fetch(
                        input instanceof Request
                            ? input
                            : new Request(input, init),
                    ),
            },
        ),
    );
    t.after(() => client.close());
    return client;
}
async function call(client, name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
}
test("nuget_package reports both the newest and the newest stable version", async (t) => {
    const versions = [
        ...Array.from({ length: 24 }, (_, i) => ({
            version: `1.0.${i}`,
            downloads: 100 - i,
        })),
        { version: "2.0.0-beta.1", downloads: 7 },
    ];
    const urls = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        assert.equal(url.hostname, "azuresearch-usnc.nuget.org");
        // The id is sent as the caller wrote it; NuGet search folds case.
        assert.equal(url.searchParams.get("q"), "packageid:example.package");
        // Pre-releases only appear when they are asked for, and SemVer 2.0.0 versions
        // are hidden without semVerLevel.
        assert.equal(url.searchParams.get("prerelease"), "true");
        assert.equal(url.searchParams.get("semVerLevel"), "2.0.0");
        return Response.json({
            totalHits: 1,
            data: [
                {
                    id: "Example.Package",
                    version: "2.0.0-beta.1",
                    description: "An example",
                    authors: ["A. Author"],
                    projectUrl: "https://example.test",
                    licenseUrl: "https://example.test/license",
                    tags: ["example"],
                    verified: true,
                    totalDownloads: 1234,
                    versions,
                    vulnerabilities: [],
                },
            ],
        });
    });
    const data = await call(await clientFor(t), "nuget_package", {
        id: "example.package",
    });
    assert.equal(data.id, "Example.Package");
    assert.equal(data.latestVersion, "2.0.0-beta.1");
    assert.equal(data.isPrerelease, true);
    assert.equal(data.latestStableVersion, "1.0.23");
    assert.equal(data.versionCount, 25);
    assert.equal(data.recentVersions.length, 20);
    assert.equal(data.recentVersions[0].version, "2.0.0-beta.1");
    assert.equal(data.recentVersions[1].version, "1.0.23");
    assert.equal(data.requestedVersion, null);
    assert.equal(urls.length, 1);
});

test("nuget_package keeps text and array tags", async (t) => {
    let tags;
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            totalHits: 1,
            data: [{ id: "Example.Package", version: "1.0.0", tags }],
        }),
    );
    const client = await clientFor(t);
    for (const [input, expected] of [
        ["  json   serialization .NET  ", ["json", "serialization", ".NET"]],
        [
            ["json", "serialization"],
            ["json", "serialization"],
        ],
        [undefined, []],
    ]) {
        tags = input;
        const result = await call(client, "nuget_package", {
            id: "Example.Package",
        });
        assert.deepEqual(result.tags, expected);
    }
});

test("nuget_package confirms a requested version and rejects one that is not listed", async (t) => {
    const versions = [
        { version: "1.0.0" },
        { version: "1.1.0-preview" },
        { version: "2.0.0", downloads: 42 },
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            totalHits: 1,
            data: [{ id: "Example", version: "2.0.0", versions }],
        }),
    );
    const c = await clientFor(t);
    const found = await call(c, "nuget_package", {
        id: "Example",
        version: "2.0.0",
    });
    assert.deepEqual(found.requestedVersion, {
        version: "2.0.0",
        downloads: 42,
        isPrerelease: false,
    });
    // Pre-release suffixes count as part of the version, not as noise.
    const preview = await call(c, "nuget_package", {
        id: "Example",
        version: "1.1.0-PREVIEW",
    });
    assert.equal(preview.requestedVersion.isPrerelease, true);

    const missing = await c.callTool({
        name: "nuget_package",
        arguments: { id: "Example", version: "9.9.9" },
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /lists 3 versions/);
});

test("nuget_package reports an unknown package and rejects an impossible id without asking", async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({ totalHits: 0, data: [] });
    });
    const c = await clientFor(t);
    assert.equal(
        (
            await c.callTool({
                name: "nuget_package",
                arguments: { id: "No.Such.Package" },
            })
        ).isError,
        true,
    );
    assert.equal(requests, 1);
    // A separator cannot start an id, so the request is never made.
    assert.equal(
        (await c.callTool({ name: "nuget_package", arguments: { id: "-bad" } }))
            .isError,
        true,
    );
    assert.equal(requests, 1);
});
test("terraform_module returns compact registry metadata and maps 404", async (t) => {
    let missing = false;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.match(
            request.headers.get("user-agent"),
            /Pollinations-Packages/,
        );
        if (missing) {
            assert.equal(
                request.url,
                "https://registry.terraform.io/v1/modules/hashicorp/missing/aws",
            );
            return new Response("not found", { status: 404 });
        }
        assert.equal(
            request.url,
            "https://registry.terraform.io/v1/modules/hashicorp/consul/aws",
        );
        return Response.json({
            namespace: "hashicorp",
            name: "consul",
            provider: "aws",
            version: "0.11.0",
            owner: "gruntwork-team",
            description:
                "A Terraform Module for how to run Consul on AWS using Terraform and Packer",
            source: "https://github.com/hashicorp/terraform-aws-consul",
            verified: false,
            downloads: 215592,
            published_at: "2021-08-16T21:32:46.147534Z",
            providers: ["aws", "azurerm", "google"],
            submodules: [{ name: "cluster" }, { name: "security-group" }],
            examples: [{ name: "basic" }],
            versions: ["0.10.1", "0.11.0"],
            deprecation: null,
        });
    });
    const client = await clientFor(t);
    const data = await call(client, "terraform_module", {
        namespace: "hashicorp",
        name: "consul",
        provider: "aws",
    });
    assert.deepEqual(data, {
        namespace: "hashicorp",
        name: "consul",
        provider: "aws",
        version: "0.11.0",
        owner: "gruntwork-team",
        description:
            "A Terraform Module for how to run Consul on AWS using Terraform and Packer",
        source: "https://github.com/hashicorp/terraform-aws-consul",
        verified: false,
        downloads: 215592,
        publishedAt: "2021-08-16T21:32:46.147534Z",
        providers: ["aws", "azurerm", "google"],
        submoduleCount: 2,
        exampleCount: 1,
        versionCount: 2,
        deprecation: null,
        registryUrl:
            "https://registry.terraform.io/modules/hashicorp/consul/aws",
    });
    missing = true;
    await assert.rejects(
        () =>
            terraformModule({
                namespace: "hashicorp",
                name: "missing",
                provider: "aws",
            }),
        /Terraform Registry has no module "hashicorp\/missing\/aws"/,
    );
});

test("terraform_module rejects malformed responses and invalid coordinates without extra I/O", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
        calls++;
        return Response.json({
            namespace: "hashicorp",
            name: "consul",
            provider: "aws",
        });
    });
    await assert.rejects(
        () =>
            terraformModule({
                namespace: "hashicorp",
                name: "consul",
                provider: "aws",
            }),
        /Terraform Registry returned an unexpected response/,
    );
    for (const args of [
        { namespace: "", name: "consul", provider: "aws" },
        { namespace: "hashicorp", name: "a/b", provider: "aws" },
        { namespace: "hashicorp", name: "consul", provider: "../aws" },
        { namespace: "hashicorp", name: "consul", provider: "aws\n" },
    ])
        await assert.rejects(
            () => terraformModule(args),
            /namespace\/name\/provider/,
        );
    const client = await clientFor(t);
    const rejected = await client.callTool({
        name: "terraform_module",
        arguments: {
            namespace: "hashicorp",
            name: "consul",
            provider: "../aws",
        },
    });
    assert.equal(rejected.isError, true);
    assert.equal(calls, 1);
});

test("private Worker", () => {
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.ok(
        config.compatibility_flags.includes("global_fetch_strictly_public"),
    );
});
for (const modern of [false, true])
    test(`real MCP ${modern ? "modern" : "legacy"} and scoped npm package`, async (t) => {
        const expected = {
            name: "@scope/pkg",
            version: "1.2.3",
            license: "MIT",
            dependencies: { zod: "^4" },
            peerDependencies: { react: "^19" },
            peerDependenciesMeta: { react: { optional: true } },
            engines: { node: ">=22" },
            deprecated: "Use replacement",
        };
        t.mock.method(globalThis, "fetch", async (url, init) => {
            assert.equal(url, "https://registry.npmjs.org/%40scope%2Fpkg/next");
            assert.equal(init.headers.Authorization, undefined);
            assert.equal(init.headers.Cookie, undefined);
            assert.match(init.headers["User-Agent"], /hello@pollinations.ai/);
            assert.equal(init.redirect, "follow");
            assert.ok(init.signal instanceof AbortSignal);
            return Response.json(expected);
        });
        const client = await clientFor(t, modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        assert.deepEqual(
            (await client.listTools()).tools.map((x) => x.name).sort(),
            [
                "archlinux_package",
                "container_image_tags",
                "cpan_module",
                "fdroid_versions",
                "hf_model_info",
                "hf_search_models",
                "hf_space_info",
                "nuget_package",
                "osv_query",
                "osv_query_batch",
                "osv_vulnerability",
                "package_downloads",
                "package_lookup",
                "product_lifecycle",
                "spdx_license",
                "terraform_module",
                "wordpress_plugin",
            ],
        );
        const data = await call(client, "package_lookup", {
            name: "@scope/pkg",
            version: "next",
        });
        for (const [key, value] of Object.entries(expected))
            assert.deepEqual(data[key], value);
    });
test("npm default latest and exact-version requests", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json({ name: "zod", version: "4.5.4" });
    });
    for (const version of [undefined, "4.5.4"])
        await lookup({ ecosystem: "npm", name: "zod", version });
    assert.deepEqual(urls, [
        "https://registry.npmjs.org/zod/latest",
        "https://registry.npmjs.org/zod/4.5.4",
    ]);
});
test("cpan_module returns MetaCPAN metadata and maps 404", async (t) => {
    let missing = false;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.match(
            request.headers.get("user-agent"),
            /Pollinations-Packages/,
        );
        if (missing) {
            assert.equal(
                decodeURIComponent(request.url),
                "https://fastapi.metacpan.org/v1/module/Missing::Module",
            );
            return new Response("not found", { status: 404 });
        }
        assert.equal(
            request.url,
            "https://fastapi.metacpan.org/v1/module/Test%3A%3AMore",
        );
        return Response.json({
            distribution: "Test-Simple",
            version: "1.302226",
            abstract: "yet another framework for writing test scripts",
            description:
                "STOP! If you're just getting started writing tests, have a look at Test2::Suite first.",
            author: "EXODIST",
            release: "Test-Simple-1.302226",
            date: "2026-10-19T23:21:32",
            status: "latest",
            maturity: "released",
            deprecated: false,
            indexed: true,
            download_url:
                "https://cpan.metacpan.org/authors/id/E/EX/EXODIST/Test-Simple-1.302226.tar.gz",
            dist_fav_count: 203,
            sloc: 594,
        });
    });
    const client = await clientFor(t);
    const data = await call(client, "cpan_module", {
        module: "Test::More",
    });
    assert.deepEqual(data, {
        module: "Test::More",
        distribution: "Test-Simple",
        version: "1.302226",
        abstract: "yet another framework for writing test scripts",
        description:
            "STOP! If you're just getting started writing tests, have a look at Test2::Suite first.",
        author: "EXODIST",
        release: "Test-Simple-1.302226",
        date: "2026-10-19T23:21:32",
        status: "latest",
        maturity: "released",
        deprecated: false,
        indexed: true,
        downloadUrl:
            "https://cpan.metacpan.org/authors/id/E/EX/EXODIST/Test-Simple-1.302226.tar.gz",
        favorites: 203,
        sloc: 594,
        metaCpanUrl: "https://metacpan.org/pod/Test%3A%3AMore",
    });
    missing = true;
    await assert.rejects(
        () => cpanModule({ module: "Missing::Module" }),
        /CPAN has no module with name "Missing::Module"/,
    );
});

test("cpan_module rejects malformed responses and invalid module names without extra I/O", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
        calls++;
        return Response.json({ distribution: "Test-Simple" });
    });
    await assert.rejects(
        () => cpanModule({ module: "Test::More" }),
        /MetaCPAN returned an unexpected response/,
    );
    for (const module of [
        "",
        "bad module",
        "Foo::::Bar",
        "Foo::",
        "Foo/Bar",
        "123::Bad",
    ])
        await assert.rejects(() => cpanModule({ module }), /Perl module name/);
    const client = await clientFor(t);
    const rejected = await client.callTool({
        name: "cpan_module",
        arguments: { module: "bad module" },
    });
    assert.equal(rejected.isError, true);
    assert.equal(calls, 1);
});

test("PyPI exact/latest keeps SPDX license, dependencies, Python and yank information", async (t) => {
    const info = {
        name: "Example",
        version: "1.0",
        license: null,
        license_expression: "BSD-3-Clause",
        summary: "Café",
        requires_python: ">=3.10",
        requires_dist: ["numpy>=2; python_version >= '3.11'"],
        yanked: true,
        yanked_reason: "broken wheel",
        project_urls: { Source: "https://example.com" },
    };
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json({ info, unused: "x".repeat(2 * 1024 * 1024) });
    });
    const client = await clientFor(t);
    for (const version of [undefined, "1.0"]) {
        const data = await call(client, "package_lookup", {
            ecosystem: "pypi",
            name: "Example",
            version,
        });
        assert.equal(data.license, "BSD-3-Clause");
        assert.deepEqual(data.dependencies, info.requires_dist);
        assert.equal(data.requiresPython, ">=3.10");
        assert.equal(data.yankedReason, "broken wheel");
        assert.equal(data.yanked, true);
    }
    assert.deepEqual(urls, [
        "https://pypi.org/pypi/Example/json",
        "https://pypi.org/pypi/Example/1.0/json",
    ]);
});
test("PyPI packages with a long release history are found", async (t) => {
    const info = { name: "aiohttp", version: "3.14.0" };
    let size = 10 * 1024 * 1024;
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ info, releases: "x".repeat(size) }),
    );
    const data = await lookup({ ecosystem: "pypi", name: "aiohttp" });
    assert.equal(data.version, "3.14.0");
    size = 16 * 1024 * 1024;
    await assert.rejects(
        lookup({ ecosystem: "pypi", name: "aiohttp" }),
        /16 MiB/,
    );
});
test("Rust sparse index selects highest non-yanked stable and exact versions consistently", async (t) => {
    const releases = [
        {
            name: "serde",
            vers: "1.9.0",
            deps: [{ name: "older" }],
            yanked: false,
        },
        {
            name: "serde",
            vers: "1.10.0",
            deps: [
                {
                    name: "matching",
                    req: "^2",
                    optional: true,
                    kind: "normal",
                    target: "cfg(unix)",
                },
            ],
            rust_version: "1.60",
            features: { std: [] },
            features2: { fast: ["dep:matching"] },
            yanked: false,
        },
        { name: "serde", vers: "1.11.0", deps: [], yanked: true },
        { name: "serde", vers: "2.0.0-rc.1", deps: [], yanked: false },
    ];
    t.mock.method(globalThis, "fetch", async (url) => {
        assert.equal(url, "https://index.crates.io/se/rd/serde");
        return new Response(
            `${releases.map((x) => JSON.stringify(x)).join("\n")}\n`,
        );
    });
    const client = await clientFor(t);
    const data = await call(client, "package_lookup", {
        ecosystem: "crates",
        name: "Serde",
    });
    assert.equal(data.version, "1.10.0");
    assert.deepEqual(data.dependencies, releases[1].deps);
    assert.equal(data.rustVersion, "1.60");
    assert.deepEqual(data.features, { std: [], fast: ["dep:matching"] });
    assert.equal(
        (
            await call(client, "package_lookup", {
                ecosystem: "crates",
                name: "serde",
                version: "1.11.0",
            })
        ).yanked,
        true,
    );
    assert.equal(
        (
            await call(client, "package_lookup", {
                ecosystem: "crates",
                name: "serde",
                version: "2.0.0-rc.1",
            })
        ).version,
        "2.0.0-rc.1",
    );
    await assert.rejects(
        lookup({ ecosystem: "crates", name: "serde", version: "0.0.0" }),
        /not found/,
    );
});
test("Rust short-name index paths and no stable release", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json({ name: "x", vers: "0.1.0-alpha", yanked: false });
    });
    for (const name of ["A", "Ab", "Abc"])
        await assert.rejects(
            lookup({ ecosystem: "crates", name }),
            /No non-yanked stable/,
        );
    assert.deepEqual(urls, [
        "https://index.crates.io/1/a",
        "https://index.crates.io/2/ab",
        "https://index.crates.io/3/a/abc",
    ]);
});
test("Rust crate names match with either separator", async (t) => {
    let status = 404;
    t.mock.method(globalThis, "fetch", async (url) => {
        const name = url.split("/").at(-1);
        return ["async-trait", "clap_derive"].includes(name)
            ? Response.json({ name, vers: "1.0.0", yanked: false, deps: [] })
            : new Response("", { status });
    });
    const names = [];
    for (const name of ["async_trait", "async-trait", "clap-derive"])
        names.push((await lookup({ ecosystem: "crates", name })).name);
    assert.deepEqual(names, ["async-trait", "async-trait", "clap_derive"]);
    await assert.rejects(
        lookup({ ecosystem: "crates", name: "no_such_crate" }),
        /HTTP 404/,
    );
    status = 503;
    await assert.rejects(
        lookup({ ecosystem: "crates", name: "async_trait" }),
        /HTTP 503/,
    );
});
test("Rust stable versions can have hyphens in build metadata", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            name: "example",
            vers: "1.0.0+stable-build",
            yanked: false,
            deps: [],
        }),
    );
    assert.equal(
        (await lookup({ ecosystem: "crates", name: "example" })).version,
        "1.0.0+stable-build",
    );
});
test("RubyGems latest and exact versions keep licenses, downloads and dependencies", async (t) => {
    const latest = {
        name: "rails",
        version: "8.1.4.1",
        info: "Ruby on Rails is a full-stack web framework.",
        licenses: ["MIT"],
        homepage_uri: "https://rubyonrails.org",
        source_code_uri: "https://github.com/rails/rails",
        documentation_uri: "https://api.rubyonrails.org",
        platform: "ruby",
        downloads: 813413968,
        version_downloads: 1234,
        yanked: false,
        dependencies: {
            runtime: [{ name: "actionpack", requirements: "= 8.1.4.1" }],
            development: [],
        },
    };
    const exact = {
        ...latest,
        version: "7.1.0",
        number: "7.1.0",
        version_downloads: 42,
    };
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json(
            url.endsWith("/api/v1/gems/rails.json") ? latest : exact,
        );
    });
    const client = await clientFor(t);
    const data = await call(client, "package_lookup", {
        ecosystem: "rubygems",
        name: "rails",
    });
    assert.equal(data.version, "8.1.4.1");
    assert.deepEqual(data.licenses, ["MIT"]);
    assert.equal(data.downloads, 813413968);
    assert.deepEqual(data.dependencies.runtime, [
        { name: "actionpack", requirements: "= 8.1.4.1" },
    ]);
    assert.equal(
        data.registryUrl,
        "https://rubygems.org/gems/rails/versions/8.1.4.1",
    );
    const pinned = await call(client, "package_lookup", {
        ecosystem: "rubygems",
        name: "rails",
        version: "7.1.0",
    });
    assert.equal(pinned.version, "7.1.0");
    assert.equal(pinned.versionDownloads, 42);
    assert.deepEqual(urls, [
        "https://rubygems.org/api/v1/gems/rails.json",
        "https://rubygems.org/api/v2/rubygems/rails/versions/7.1.0.json",
    ]);
    await assert.rejects(
        lookup({ ecosystem: "rubygems", name: "not a gem" }),
        /Invalid rubygems package name/,
    );
});
test("package_lookup reads Maven Central's own metadata, not the stale search index", async (t) => {
    // guava's search index lagged four minor releases behind this file when the
    // ecosystem was added, so the version list has to come from the repository.
    const metadata = `<?xml version="1.0" encoding="UTF-8"?>
<metadata modelVersion="1.1.0">
  <groupId>com.google.guava</groupId>
  <artifactId>guava</artifactId>
  <versioning>
    <latest>34.0-jre</latest>
    <release>34.0-jre</release>
    <versions>
      <version>32.1.3-jre</version>
      <version>33.0.0-jre</version>
      <version>33.4.8-jre</version>
      <version>34.0-jre</version>
    </versions>
    <lastUpdated>20251201000000</lastUpdated>
  </versioning>
</metadata>`;
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        return new Response(metadata, { status: 200 });
    });
    const client = await clientFor(t);
    const data = await call(client, "package_lookup", {
        ecosystem: "maven",
        name: "com.google.guava:guava",
    });
    assert.equal(data.version, "34.0-jre");
    assert.equal(data.groupId, "com.google.guava");
    assert.equal(data.artifactId, "guava");
    assert.equal(data.releaseVersion, "34.0-jre");
    assert.equal(data.isSnapshot, false);
    assert.equal(data.versionCount, 4);
    assert.deepEqual(data.recentVersions, [
        "34.0-jre",
        "33.4.8-jre",
        "33.0.0-jre",
        "32.1.3-jre",
    ]);
    assert.equal(
        data.registryUrl,
        "https://central.sonatype.com/artifact/com.google.guava/guava/34.0-jre",
    );
    const pinned = await call(client, "package_lookup", {
        ecosystem: "maven",
        name: "com.google.guava:guava",
        version: "33.0.0-jre",
    });
    assert.equal(pinned.version, "33.0.0-jre");
    assert.deepEqual(urls, [
        "https://repo1.maven.org/maven2/com/google/guava/guava/maven-metadata.xml",
        "https://repo1.maven.org/maven2/com/google/guava/guava/maven-metadata.xml",
    ]);
});
test("Maven rejects unknown versions, bad coordinates and missing artifacts", async (t) => {
    const metadata = `<metadata><versioning><latest>34.0-jre</latest><release>34.0-jre</release><versions><version>33.0.0-jre</version><version>34.0-jre</version></versions></versioning></metadata>`;
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url) => {
        calls += 1;
        if (String(url).includes("/no/such/missing/"))
            return new Response("Not Found", { status: 404 });
        return new Response(metadata, { status: 200 });
    });
    await assert.rejects(
        lookup({
            ecosystem: "maven",
            name: "com.google.guava:guava",
            version: "99.0-jre",
        }),
        /lists 2 versions of com\.google\.guava:guava and none is 99\.0-jre/,
    );
    await assert.rejects(
        lookup({ ecosystem: "maven", name: "guava" }),
        /Invalid maven package name/,
    );
    await assert.rejects(
        lookup({ ecosystem: "maven", name: "com..google:guava" }),
        /Invalid maven package name/,
    );
    await assert.rejects(
        lookup({ ecosystem: "maven", name: "com.google.guava:" }),
        /Invalid maven package name/,
    );
    assert.equal(calls, 1);
    await assert.rejects(
        lookup({ ecosystem: "maven", name: "no.such:missing" }),
        /Maven Central has no artifact no\.such:missing/,
    );
});
test("OSV preserves advisories, affected ranges and pagination without claiming safety", async (t) => {
    const advisory = {
        id: "GHSA-example",
        aliases: ["CVE-2025-1234"],
        affected: [
            {
                ranges: [
                    {
                        type: "SEMVER",
                        events: [{ introduced: "0" }, { fixed: "1.2.4" }],
                    },
                ],
            },
        ],
        references: [{ type: "FIX", url: "https://example.com/fix" }],
    };
    t.mock.method(globalThis, "fetch", async (url, init) => {
        if (url.endsWith("/query")) {
            assert.equal(init.method, "POST");
            const body = JSON.parse(init.body);
            assert.deepEqual(body.package, { ecosystem: "npm", name: "pkg" });
            assert.equal(body.version, "1.2.3");
            return Response.json(
                body.page_token
                    ? {}
                    : { vulns: [advisory], next_page_token: "continue-me" },
            );
        }
        assert.equal(url, "https://api.osv.dev/v1/vulns/GHSA-example");
        return Response.json(advisory);
    });
    const client = await clientFor(t);
    const args = { ecosystem: "npm", name: "pkg", version: "1.2.3" };
    assert.deepEqual(await call(client, "osv_query", args), {
        vulns: [advisory],
        next_page_token: "continue-me",
    });
    assert.deepEqual(
        await call(client, "osv_query", { ...args, pageToken: "continue-me" }),
        {},
    );
    assert.deepEqual(
        await call(client, "osv_vulnerability", { id: "GHSA-example" }),
        advisory,
    );
});
test("HF search forwards task and limit; info exposes license and Space stage", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.origin, "https://huggingface.co");
        if (url.pathname === "/api/models") {
            assert.equal(
                url.searchParams.get("pipeline_tag"),
                "text-generation",
            );
            assert.equal(url.searchParams.get("search"), "small model");
            assert.equal(url.searchParams.get("limit"), "1");
            return Response.json([
                {
                    id: "org/model",
                    pipeline_tag: "text-generation",
                    downloads: 12,
                },
                { id: "extra" },
            ]);
        }
        assert.ok(
            ["/api/models/org/model", "/api/spaces/org/demo"].includes(
                url.pathname,
            ),
        );
        return Response.json({
            id: "org/model",
            cardData: { license: "mit" },
            runtime: { stage: "RUNNING" },
            sdk: "gradio",
            gated: "manual",
            tags: Array.from({ length: 22 }, (_, i) => `tag-${i}`),
        });
    });
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "hf_search_models", {
            query: "small model",
            task: "text-generation",
            limit: 1,
        }),
        {
            models: [
                { id: "org/model", task: "text-generation", downloads: 12 },
            ],
        },
    );
    for (const [name, id] of [
        ["hf_model_info", "org/model"],
        ["hf_space_info", "org/demo"],
    ]) {
        const data = await call(client, name, { id });
        assert.equal(data.license, "mit");
        assert.equal(data.stage, "RUNNING");
        assert.equal(data.gated, "manual");
        assert.equal(data.tags.length, 20);
        assert.equal(data.tagsTruncated, true);
    }
});
test("invalid input cannot escape provider paths and makes no upstream request", async (t) => {
    t.mock.method(globalThis, "fetch", () => {
        assert.fail("Unexpected upstream call");
    });
    const client = await clientFor(t);
    for (const [name, args] of [
        ["package_lookup", { name: "../../bad" }],
        ["package_lookup", { name: "zod", version: "../latest" }],
        ["package_lookup", { ecosystem: "homebrew", name: "foo..bar" }],
        ["hf_model_info", { id: "org/../bad" }],
        ["hf_space_info", { id: "../bad" }],
        ["hf_search_models", { query: "bert", limit: 26 }],
        ["osv_vulnerability", { id: "../query" }],
        ["fdroid_versions", { package: "not a package" }],
        ["fdroid_versions", { package: "../../bad" }],
        ["wordpress_plugin", { slug: "../../bad" }],
        ["wordpress_plugin", { slug: "Akismet" }],
    ])
        assert.equal(
            (await client.callTool({ name, arguments: args })).isError,
            true,
        );
});
test("HTTP failures, redirects, bad JSON and bad HF shape are MCP errors", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", () => Response.json({}));
    const client = await clientFor(t);
    for (const status of [302, 404, 429, 500]) {
        stub.mock.mockImplementation(
            async () => new Response("error", { status }),
        );
        const result = await client.callTool({
            name: "hf_search_models",
            arguments: { query: "bert" },
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, new RegExp(`HTTP ${status}`));
    }
    for (const response of ["bad-json", "{}"]) {
        stub.mock.mockImplementation(async () => new Response(response));
        assert.equal(
            (
                await client.callTool({
                    name: "hf_search_models",
                    arguments: { query: "bert" },
                })
            ).isError,
            true,
        );
    }
});
test("oversized upstreams are cancelled, including incorrect Content-Length", async (t) => {
    for (const declared of [true, false]) {
        let cancelled = false;
        const stream = new ReadableStream({
            start(c) {
                c.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
            },
            cancel() {
                cancelled = true;
            },
        });
        const stub = t.mock.method(
            globalThis,
            "fetch",
            async () =>
                new Response(stream, {
                    headers: { "Content-Length": declared ? "99999999" : "1" },
                }),
        );
        await assert.rejects(
            fetchText("https://pypi.org/pypi/numpy/json"),
            /8 MiB/,
        );
        assert.equal(cancelled, true);
        stub.mock.restore();
    }
});
test("advisories below the result cap remain complete; larger results return an error without partial JSON", async (t) => {
    let size = 256 * 1024;
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ details: "x".repeat(size) }),
    );
    const client = await clientFor(t);
    let result = await client.callTool({
        name: "osv_vulnerability",
        arguments: { id: "GHSA-example" },
    });
    assert.notEqual(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).details.length, size);
    size = 512 * 1024;
    result = await client.callTool({
        name: "osv_vulnerability",
        arguments: { id: "GHSA-example" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /512 KiB/);
    assert.doesNotMatch(result.content[0].text, /x{100}/);
});

test("PyPI licence comes from the classifiers when the fields hold no name", async (t) => {
    const classifiers = ["License :: OSI Approved :: BSD License"];
    const text = "Copyright (c) 2001 Example. ".repeat(50);
    let info;
    t.mock.method(globalThis, "fetch", async () => Response.json({ info }));
    for (const [fields, expected] of [
        [{ license: text, classifiers }, "BSD License"],
        [{ license: null, classifiers }, "BSD License"],
        [{ license: "UNKNOWN", classifiers }, "BSD License"],
        [{ license: "MIT", classifiers }, "MIT"],
        [{ license: text, classifiers: [] }, text],
        [{ license: "UNKNOWN", classifiers: [] }, undefined],
    ]) {
        info = { name: "example", version: "1.0", ...fields };
        const data = await lookup({ ecosystem: "pypi", name: "example" });
        assert.equal(data.license, expected);
    }
});
test("legacy npm names, platform constraints and Python epoch versions", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return new URL(url).hostname === "pypi.org"
            ? Response.json({
                  info: {
                      name: "example",
                      version: "1!2.0",
                      requires_dist: null,
                  },
              })
            : Response.json({
                  name: "JSONStream",
                  version: "1.3.5",
                  os: ["linux", "!win32"],
                  cpu: ["x64"],
              });
    });
    const client = await clientFor(t);
    const npm = await call(client, "package_lookup", { name: "JSONStream" });
    assert.deepEqual(npm.os, ["linux", "!win32"]);
    assert.deepEqual(npm.cpu, ["x64"]);
    const py = await call(client, "package_lookup", {
        ecosystem: "pypi",
        name: "example",
        version: "1!2.0",
    });
    assert.equal(py.version, "1!2.0");
    assert.equal(py.dependencies, null);
    assert.deepEqual(urls, [
        "https://registry.npmjs.org/JSONStream/latest",
        "https://pypi.org/pypi/example/1!2.0/json",
    ]);
});

test("Packagist expands the minified list, ranks non-semver and patch tags and matches v-prefixed tags", async (t) => {
    t.mock.method(globalThis, "fetch", async (url) => {
        assert.equal(url, "https://packagist.org/p2/monolog/monolog.json");
        return Response.json({
            minified: "composer/2.0",
            packages: {
                "monolog/monolog": [
                    {
                        name: "monolog/monolog",
                        version: "v3.3.0-RC1",
                        version_normalized: "3.3.0.0-RC1",
                        description: "Logging for PHP",
                        license: ["MIT"],
                        require: { php: ">=8.2" },
                        suggest: { "ext-mongodb": "MongoDB handler" },
                    },
                    { version: "3.10", version_normalized: "3.10.0.0" },
                    {
                        version: "3.10-p1",
                        version_normalized: "3.10.0.0-patch1",
                    },
                    {
                        version: "v3.2.0",
                        version_normalized: "3.2.0.0",
                        require: { php: ">=8.1" },
                    },
                    {
                        version: "v3.1.0",
                        version_normalized: "3.1.0.0",
                        suggest: "__unset",
                    },
                ],
            },
        });
    });
    const client = await clientFor(t);
    const latest = await call(client, "package_lookup", {
        ecosystem: "packagist",
        name: "monolog/monolog",
    });
    assert.equal(latest.name, "monolog/monolog");
    assert.equal(latest.version, "3.10-p1");
    assert.equal(latest.description, "Logging for PHP");
    assert.deepEqual(latest.license, ["MIT"]);
    assert.deepEqual(latest.dependencies, { php: ">=8.2" });
    assert.equal(
        latest.registryUrl,
        "https://packagist.org/packages/monolog/monolog",
    );
    const pinned = await call(client, "package_lookup", {
        ecosystem: "packagist",
        name: "monolog/monolog",
        version: "3.1.0",
    });
    assert.equal(pinned.version, "v3.1.0");
    assert.deepEqual(pinned.dependencies, { php: ">=8.1" });
    assert.equal(pinned.suggest, undefined);
    for (const [version, tag] of [
        ["3.10.0", "3.10"],
        ["3.2", "v3.2.0"],
    ]) {
        const found = await call(client, "package_lookup", {
            ecosystem: "packagist",
            name: "monolog/monolog",
            version,
        });
        assert.equal(found.version, tag);
    }
});

test("Go lookup uses @latest without a version and escapes capitals in path and version", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        const target = new URL(url);
        assert.equal(target.hostname, "proxy.golang.org");
        if (target.pathname.endsWith(".mod"))
            return new Response("module example\n\ngo 1.22\n");
        if (target.pathname.includes("gin-gonic"))
            return Response.json({
                Version: "v1.12.0",
                Time: "2026-02-28T10:10:09Z",
                Origin: { VCS: "git", URL: "https://github.com/gin-gonic/gin" },
            });
        return Response.json({
            Version: "v68.0.0+incompatible",
            Time: "2023-01-19T11:02:01Z",
        });
    });

    const client = await clientFor(t);
    const gin = await call(client, "package_lookup", {
        ecosystem: "golang",
        name: "github.com/gin-gonic/gin",
    });
    assert.equal(gin.version, "v1.12.0");
    assert.equal(gin.time, "2026-02-28T10:10:09Z");
    assert.equal(gin.origin.VCS, "git");
    assert.match(gin.goMod, /^module example/);
    assert.equal(
        gin.registryUrl,
        "https://pkg.go.dev/github.com/gin-gonic/gin@v1.12.0",
    );

    const azure = await call(client, "package_lookup", {
        ecosystem: "golang",
        name: "github.com/Azure/azure-sdk-for-go",
        version: "v68.0.0+incompatible",
    });
    assert.equal(azure.name, "github.com/Azure/azure-sdk-for-go");
    assert.equal(azure.origin, null);
    await call(client, "package_lookup", {
        ecosystem: "golang",
        name: "git.sr.ht/~emersion/go-scfg",
        version: "v0.1.0",
    });
    assert.deepEqual(urls, [
        "https://proxy.golang.org/github.com/gin-gonic/gin/@latest",
        "https://proxy.golang.org/github.com/gin-gonic/gin/@v/v1.12.0.mod",
        "https://proxy.golang.org/github.com/!azure/azure-sdk-for-go/@v/v68.0.0%2Bincompatible.info",
        "https://proxy.golang.org/github.com/!azure/azure-sdk-for-go/@v/v68.0.0%2Bincompatible.mod",
        "https://proxy.golang.org/git.sr.ht/~emersion/go-scfg/@v/v0.1.0.info",
        "https://proxy.golang.org/git.sr.ht/~emersion/go-scfg/@v/v68.0.0%2Bincompatible.mod",
    ]);
});

test("Go lookup accepts a module hosted at a domain root", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        if (url.endsWith("/@latest"))
            return Response.json({ Version: "v1.104.0" });
        return new Response("module tailscale.com\n");
    });

    const client = await clientFor(t);
    const data = await call(client, "package_lookup", {
        ecosystem: "golang",
        name: "tailscale.com",
    });
    assert.equal(data.version, "v1.104.0");
    assert.equal(data.goMod, "module tailscale.com\n");
    assert.equal(data.registryUrl, "https://pkg.go.dev/tailscale.com@v1.104.0");
    assert.deepEqual(urls, [
        "https://proxy.golang.org/tailscale.com/@latest",
        "https://proxy.golang.org/tailscale.com/@v/v1.104.0.mod",
    ]);
});

test("Homebrew formula lookup returns metadata, handles deprecated formulas, and rejects version or invalid names", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        if (url === "https://formulae.brew.sh/api/formula/jq.json")
            return Response.json({
                name: "jq",
                full_name: "jq",
                tap: "homebrew/core",
                desc: "Lightweight and flexible command-line JSON processor",
                license: "MIT",
                homepage: "https://jqlang.org/",
                versions: { stable: "1.7.1", head: "HEAD", bottle: true },
                revision: 1,
                dependencies: ["oniguruma"],
                build_dependencies: ["autoconf", "automake"],
                deprecated: false,
                deprecation_reason: null,
                disabled: false,
            });
        if (url === "https://formulae.brew.sh/api/formula/openssl%401.1.json")
            return Response.json({
                name: "openssl@1.1",
                full_name: "openssl@1.1",
                tap: "homebrew/core",
                desc: "Cryptography and SSL/TLS Toolkit",
                license: "OpenSSL",
                homepage: "https://openssl.org/",
                versions: { stable: "1.1.1w" },
                revision: 0,
                deprecated: true,
                deprecation_reason: "unsupported",
                disabled: true,
            });
        assert.fail(`Unexpected URL: ${url}`);
    });

    const client = await clientFor(t);
    const jq = await call(client, "package_lookup", {
        ecosystem: "homebrew",
        name: "jq",
    });
    assert.deepEqual(jq, {
        ecosystem: "homebrew",
        name: "jq",
        fullName: "jq",
        version: "1.7.1",
        revision: 1,
        description: "Lightweight and flexible command-line JSON processor",
        license: "MIT",
        homepage: "https://jqlang.org/",
        tap: "homebrew/core",
        dependencies: ["oniguruma"],
        buildDependencies: ["autoconf", "automake"],
        deprecated: false,
        disabled: false,
        registryUrl: "https://formulae.brew.sh/formula/jq",
    });

    const openssl = await call(client, "package_lookup", {
        ecosystem: "homebrew",
        name: "openssl@1.1",
    });
    assert.deepEqual(openssl, {
        ecosystem: "homebrew",
        name: "openssl@1.1",
        fullName: "openssl@1.1",
        version: "1.1.1w",
        revision: 0,
        description: "Cryptography and SSL/TLS Toolkit",
        license: "OpenSSL",
        homepage: "https://openssl.org/",
        tap: "homebrew/core",
        dependencies: [],
        buildDependencies: [],
        deprecated: true,
        deprecationReason: "unsupported",
        disabled: true,
        registryUrl: "https://formulae.brew.sh/formula/openssl%401.1",
    });

    const withVersion = await client.callTool({
        name: "package_lookup",
        arguments: {
            ecosystem: "homebrew",
            name: "jq",
            version: "1.7.1",
        },
    });
    assert.equal(withVersion.isError, true);
    assert.match(
        withVersion.content[0].text,
        /Homebrew formula lookup only returns the current formula version; omit version/,
    );
    await assert.rejects(
        lookup({ ecosystem: "homebrew", name: "jq", version: "1.7.1" }),
        /Homebrew formula lookup only returns the current formula version; omit version/,
    );

    for (const badName of [
        "JQ",
        "foo..bar",
        "../jq",
        "homebrew/core/jq",
        "-jq",
        "not a formula",
        "a".repeat(129),
    ])
        await assert.rejects(
            lookup({ ecosystem: "homebrew", name: badName }),
            /Invalid homebrew package name/,
        );

    assert.deepEqual(urls, [
        "https://formulae.brew.sh/api/formula/jq.json",
        "https://formulae.brew.sh/api/formula/openssl%401.1.json",
    ]);
});

test("package_downloads passes through daily counts and validates names", async (t) => {
    const expected = {
        package: "@scope/pkg",
        start: "2026-10-29",
        end: "2026-11-04",
        downloads: [{ day: "2026-11-04", downloads: 42 }],
    };
    t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(
            url,
            "https://api.npmjs.org/downloads/range/last-week/%40scope%2Fpkg",
        );
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(init.headers.Cookie, undefined);
        return Response.json(expected);
    });
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "package_downloads", { name: "@scope/pkg" }),
        expected,
    );

    const bad = await client.callTool({
        name: "package_downloads",
        arguments: { name: "not a package!" },
    });
    assert.equal(bad.isError, true);

    const badRange = await client.callTool({
        name: "package_downloads",
        arguments: { name: "zod", range: "since-forever" },
    });
    assert.equal(badRange.isError, true);
});

test("Docker Hub tags resolve official images under library and drop build attestations", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        urls.push(url);
        assert.match(init.headers["User-Agent"], /hello@pollinations\.ai/);
        assert.equal(init.headers.Authorization, undefined);
        return Response.json({
            count: 9303,
            results: [
                {
                    name: "22-alpine",
                    last_updated: "2026-11-11T20:38:25.168462Z",
                    tag_last_pushed: "2026-11-11T20:38:21.732094Z",
                    full_size: 61366182,
                    digest: "sha256:5b05da3f",
                    images: [
                        {
                            architecture: "amd64",
                            os: "linux",
                            variant: null,
                            size: 61366181,
                        },
                        { architecture: "arm64", os: "linux", variant: "v8" },
                        { architecture: "arm", os: "linux", variant: "v7" },
                        {
                            architecture: "unknown",
                            os: "unknown",
                            variant: null,
                        },
                    ],
                },
            ],
        });
    });
    const client = await clientFor(t);
    const filtered = await call(client, "container_image_tags", {
        image: "node",
        filter: "22-alpine",
        limit: 5,
    });
    await call(client, "container_image_tags", { image: "node" });
    assert.deepEqual(urls, [
        "https://hub.docker.com/v2/repositories/library/node/tags?page_size=5&ordering=last_updated&name=22-alpine",
        "https://hub.docker.com/v2/repositories/library/node/tags?page_size=25&ordering=last_updated",
    ]);
    assert.equal(filtered.repository, "library/node");
    assert.equal(filtered.tag_count, 9303);
    assert.deepEqual(filtered.tags, [
        {
            tag: "22-alpine",
            last_pushed: "2026-11-11T20:38:21.732094Z",
            size_bytes: 61366181,
            digest: "sha256:5b05da3f",
            platforms: ["linux/amd64", "linux/arm/v7", "linux/arm64/v8"],
        },
    ]);
});
test("Docker Hub exact tag and rejected repository names", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json({
            name: "13.2-slim",
            last_updated: "2026-11-10T17:48:43.383832Z",
            full_size: 324679011,
            digest: "sha256:fa7bcee8",
            images: [{ architecture: "amd64", os: "linux" }],
        });
    });
    const client = await clientFor(t);
    const one = await call(client, "container_image_tags", {
        image: "grafana/grafana",
        tag: "13.2-slim",
    });
    assert.deepEqual(urls, [
        "https://hub.docker.com/v2/repositories/grafana/grafana/tags/13.2-slim",
    ]);
    assert.equal(one.tag_count, 1);
    assert.equal(one.tags[0].last_pushed, "2026-11-10T17:48:43.383832Z");
    assert.deepEqual(one.tags[0].platforms, ["linux/amd64"]);
    for (const image of ["node:22-alpine", "node@sha256:abc", "Node", "a/b/c"])
        await assert.rejects(imageTags({ image }), /tag|repository/i);
});

test("Docker Hub does not report ARM-only size as Linux/amd64", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            name: "latest",
            full_size: 4205320,
            images: [
                {
                    os: "linux",
                    architecture: "arm64",
                    variant: "v8",
                    size: 4205320,
                },
            ],
        }),
    );
    const client = await clientFor(t);
    const data = await call(client, "container_image_tags", {
        image: "arm64v8/alpine",
        tag: "latest",
    });
    assert.deepEqual(data.tags[0].platforms, ["linux/arm64/v8"]);
    assert.equal(data.tags[0].size_bytes, null);
});

test("product_lifecycle returns releases newest first, one release, or a clear miss", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        urls.push(url);
        assert.equal(init.headers.Authorization, undefined);
        return Response.json({
            schema_version: "1.2.1",
            result: {
                name: "nodejs",
                label: "Node.js",
                category: "framework",
                links: {
                    html: "https://endoflife.date/nodejs",
                    releasePolicy:
                        "https://nodejs.org/en/about/previous-releases",
                },
                releases: [
                    {
                        name: "26",
                        isLts: true,
                        isEol: false,
                        eolFrom: "2029-04-30",
                        isMaintained: true,
                        latest: { name: "26.13.1", date: "2026-11-11" },
                        custom: null,
                    },
                    {
                        name: "20",
                        isLts: true,
                        isEol: true,
                        eolFrom: "2026-04-30",
                        isMaintained: true,
                        latest: { name: "20.20.2", date: "2026-03-24" },
                        custom: null,
                    },
                ],
            },
        });
    });
    const client = await clientFor(t);
    const all = await call(client, "product_lifecycle", { product: "NodeJS" });
    assert.equal(all.label, "Node.js");
    assert.equal(all.link, "https://endoflife.date/nodejs");
    assert.deepEqual(
        all.releases.map((x) => x.name),
        ["26", "20"],
    );
    assert.equal("custom" in all.releases[0], false);
    const one = await call(client, "product_lifecycle", {
        product: "nodejs",
        release: "20",
    });
    assert.deepEqual(one.releases, [
        {
            name: "20",
            isLts: true,
            isEol: true,
            eolFrom: "2026-04-30",
            isMaintained: true,
            latest: { name: "20.20.2", date: "2026-03-24" },
        },
    ]);
    const miss = await client.callTool({
        name: "product_lifecycle",
        arguments: { product: "nodejs", release: "99" },
    });
    assert.equal(miss.isError, true);
    assert.match(miss.content[0].text, /No nodejs release named 99.*26, 20/);
    assert.deepEqual(urls, [
        "https://endoflife.date/api/v1/products/nodejs",
        "https://endoflife.date/api/v1/products/nodejs",
        "https://endoflife.date/api/v1/products/nodejs",
    ]);
    for (const args of [
        { product: "../full" },
        { product: "nodejs", release: "../x" },
    ])
        assert.equal(
            (
                await client.callTool({
                    name: "product_lifecycle",
                    arguments: args,
                })
            ).isError,
            true,
        );
    assert.equal(urls.length, 3);
});

test("product_lifecycle accepts an upstream alias with underscores", async (t) => {
    const upstream = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(
            url,
            "https://endoflife.date/api/v1/products/apache_hbase",
        );
        assert.equal(init.redirect, "follow");
        return Response.json({
            result: {
                name: "hbase",
                label: "Apache HBase",
                category: "database",
                releases: [{ name: "2.6", isEol: false }],
            },
        });
    });

    const client = await clientFor(t);
    const data = await call(client, "product_lifecycle", {
        product: "Apache_HBase",
        release: "2.6",
    });
    assert.equal(upstream.mock.callCount(), 1);
    assert.equal(data.product, "hbase");
    assert.deepEqual(data.releases, [{ name: "2.6", isEol: false }]);
});

test("spdx_license parses expressions, normalizes case, lists exceptions and unknown IDs from one cached list", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        urls.push(url);
        assert.equal(init.headers.Authorization, undefined);
        return Response.json({
            licenseListVersion: "3.29.0",
            licenses: [
                {
                    licenseId: "MIT",
                    name: "MIT License",
                    isOsiApproved: true,
                    isFsfLibre: true,
                    isDeprecatedLicenseId: false,
                    reference: "https://spdx.org/licenses/MIT.html",
                    seeAlso: ["https://opensource.org/license/MIT"],
                },
                {
                    licenseId: "GPL-2.0-or-later",
                    name: "GNU General Public License v2.0 or later",
                    isOsiApproved: true,
                    isFsfLibre: true,
                    isDeprecatedLicenseId: false,
                    reference:
                        "https://spdx.org/licenses/GPL-2.0-or-later.html",
                    seeAlso: [],
                },
                {
                    licenseId: "BUSL-1.1",
                    name: "Business Source License 1.1",
                    isOsiApproved: false,
                    isDeprecatedLicenseId: false,
                    reference: "https://spdx.org/licenses/BUSL-1.1.html",
                    seeAlso: [],
                },
            ],
        });
    });
    const client = await clientFor(t);
    const data = await call(client, "spdx_license", {
        expression:
            "(mit OR GPL-2.0-or-later WITH Classpath-exception-2.0) AND BUSL-1.1 AND Made-Up-1.0 AND MIT",
    });
    assert.equal(data.licenseListVersion, "3.29.0");
    assert.deepEqual(
        data.licenses.map((l) => [l.id, l.osiApproved, l.fsfLibre]),
        [
            ["MIT", true, true],
            ["GPL-2.0-or-later", true, true],
            ["BUSL-1.1", false, false],
        ],
    );
    assert.deepEqual(data.exceptions, ["Classpath-exception-2.0"]);
    assert.deepEqual(data.unknown, ["Made-Up-1.0"]);
    await call(client, "spdx_license", { expression: "MIT" });
    assert.deepEqual(urls, ["https://spdx.org/licenses/licenses.json"]);
});
test("pubdev lookup returns normalized metadata and validates names", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json({
            name: "http",
            isDiscontinued: false,
            latest: {
                version: "1.2.2",
                pubspec: {
                    description: "A composable HTTP client",
                    homepage: "https://dart.dev",
                    environment: { sdk: "^3.3.0" },
                    dependencies: { async: "^2.11.0" },
                },
            },
            versions: [{ version: "1.2.2", pubspec: {} }],
        });
    });
    const client = await clientFor(t);
    const pub = await call(client, "package_lookup", {
        ecosystem: "pubdev",
        name: "http",
    });
    assert.equal(pub.version, "1.2.2");
    assert.deepEqual(pub.dependencies, { async: "^2.11.0" });
    assert.deepEqual(urls, ["https://pub.dev/api/packages/http"]);

    await assert.rejects(
        lookup({ ecosystem: "pubdev", name: "Bad-Name" }),
        /Invalid pubdev/,
    );
});

test("Clojars supports group/artifact and single-segment names, caps recent versions and rejects version or invalid names", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        urls.push(url);
        assert.match(init.headers["User-Agent"], /hello@pollinations\.ai/);
        assert.equal(init.headers.Authorization, undefined);
        if (url.endsWith("/ring/ring-core"))
            return Response.json({
                group_name: "ring",
                jar_name: "ring-core",
                latest_release: "1.12.2",
                latest_version: "1.13.0-RC1",
                description: "Ring core libraries.",
                homepage: "https://github.com/ring-clojure/ring",
                downloads: 9876543,
                recent_versions: Array.from({ length: 12 }, (_, i) => ({
                    version: `1.12.${12 - i}`,
                    downloads: 100 + i,
                })),
            });
        return Response.json({
            group_name: "hiccup",
            jar_name: "hiccup",
            latest_release: null,
            latest_version: "2.0.0-RC3",
            description: "Fast library for rendering HTML in Clojure",
            homepage: "https://github.com/weavejester/hiccup",
            downloads: 1234567,
            recent_versions: [{ version: "2.0.0-RC3" }, { version: "1.0.5" }],
        });
    });

    const client = await clientFor(t);
    const ring = await call(client, "package_lookup", {
        ecosystem: "clojars",
        name: "ring/ring-core",
    });
    assert.deepEqual(ring, {
        ecosystem: "clojars",
        name: "ring/ring-core",
        group: "ring",
        artifact: "ring-core",
        version: "1.12.2",
        description: "Ring core libraries.",
        homepage: "https://github.com/ring-clojure/ring",
        downloads: 9876543,
        recentVersions: [
            "1.12.12",
            "1.12.11",
            "1.12.10",
            "1.12.9",
            "1.12.8",
            "1.12.7",
            "1.12.6",
            "1.12.5",
            "1.12.4",
            "1.12.3",
        ],
        registryUrl: "https://clojars.org/ring/ring-core",
    });

    const hiccup = await call(client, "package_lookup", {
        ecosystem: "clojars",
        name: "hiccup",
    });
    assert.equal(hiccup.name, "hiccup/hiccup");
    assert.equal(hiccup.group, "hiccup");
    assert.equal(hiccup.artifact, "hiccup");
    assert.equal(hiccup.version, "2.0.0-RC3");
    assert.deepEqual(hiccup.recentVersions, ["2.0.0-RC3", "1.0.5"]);
    assert.equal(hiccup.registryUrl, "https://clojars.org/hiccup/hiccup");

    const withVersion = await client.callTool({
        name: "package_lookup",
        arguments: {
            ecosystem: "clojars",
            name: "ring/ring-core",
            version: "1.12.2",
        },
    });
    assert.equal(withVersion.isError, true);
    assert.match(withVersion.content[0].text, /omit version/i);

    for (const bad of ["../bad", "a/b/c", ".bad", "bad.", "a..b", "a/.bad"])
        await assert.rejects(
            lookup({ ecosystem: "clojars", name: bad }),
            /Invalid clojars package name/,
        );

    assert.deepEqual(urls, [
        "https://clojars.org/api/artifacts/ring/ring-core",
        "https://clojars.org/api/artifacts/hiccup/hiccup",
    ]);
});
test("CRAN latest and pinned versions return package metadata", async (t) => {
    const latest = {
        Package: "ggplot2",
        Version: "3.5.2",
        Title: "Create Elegant Data Visualisations Using the Grammar of Graphics",
        Description: "A system for declaratively creating graphics.",
        License: "MIT + file LICENSE",
        Maintainer: "Thomas Lin Pedersen <thomas.pedersen@posit.co>",
        URL: "https://ggplot2.tidyverse.org, https://github.com/tidyverse/ggplot2",
        Depends: { R: ">= 3.5" },
        Imports: { cli: "*", glue: "*", rlang: ">= 1.1.0" },
        "Date/Publication": "2025-04-09 16:00:02 UTC",
    };
    const pinned = {
        ...latest,
        Version: "3.5.1",
        "Date/Publication": "2024-04-23 09:00:03 UTC",
    };
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        return Response.json(url.endsWith("/3.5.1") ? pinned : latest);
    });
    const client = await clientFor(t);
    const data = await call(client, "package_lookup", {
        ecosystem: "cran",
        name: "ggplot2",
    });
    assert.deepEqual(data, {
        ecosystem: "cran",
        name: "ggplot2",
        version: "3.5.2",
        title: latest.Title,
        description: latest.Description,
        license: latest.License,
        maintainer: latest.Maintainer,
        url: latest.URL,
        depends: latest.Depends,
        imports: latest.Imports,
        publishedAt: latest["Date/Publication"],
        registryUrl: "https://cran.r-project.org/package=ggplot2",
    });
    const exact = await call(client, "package_lookup", {
        ecosystem: "cran",
        name: "ggplot2",
        version: "3.5.1",
    });
    assert.equal(exact.version, "3.5.1");
    assert.equal(exact.publishedAt, "2024-04-23 09:00:03 UTC");
    assert.equal(
        exact.registryUrl,
        "https://cran.r-project.org/package=ggplot2",
    );
    assert.deepEqual(urls, [
        "https://crandb.r-pkg.org/ggplot2",
        "https://crandb.r-pkg.org/ggplot2/3.5.1",
    ]);
});
test("CRAN rejects invalid package names without upstream calls", async (t) => {
    t.mock.method(globalThis, "fetch", () => {
        assert.fail("Unexpected upstream call");
    });
    const client = await clientFor(t);
    for (const name of ["a", "1pkg", "pkg.", "foo..bar"]) {
        await assert.rejects(
            lookup({ ecosystem: "cran", name }),
            /Invalid cran package name/,
        );
        const result = await client.callTool({
            name: "package_lookup",
            arguments: { ecosystem: "cran", name },
        });
        assert.equal(result.isError, true);
    }
});

test("Hex.pm latest, pinned version, retired release metadata, and invalid names", async (t) => {
    const latestPayload = {
        name: "phoenix",
        latest_stable_version: "1.7.14",
        latest_version: "1.8.0-rc.0",
        meta: {
            description: "Productive. Reliable. Fast.",
            licenses: ["MIT"],
            links: {
                GitHub: "https://github.com/phoenixframework/phoenix",
                Website: "https://www.phoenixframework.org",
            },
        },
        downloads: { all: 34567890, recent: 123456, week: 30000, day: 5000 },
        updated_at: "2026-10-01T12:00:00Z",
        html_url: "https://hex.pm/packages/phoenix",
        releases: [{ version: "1.8.0-rc.0" }, { version: "1.7.14" }],
    };
    const pinnedPayload = {
        version: "1.7.14",
        has_docs: true,
        retirement: null,
        requirements: {
            plug: { app: "plug", optional: false, requirement: "~> 1.14" },
            telemetry: {
                app: "telemetry",
                optional: false,
                requirement: "~> 0.4 or ~> 1.0",
            },
        },
        inserted_at: "2024-06-19T14:22:10Z",
        html_url: "https://hex.pm/packages/phoenix/1.7.14",
    };
    const retiredPayload = {
        version: "1.6.0",
        has_docs: false,
        retirement: {
            reason: "security",
            message: "Upgrade to 1.7.14",
        },
        requirements: {},
        inserted_at: "2021-09-24T10:00:00Z",
    };
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(url);
        if (url === "https://hex.pm/api/packages/phoenix")
            return Response.json(latestPayload);
        if (url === "https://hex.pm/api/packages/phoenix/releases/1.7.14")
            return Response.json(pinnedPayload);
        if (url === "https://hex.pm/api/packages/phoenix/releases/1.6.0")
            return Response.json(retiredPayload);
        assert.fail(`Unexpected URL: ${url}`);
    });
    const client = await clientFor(t);

    const latest = await call(client, "package_lookup", {
        ecosystem: "hex",
        name: "phoenix",
    });
    assert.deepEqual(latest, {
        ecosystem: "hex",
        name: "phoenix",
        version: "1.7.14",
        latestVersion: "1.8.0-rc.0",
        description: "Productive. Reliable. Fast.",
        licenses: ["MIT"],
        links: latestPayload.meta.links,
        downloads: latestPayload.downloads,
        updatedAt: "2026-10-01T12:00:00Z",
        registryUrl: "https://hex.pm/packages/phoenix",
    });

    const pinned = await call(client, "package_lookup", {
        ecosystem: "hex",
        name: "phoenix",
        version: "1.7.14",
    });
    assert.equal(pinned.ecosystem, "hex");
    assert.equal(pinned.name, "phoenix");
    assert.equal(pinned.version, "1.7.14");
    assert.equal(pinned.hasDocs, true);
    assert.equal(pinned.retirement, undefined);
    assert.deepEqual(pinned.requirements, pinnedPayload.requirements);
    assert.equal(pinned.insertedAt, "2024-06-19T14:22:10Z");
    assert.equal(pinned.registryUrl, "https://hex.pm/packages/phoenix/1.7.14");

    const retired = await call(client, "package_lookup", {
        ecosystem: "hex",
        name: "phoenix",
        version: "1.6.0",
    });
    assert.equal(retired.version, "1.6.0");
    assert.equal(retired.hasDocs, false);
    assert.deepEqual(retired.retirement, {
        reason: "security",
        message: "Upgrade to 1.7.14",
    });
    assert.equal(retired.registryUrl, "https://hex.pm/packages/phoenix/1.6.0");

    assert.deepEqual(urls, [
        "https://hex.pm/api/packages/phoenix",
        "https://hex.pm/api/packages/phoenix/releases/1.7.14",
        "https://hex.pm/api/packages/phoenix/releases/1.6.0",
    ]);
});

test("Hex.pm invalid package names fail with zero upstream calls", async (t) => {
    t.mock.method(globalThis, "fetch", () => {
        assert.fail("Unexpected upstream call");
    });
    const client = await clientFor(t);
    for (const name of [
        "Phoenix",
        "1phoenix",
        "_phoenix",
        "my-pkg",
        "../phoenix",
        "a".repeat(65),
    ]) {
        const result = await client.callTool({
            name: "package_lookup",
            arguments: { ecosystem: "hex", name },
        });
        assert.equal(result.isError, true);
        await assert.rejects(
            lookup({ ecosystem: "hex", name }),
            /Invalid hex package name/,
        );
    }
});

test("nuget_package matches NuGet-normalized versions", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            data: [
                {
                    id: "Newtonsoft.Json",
                    version: "13.0.3",
                    versions: [
                        { version: "5.0.1.1" },
                        { version: "13.0.3-beta.1" },
                        { version: "13.0.3", downloads: 42 },
                    ],
                },
            ],
        }),
    );
    const client = await clientFor(t);
    for (const version of ["13.0.3.0", "13.00.3", "13.0.3+build.9"]) {
        const data = await call(client, "nuget_package", {
            id: "Newtonsoft.Json",
            version,
        });
        assert.deepEqual(data.requestedVersion, {
            version: "13.0.3",
            downloads: 42,
            isPrerelease: false,
        });
    }
    const preview = await call(client, "nuget_package", {
        id: "Newtonsoft.Json",
        version: "13.0.3-BETA.1",
    });
    assert.equal(preview.requestedVersion.version, "13.0.3-beta.1");
    const revised = await call(client, "nuget_package", {
        id: "Newtonsoft.Json",
        version: "5.0.1.1",
    });
    assert.equal(revised.requestedVersion.version, "5.0.1.1");
    for (const version of ["13.0.4", "5.0.1", "13.0.3+"]) {
        const failure = await client.callTool({
            name: "nuget_package",
            arguments: { id: "Newtonsoft.Json", version },
        });
        assert.equal(failure.isError, true);
    }
});

test("F-Droid versions list the suggested version and every published version", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        urls.push(url);
        assert.equal(
            url,
            "https://f-droid.org/api/v1/packages/org.fdroid.fdroid",
        );
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(init.headers.Cookie, undefined);
        assert.match(init.headers["User-Agent"], /hello@pollinations.ai/);
        assert.equal(init.redirect, "follow");
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json({
            packageName: "org.fdroid.fdroid",
            suggestedVersionCode: 2000053,
            packages: [
                { versionName: "2.0.3", versionCode: 2000053 },
                { versionName: "2.0.2", versionCode: 2000052 },
                { versionName: "2.0.1", versionCode: 2000051 },
            ],
        });
    });
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "fdroid_versions", {
            package: "org.fdroid.fdroid",
        }),
        {
            package: "org.fdroid.fdroid",
            suggestedVersionCode: 2000053,
            suggestedVersion: "2.0.3",
            versions: [
                { versionName: "2.0.3", versionCode: 2000053 },
                { versionName: "2.0.2", versionCode: 2000052 },
                { versionName: "2.0.1", versionCode: 2000051 },
            ],
            registryUrl: "https://f-droid.org/packages/org.fdroid.fdroid/",
        },
    );
    assert.deepEqual(urls, [
        "https://f-droid.org/api/v1/packages/org.fdroid.fdroid",
    ]);
    for (const packageId of [
        "not a package",
        "org.fdroid..fdroid",
        "1org.fdroid",
        "org/fdroid/fdroid",
    ])
        await assert.rejects(
            fdroidVersions({ package: packageId }),
            /Android package id/,
        );
});

test("F-Droid unknown packages 404 and malformed responses are clean errors", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () => new Response('{"error":"NOT_FOUND"}', { status: 404 }),
    );
    const client = await clientFor(t);
    const missing = await client.callTool({
        name: "fdroid_versions",
        arguments: { package: "com.example.nonexistent.package.xyz" },
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /f-droid\.org returned HTTP 404/);
    stub.mock.mockImplementation(async () =>
        Response.json({ packageName: "org.fdroid.fdroid" }),
    );
    await assert.rejects(
        fdroidVersions({ package: "org.fdroid.fdroid" }),
        /unexpected response/,
    );
});

test("archlinux_package looks up an exact package and formats its fields", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        assert.equal(url.origin, "https://archlinux.org");
        assert.equal(url.pathname, "/packages/search/json/");
        assert.equal(url.searchParams.get("name"), "firefox");
        assert.equal(url.searchParams.get("limit"), "10");
        assert.equal(url.searchParams.get("q"), null);
        return Response.json({
            version: 2,
            limit: 10,
            valid: true,
            count: 1,
            results: [
                {
                    pkgname: "firefox",
                    pkgbase: "firefox",
                    pkgver: "162.0.2",
                    pkgrel: "1",
                    epoch: 1,
                    pkgdesc: "Fast, Private & Safe Web Browser",
                    repo: "extra",
                    arch: "x86_64",
                    url: "https://www.firefox.com/",
                    licenses: ["MPL-2.0"],
                    groups: [],
                    provides: ["firefox"],
                    depends: ["gtk3", "nss"],
                    optdepends: ["profile-sync-daemon: reduce disk writes"],
                    conflicts: ["firefox-esr"],
                    replaces: [],
                    maintainers: ["heftig"],
                    packager: "eworm",
                    compressed_size: "92785856",
                    installed_size: "323105261",
                    build_date: "2026-12-21T20:22:05.665Z",
                    last_update: "2026-12-21T20:22:05.665Z",
                    flag_date: null,
                },
            ],
        });
    });
    const data = await call(await clientFor(t), "archlinux_package", {
        name: "firefox",
    });
    assert.deepEqual(data.lookup, { name: "firefox" });
    assert.equal(data.total, 1);
    assert.equal(data.results.length, 1);
    assert.deepEqual(data.results[0], {
        name: "firefox",
        base: "firefox",
        version: "1:162.0.2-1",
        description: "Fast, Private & Safe Web Browser",
        repo: "extra",
        arch: "x86_64",
        url: "https://www.firefox.com/",
        licenses: ["MPL-2.0"],
        groups: [],
        provides: ["firefox"],
        depends: ["gtk3", "nss"],
        optionalDepends: ["profile-sync-daemon: reduce disk writes"],
        conflicts: ["firefox-esr"],
        replaces: [],
        maintainers: ["heftig"],
        packager: "eworm",
        compressedSize: 92785856,
        installedSize: 323105261,
        buildDate: "2026-12-21T20:22:05.665Z",
        lastUpdate: "2026-12-21T20:22:05.665Z",
        flaggedDate: null,
        packageUrl: "https://archlinux.org/packages/extra/x86_64/firefox/",
    });
});

test("archlinux_package searches by keyword, caps results and validates input", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        if (
            url.searchParams.get("q") === "zzzznotapkgzzz" ||
            url.searchParams.get("name") === "nonexistentpkgzzz"
        )
            return Response.json({
                version: 2,
                valid: true,
                count: 0,
                results: [],
            });
        return Response.json({
            version: 2,
            valid: true,
            count: 231,
            results: [
                { pkgname: "browserpass-firefox", repo: "extra", arch: "any" },
                { pkgname: "curl-impersonate", repo: "extra", arch: "x86_64" },
                { pkgname: "dump_syms", repo: "extra", arch: "x86_64" },
            ],
        });
    });
    const c = await clientFor(t);
    const data = await call(c, "archlinux_package", {
        query: "firefox",
        limit: 2,
    });
    assert.deepEqual(data.lookup, { query: "firefox" });
    assert.equal(data.total, 231);
    assert.equal(data.results.length, 2);
    assert.equal(urls.length, 1);
    assert.equal(urls[0].searchParams.get("q"), "firefox");
    assert.equal(urls[0].searchParams.get("limit"), "2");
    assert.equal(urls[0].searchParams.get("name"), null);
    assert.equal(
        data.results[0].packageUrl,
        "https://archlinux.org/packages/extra/any/browserpass-firefox/",
    );
    const empty = await call(c, "archlinux_package", {
        query: "zzzznotapkgzzz",
    });
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.results, []);
    for (const args of [
        { name: "nonexistentpkgzzz" },
        { name: "Firefox" },
        { name: "firefox", query: "browser" },
        { limit: 5 },
    ]) {
        const result = await c.callTool({
            name: "archlinux_package",
            arguments: args,
        });
        assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.equal(urls.length, 3);
});

test("archlinux_package rejects an invalid upstream response", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ version: 2, valid: false, results: [] }),
    );
    const result = await (await clientFor(t)).callTool({
        name: "archlinux_package",
        arguments: { query: "firefox" },
    });
    assert.equal(result.isError, true);
    assert.match(
        result.content[0].text,
        /Arch Linux package search rejected the request/,
    );
});

test("wordpress_plugin returns sanitized plugin metadata from the fixed API", async (t) => {
    let seen;
    t.mock.method(globalThis, "fetch", async (url, init) => {
        seen = { url: String(url), init };
        return Response.json({
            name: "Akismet Anti-spam: Spam Protection",
            slug: "akismet",
            version: "5.7.2",
            author: '<a href="https://profiles.wordpress.org/automattic/">Automattic</a>',
            author_profile: "https://profiles.wordpress.org/automattic/",
            rating: 94,
            num_ratings: 1187,
            active_installs: 5000000,
            requires: "5.8",
            tested: "7.2",
            requires_php: "5.6.20",
            last_updated: "2026-12-08 11:33am GMT",
            added: "2005-10-25",
            homepage: "https://akismet.com/",
            support_url: "https://wordpress.org/support/plugin/akismet/",
            download_link:
                "https://downloads.wordpress.org/plugin/akismet.5.7.2.zip",
            tags: {
                "anti-spam": "anti-spam",
                antispam: "antispam",
                comments: "comments",
            },
            sections: {
                description:
                    "<p>The best anti-spam protection &amp; more &#8211; for comments.</p>",
            },
        });
    });
    const c = await clientFor(t);
    const data = await call(c, "wordpress_plugin", { slug: "akismet" });
    assert.equal(
        seen.url,
        "https://api.wordpress.org/plugins/info/1.2/?action=plugin_information&request%5Bslug%5D=akismet",
    );
    assert.equal(seen.init.headers.Authorization, undefined);
    assert.equal(seen.init.headers.Cookie, undefined);
    assert.match(seen.init.headers["User-Agent"], /hello@pollinations\.ai/);
    assert.equal(seen.init.redirect, "follow");
    assert.deepEqual(data, {
        slug: "akismet",
        name: "Akismet Anti-spam: Spam Protection",
        version: "5.7.2",
        author: "Automattic",
        authorProfile: "https://profiles.wordpress.org/automattic/",
        description:
            "The best anti-spam protection & more \u2013 for comments.",
        rating: 94,
        numRatings: 1187,
        activeInstalls: 5000000,
        requires: "5.8",
        tested: "7.2",
        requiresPhp: "5.6.20",
        lastUpdated: "2026-12-08 11:33am GMT",
        added: "2005-10-25",
        homepage: "https://akismet.com/",
        supportUrl: "https://wordpress.org/support/plugin/akismet/",
        downloadLink:
            "https://downloads.wordpress.org/plugin/akismet.5.7.2.zip",
        tags: ["anti-spam", "antispam", "comments"],
        wordpressUrl: "https://wordpress.org/plugins/akismet/",
    });
});

test("wordpress_plugin reports missing plugins and malformed responses", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response('{"error":"Plugin not found."}', { status: 404 }),
    );
    const c = await clientFor(t);
    const missing = await c.callTool({
        name: "wordpress_plugin",
        arguments: { slug: "missing-plugin" },
    });
    assert.equal(missing.isError, true);
    assert.match(
        missing.content[0].text,
        /no plugin with slug "missing-plugin"/,
    );
    stub.mock.mockImplementation(async () => Response.json({ name: 123 }));
    await assert.rejects(
        wordpressPlugin({ slug: "akismet" }),
        /unexpected response/,
    );
    await assert.rejects(
        wordpressPlugin({ slug: "Akismet" }),
        /WordPress\.org plugin slug/,
    );
});

// Answers querybatch from `batches` in order and advisory reads from `records`.
function mockOsv(t, batches, records = {}) {
    const seen = { queries: [], reads: [] };
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, "api.osv.dev");
        if (url.pathname === "/v1/querybatch") {
            assert.equal(init.method, "POST");
            seen.queries.push(JSON.parse(init.body).queries);
            return Response.json({ results: batches.shift() });
        }
        const id = url.pathname.replace("/v1/vulns/", "");
        seen.reads.push(id);
        return records[id]
            ? Response.json(records[id])
            : new Response("nope", { status: 500 });
    });
    return seen;
}
const pypi = (name, version = "1.0") => ({ ecosystem: "PyPI", name, version });
const ids = (...list) => ({ vulns: list.map((id) => ({ id })) });

test("osv_query_batch keeps input order and names fixes for that package only", async (t) => {
    const seen = mockOsv(t, [[{}, ids("GHSA-a")]], {
        "GHSA-a": {
            id: "GHSA-a",
            aliases: ["CVE-1"],
            details: "Only details, no summary",
            database_specific: { severity: "HIGH" },
            affected: [
                {
                    package: { ecosystem: "PyPI", name: "my-pkg" },
                    ranges: [
                        {
                            type: "ECOSYSTEM",
                            events: [{ introduced: "0" }, { fixed: "1.2" }],
                        },
                        { type: "GIT", events: [{ fixed: "abc123" }] },
                    ],
                },
                {
                    package: { ecosystem: "PyPI", name: "other" },
                    ranges: [{ type: "ECOSYSTEM", events: [{ fixed: "9.9" }] }],
                },
            ],
        },
    });
    const data = await call(await clientFor(t), "osv_query_batch", {
        packages: [pypi("clean"), pypi("My_Pkg")],
    });
    assert.deepEqual(seen.queries[0][1], {
        package: { ecosystem: "PyPI", name: "My_Pkg" },
        version: "1.0",
    });
    assert.equal(data.vulnerablePackages, 1);
    assert.equal(data.incompletePackages, 0);
    assert.equal(data.advisoriesWithoutDetails, 0);
    assert.deepEqual(data.packages[0], {
        ...pypi("clean"),
        complete: true,
        vulnerabilities: [],
    });
    assert.deepEqual(data.packages[1].vulnerabilities, [
        {
            id: "GHSA-a",
            aliases: ["CVE-1"],
            summary: "Only details, no summary",
            severity: "HIGH",
            fixedVersions: ["1.2"],
        },
    ]);
});

test("osv_query_batch names the fix for a crate written with an underscore", async (t) => {
    const ecosystem = "crates.io";
    mockOsv(t, [[ids("RUSTSEC-1")]], {
        "RUSTSEC-1": {
            id: "RUSTSEC-1",
            affected: [
                {
                    package: { ecosystem, name: "crossbeam-channel" },
                    ranges: [{ type: "SEMVER", events: [{ fixed: "0.5.15" }] }],
                },
            ],
        },
    });
    const data = await call(await clientFor(t), "osv_query_batch", {
        packages: [{ ecosystem, name: "crossbeam_channel", version: "0.5.14" }],
    });
    assert.deepEqual(data.packages[0].vulnerabilities[0].fixedVersions, [
        "0.5.15",
    ]);
});

test("osv_query_batch pages only unfinished queries and flags what remains", async (t) => {
    const more = { next_page_token: "more" };
    const seen = mockOsv(t, [
        [{}, { ...ids("A"), ...more }],
        [{ ...ids("B"), ...more }],
        [more],
        [more],
        [more],
    ]);
    const data = await call(await clientFor(t), "osv_query_batch", {
        packages: [pypi("one"), pypi("two")],
    });
    assert.equal(seen.queries.length, 5);
    assert.equal(seen.queries[1].length, 1);
    assert.equal(seen.queries[1][0].package.name, "two");
    assert.equal(seen.queries[1][0].page_token, "more");
    assert.equal(data.incompletePackages, 1);
    assert.equal(data.packages[0].complete, true);
    assert.equal(data.packages[1].complete, false);
    // Both ids survive although their details could not be read.
    assert.deepEqual(data.packages[1].vulnerabilities, [
        { id: "A" },
        { id: "B" },
    ]);
    assert.equal(data.advisoriesWithoutDetails, 2);
});

test("osv_query_batch shares detail reads and puts malware reports first", async (t) => {
    const noisy = Array.from({ length: 50 }, (_, i) => `GHSA-${i}`);
    const seen = mockOsv(t, [[ids(...noisy), ids("GHSA-x", "MAL-1")]]);
    const data = await call(await clientFor(t), "osv_query_batch", {
        packages: [pypi("noisy"), pypi("bad")],
    });
    assert.equal(seen.reads.length, 30);
    assert.ok(seen.reads.includes("MAL-1"));
    assert.ok(seen.reads.includes("GHSA-x"));
    assert.equal(data.packages[0].vulnerabilities.length, 50);
    assert.equal(data.packages[1].vulnerabilities[0].id, "MAL-1");
});

test("osv_query_batch reads a malware report behind 30 other packages", async (t) => {
    const others = Array.from({ length: 30 }, (_, i) => ids(`GHSA-${i}`));
    const seen = mockOsv(t, [[...others, ids("MAL-1")]]);
    await call(await clientFor(t), "osv_query_batch", {
        packages: [...others.map((_, i) => pypi(`p${i}`)), pypi("bad")],
    });
    assert.equal(seen.reads.length, 30);
    assert.equal(seen.reads[0], "MAL-1");
});

test("osv_query_batch refuses oversized input and mismatched results", async (t) => {
    const seen = mockOsv(t, [[{}]]);
    const client = await clientFor(t);
    for (const packages of [[], Array(101).fill(pypi("a"))]) {
        const result = await client
            .callTool({ name: "osv_query_batch", arguments: { packages } })
            .catch(() => ({ isError: true }));
        assert.equal(result.isError, true);
    }
    assert.equal(seen.queries.length, 0);
    const result = await client.callTool({
        name: "osv_query_batch",
        arguments: { packages: [pypi("a"), pypi("b")] },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /unexpected number of results/);
});
