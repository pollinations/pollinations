import assert from "node:assert/strict";
import test from "node:test";
import { dataciteTools } from "./tools/datacite.js";

const search = dataciteTools[0][3];
const doi = dataciteTools[1][3];
const titles = [
    { title: "A typed subtitle", titleType: "Subtitle" },
    { title: "The main title" },
];

test("datacite_search prefers a main title over a subtitle", async () => {
    const result = await search({ query: "x", limit: 5 }, async () => ({
        meta: { total: 1 },
        data: [{ attributes: { titles } }],
    }));
    assert.equal(result.results[0].title, "The main title");
});

test("datacite_doi prefers a main title over a subtitle", async () => {
    const result = await doi({ doi: "10.5281/zenodo.1" }, async () => ({
        data: { attributes: { titles } },
    }));
    assert.equal(result.title, "The main title");
});

test("keeps a subtitle when there is no main title", async () => {
    const result = await search({ query: "x", limit: 5 }, async () => ({
        meta: { total: 1 },
        data: [
            {
                attributes: {
                    titles: [{ title: "Only subtitle", titleType: "Subtitle" }],
                },
            },
        ],
    }));
    assert.equal(result.results[0].title, "Only subtitle");
});
