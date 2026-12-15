import assert from "node:assert/strict";
import test from "node:test";
import { nugetTools } from "./tools/nuget.js";

const nugetPackage = nugetTools[0][3];

function mockEntry(tags) {
    return {
        totalHits: 1,
        data: [
            {
                id: "Example.Package",
                version: "1.0.0",
                tags,
                versions: [{ version: "1.0.0" }],
            },
        ],
    };
}

test("nuget_package keeps tags that the search index returns as text", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(mockEntry("  json   serialization .NET  ")),
    );
    const data = await nugetPackage({ id: "Example.Package" });
    assert.deepEqual(data.tags, ["json", "serialization", ".NET"]);
});

test("nuget_package keeps array tags and an empty list when tags are missing", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(mockEntry(["json", "serialization"])),
    );
    const withArray = await nugetPackage({ id: "Example.Package" });
    assert.deepEqual(withArray.tags, ["json", "serialization"]);

    t.mock.method(globalThis, "fetch", async () =>
        Response.json(mockEntry(undefined)),
    );
    const missing = await nugetPackage({ id: "Example.Package" });
    assert.deepEqual(missing.tags, []);
});
