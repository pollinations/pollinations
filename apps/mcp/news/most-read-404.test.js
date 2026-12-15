import assert from "node:assert/strict";
import test from "node:test";
import { mostReadTools } from "./tools/most-read.js";

const mostRead = mostReadTools[0][3];
const feed = {
    mostread: {
        date: "2026-12-14Z",
        articles: [{ title: "Fallback", views: 5 }],
    },
};

test("wikipedia_most_read looks back when today's feed returns 404", async (t) => {
    const paths = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        paths.push(new URL(input).pathname);
        if (paths.length === 1) return new Response("missing", { status: 404 });
        return Response.json(feed);
    });

    const result = await mostRead({
        date: undefined,
        language: "en",
        limit: 10,
    });

    assert.equal(paths.length, 2);
    assert.equal(result.articles[0].title, "Fallback");
});

test("wikipedia_most_read still reports an explicit date's 404", async (t) => {
    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response("missing", { status: 404 }),
    );

    await assert.rejects(
        () => mostRead({ date: "2026-12-01", language: "en", limit: 10 }),
        /HTTP 404/,
    );
});
