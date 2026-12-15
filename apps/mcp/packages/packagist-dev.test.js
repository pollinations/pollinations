import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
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

test("Packagist looks up explicit development versions in the ~dev feed", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        if (String(url).endsWith("~dev.json"))
            return Response.json({
                minified: "composer/2.0",
                packages: {
                    "monolog/monolog": [
                        {
                            name: "monolog/monolog",
                            version: "dev-main",
                            version_normalized: "dev-main",
                            description: "Logging for PHP",
                            license: ["MIT"],
                            require: { php: ">=8.2" },
                        },
                        {
                            version: "2.x-dev",
                            version_normalized: "2.x-dev",
                        },
                    ],
                },
            });
        return Response.json({
            packages: {
                "monolog/monolog": [
                    {
                        name: "monolog/monolog",
                        version: "v3.2.0",
                        version_normalized: "3.2.0.0",
                    },
                ],
            },
        });
    });
    const client = await clientFor(t);
    const branch = await call(client, "package_lookup", {
        ecosystem: "packagist",
        name: "monolog/monolog",
        version: "dev-main",
    });
    assert.equal(branch.version, "dev-main");
    assert.deepEqual(branch.dependencies, { php: ">=8.2" });
    const numeric = await call(client, "package_lookup", {
        ecosystem: "packagist",
        name: "monolog/monolog",
        version: "2.x-dev",
    });
    assert.equal(numeric.version, "2.x-dev");
    const latest = await call(client, "package_lookup", {
        ecosystem: "packagist",
        name: "monolog/monolog",
    });
    assert.equal(latest.version, "v3.2.0");
    assert.deepEqual(urls, [
        "https://packagist.org/p2/monolog/monolog~dev.json",
        "https://packagist.org/p2/monolog/monolog~dev.json",
        "https://packagist.org/p2/monolog/monolog.json",
    ]);
});
