import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { MCP_USAGE_HEADERS } from "../../../shared/registry/mcp.ts";
import { createWorker } from "./worker.js";

function createHarness() {
    const calls = [];
    const worker = createWorker({
        fetchImpl: async (url, init) => {
            calls.push({ url, init, body: JSON.parse(init.body) });
            assert.equal(
                init.headers.Authorization,
                "Bearer test-firecrawl-key",
            );
            if (url.endsWith("/search")) {
                return Response.json({
                    success: true,
                    creditsUsed: 2,
                    data: {
                        web: [
                            {
                                title: "Pollinations",
                                url: "https://pollinations.ai",
                                description: "Open-source generative AI.",
                            },
                        ],
                    },
                });
            }
            if (url.endsWith("/scrape")) {
                if (JSON.parse(init.body).url === "https://paid.example/") {
                    return Response.json(
                        { success: false, error: "Insufficient credits" },
                        { status: 402 },
                    );
                }
                if (JSON.parse(init.body).url === "https://missing.invalid/") {
                    return Response.json(
                        { success: false, error: "DNS resolution failed" },
                        { status: 400 },
                    );
                }
                return Response.json({
                    success: true,
                    data: {
                        markdown: "First page",
                        metadata: {
                            title: "One",
                            url: "https://example.com/one",
                            creditsUsed: 1,
                        },
                    },
                });
            }
            return new Response("Not found", { status: 404 });
        },
    });
    return { calls, env: { FIRECRAWL_API_KEY: "test-firecrawl-key" }, worker };
}

async function connect(worker, env, responses) {
    const client = new Client(
        { name: "firecrawl-mcp-test", version: "0.0.1" },
        { capabilities: {} },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://firecrawl.internal"),
        {
            fetch: async (input, init) => {
                const request =
                    input instanceof Request ? input : new Request(input, init);
                const response = await worker.fetch(request, env);
                responses.push(response.clone());
                return response;
            },
        },
    );
    await client.connect(transport);
    return client;
}

test("lists Firecrawl's tools without usage", async () => {
    const { calls, env, worker } = createHarness();
    const responses = [];
    const client = await connect(worker, env, responses);
    const { tools } = await client.listTools();
    assert.deepEqual(
        tools.map(({ name }) => name),
        ["firecrawl_search", "firecrawl_scrape"],
    );
    assert.equal(tools[0].inputSchema.properties.limit.maximum, 10);
    assert.equal(calls.length, 0);
    assert.equal(
        responses.some((response) =>
            response.headers.has(MCP_USAGE_HEADERS.cost),
        ),
        false,
    );
    await client.close();
});

test("searches Firecrawl and reports the credits used", async () => {
    const { calls, env, worker } = createHarness();
    const responses = [];
    const client = await connect(worker, env, responses);
    const result = await client.callTool({
        name: "firecrawl_search",
        arguments: { query: "Pollinations", limit: 5 },
    });
    assert.match(result.content[0].text, /https:\/\/pollinations\.ai/);
    assert.deepEqual(calls[0].body, {
        query: "Pollinations",
        limit: 5,
        origin: "pollinations",
    });
    const response = responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0.00198");
    assert.equal(
        response.headers.get(MCP_USAGE_HEADERS.tool),
        "firecrawl_search",
    );
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "200");
    assert.equal(
        response.headers.get(MCP_USAGE_HEADERS.adjustmentId),
        "firecrawl.credit.v1",
    );
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits), "2");
    await client.close();
});

test("scrapes a page as markdown and reports its credit", async () => {
    const { calls, env, worker } = createHarness();
    const responses = [];
    const client = await connect(worker, env, responses);
    const result = await client.callTool({
        name: "firecrawl_scrape",
        arguments: { url: "https://example.com/one" },
    });
    assert.match(result.content[0].text, /First page/);
    assert.deepEqual(calls[0].body, {
        url: "https://example.com/one",
        formats: ["markdown"],
        onlyMainContent: true,
        origin: "pollinations",
    });
    const response = responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0.00099");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits), "1");
    await client.close();
});

test("reports a failed scrape without billing it", async () => {
    const { env, worker } = createHarness();
    const responses = [];
    const client = await connect(worker, env, responses);
    const result = await client.callTool({
        name: "firecrawl_scrape",
        arguments: { url: "https://missing.invalid/" },
    });
    assert.equal(result.isError, true);
    const response = responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "400");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits), "0");
    await client.close();
});

test("reports Firecrawl account errors as upstream failures", async () => {
    const { env, worker } = createHarness();
    const responses = [];
    const client = await connect(worker, env, responses);
    const result = await client.callTool({
        name: "firecrawl_scrape",
        arguments: { url: "https://paid.example/" },
    });
    assert.equal(result.isError, true);
    const response = responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "502");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0");
    await client.close();
});

test("rejects JSON-RPC batches", async () => {
    const { calls, env, worker } = createHarness();
    const response = await worker.fetch(
        new Request("https://firecrawl.internal", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([
                { jsonrpc: "2.0", id: 1, method: "tools/list" },
            ]),
        }),
        env,
    );
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
});
