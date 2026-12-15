import assert from "node:assert/strict";
import test from "node:test";
import { discoveryTools } from "../src/services/discoveryService.js";

const [, , , listModels] = discoveryTools.find(
    ([name]) => name === "listModels",
);
const CONTEXT = { http: { authInfo: { token: "sk_test" } } };

async function call(t, params, body = [{ name: "openai/gpt-5-nano" }]) {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input, init = {}) => {
        calls.push({ url: new URL(String(input)), init });
        return Response.json(body);
    };
    const result = await listModels(params, CONTEXT);
    return { calls, result };
}

test("listModels forwards every filter to the Gen model list", async (t) => {
    const { calls } = await call(t, {
        type: "text",
        query: "gpt nano",
        capabilities: ["reasoning", "tool_calling"],
        agent: false,
        community: false,
        limit: 5,
    });

    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url.pathname, "/text/models");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        query: "gpt nano",
        capabilities: "reasoning,tool_calling",
        agent: "false",
        community: "false",
        limit: "5",
    });
    assert.equal(init.headers.Authorization, "Bearer sk_test");
});

test("listModels sends no filter parameters when none are given", async (t) => {
    const { calls } = await call(t, {});

    assert.equal(calls[0].url.pathname, "/models");
    assert.equal(calls[0].url.search, "");
});

test("listModels returns the live response without filtering it", async (t) => {
    const body = [{ name: "a", agent: true }, { name: "b" }];
    const { result } = await call(t, { agent: false }, body);

    assert.deepEqual(JSON.parse(result.content[0].text), body);
});

const [, , , listMcpServers] = discoveryTools.find(
    ([name]) => name === "listMcpServers",
);

test("listMcpServers returns the hosted catalog unchanged", async (t) => {
    const catalog = {
        data: [
            {
                id: "ffmpeg",
                name: "FFmpeg",
                url: "https://gen.pollinations.ai/mcp/ffmpeg",
                pricing: { currency: "pollen" },
            },
        ],
    };
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input, init = {}) => {
        calls.push({ url: new URL(String(input)), init });
        return Response.json(catalog);
    };

    const result = await listMcpServers({}, CONTEXT);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, "/mcp");
    assert.equal(calls[0].init.headers.Authorization, "Bearer sk_test");
    assert.deepEqual(JSON.parse(result.content[0].text), catalog);
});

test("listModels forwards the documented free-model filter", async (t) => {
    const { z } = await import("zod");
    const shape = discoveryTools.find(([name]) => name === "listModels")[2];
    const schema = z.object(shape);
    const { calls } = await call(t, schema.parse({ free: true, limit: 5 }));
    assert.equal(calls[0].url.searchParams.get("free"), "true");
    assert.equal(calls[0].url.searchParams.get("limit"), "5");
});

test("getModelStatus forwards the documented traffic filter", async (t) => {
    const { z } = await import("zod");
    const [, , shape, handler] = discoveryTools.find(
        ([name]) => name === "getModelStatus",
    );
    const schema = z.object(shape);
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const urls = [];
    globalThis.fetch = async (input) => {
        urls.push(new URL(input));
        return Response.json({ data: [] });
    };
    await handler(schema.parse({ traffic: "regular", minutes: 5 }), CONTEXT);
    await handler(schema.parse({}), CONTEXT);
    assert.equal(urls[0].searchParams.get("traffic"), "regular");
    assert.equal(urls[0].searchParams.get("minutes"), "5");
    assert.equal(urls[1].searchParams.has("traffic"), false);
    assert.equal(schema.safeParse({ traffic: "unknown" }).success, false);
});
