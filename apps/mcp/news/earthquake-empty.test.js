import assert from "node:assert/strict";
import test from "node:test";
import { earthquakeTools } from "./tools/earthquakes.js";

const search = earthquakeTools[0][3];
const event = earthquakeTools[1][3];
const searchArgs = { min_magnitude: 4.5, order: "time", limit: 10 };

test("earthquake_search returns an empty list when USGS has no matches", async (t) => {
    let status = 204;
    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(null, { status }),
    );
    assert.deepEqual(await search(searchArgs), []);

    status = 404;
    assert.deepEqual(await search(searchArgs), []);

    // A genuine upstream failure is still an error.
    status = 500;
    await assert.rejects(() => search(searchArgs), /HTTP 500/);
});

test("earthquake_event reports a missing event for no-data responses", async (t) => {
    let status = 204;
    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(null, { status }),
    );
    await assert.rejects(
        () => event({ id: "us6000tytg" }),
        /No earthquake with id/,
    );

    status = 404;
    await assert.rejects(
        () => event({ id: "us6000tytg" }),
        /No earthquake with id/,
    );
});
