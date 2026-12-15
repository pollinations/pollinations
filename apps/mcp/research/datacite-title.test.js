import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

afterEach(() => mock.restoreAll());

async function client(t) {
    const client = new Client({ name: "research-test", version: "1" });
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://private.test/"), {
            requestInit: {
                headers: {
                    Authorization: "Bearer sk_never_forward",
                    Cookie: "never=forward",
                },
            },
            fetch: (input, init) =>
                worker.fetch(
                    input instanceof Request ? input : new Request(input, init),
                ),
        }),
    );
    t.after(() => client.close());
    return client;
}

const value = (result) => JSON.parse(result.content[0].text);
const call = async (client, name, args) => {
    return client.callTool({ name, arguments: args });
};

test("DataCite prefers the main title over a leading subtitle", async (t) => {
    const titles = [
        { title: "A leading subtitle", titleType: "Subtitle" },
        { title: "   " },
        { title: "The main title" },
    ];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (url.pathname === "/dois") {
            return Response.json({
                meta: { total: 1 },
                data: [{ id: "10.5281/zenodo.2", attributes: { titles } }],
            });
        }
        return Response.json({
            data: { attributes: { titles } },
        });
    });
    const c = await client(t);
    const search = value(
        await call(c, "datacite_search", { query: "main title" }),
    );
    assert.equal(search.results[0].title, "The main title");
    const doi = value(
        await call(c, "datacite_doi", { doi: "10.5281/zenodo.2" }),
    );
    assert.equal(doi.title, "The main title");

    mock.method(globalThis, "fetch", async () =>
        Response.json({
            data: {
                attributes: {
                    titles: [{ title: "Only subtitle", titleType: "Subtitle" }],
                },
            },
        }),
    );
    const fallback = value(
        await call(c, "datacite_doi", { doi: "10.5281/zenodo.2" }),
    );
    assert.equal(fallback.title, "Only subtitle");
});
