import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { z } from "zod";

const token = "test-mcp-code-client";
const gen = "https://gen.example";
const endpoint = "https://mcp.internal/";
// Tool calls that reached a fake hosted MCP server behind Gen.
const seen = [];
let mf;
let client;

const text = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
});

// Two hosted servers as Gen would proxy them. exa's dashed tool name checks
// that sandbox calls by sanitized name reach the real tool.
const fakeServers = {
    pollinations: (server) => {
        server.registerTool(
            "listModels",
            {
                description: "List models",
                inputSchema: z.object({
                    type: z.string().optional(),
                    query: z.string().optional(),
                }),
            },
            ({ type, query }) =>
                text([{ name: type ? `test-${type}` : "test-model", query }]),
        );
        server.registerTool(
            "generateImage",
            {
                description: "Generate an image",
                inputSchema: z.object({
                    prompt: z.string().min(1),
                    model: z.string().optional(),
                }),
            },
            ({ prompt }) => {
                if (prompt === "denied") throw new Error("model unavailable");
                const url = `https://media.example/${prompt}.png`;
                return {
                    content: [
                        { type: "resource_link", uri: url, name: "image" },
                        {
                            type: "text",
                            text: JSON.stringify({ data: [{ url }] }),
                        },
                    ],
                };
            },
        );
        // A finished job's public URL is only in its resource link.
        server.registerTool(
            "getGenerationJob",
            {
                description: "Read a generation job",
                inputSchema: z.object({ id: z.string() }),
            },
            ({ id }) => ({
                content: [
                    {
                        type: "resource_link",
                        uri: `https://media.example/${id}.mp4`,
                        name: "media",
                        mimeType: "video/mp4",
                    },
                    {
                        type: "text",
                        text: JSON.stringify({ result_url: `${gen}/${id}` }),
                    },
                ],
            }),
        );
    },
    exa: (server) => {
        server.registerTool(
            "web-search",
            {
                description: "Search the web",
                inputSchema: z.object({ query: z.string() }),
            },
            ({ query }) => ({
                content: [{ type: "text", text: `found ${query}` }],
            }),
        );
    },
};

async function fakeGen(req) {
    const url = new URL(req.url);
    assert.equal(url.origin, gen);
    const id = url.pathname.match(/^\/mcp\/([\w-]+)$/)?.[1];
    // Gen refuses a paid server for a caller without credit.
    if (id === "machines")
        return Response.json(
            { error: "Insufficient balance" },
            { status: 402 },
        );
    if (!fakeServers[id]) return new Response(null, { status: 404 });
    const auth = req.headers.get("authorization");
    if (req.method === "POST") {
        const message = await req.clone().json();
        if (message.method === "tools/call")
            seen.push({
                server: id,
                tool: message.params.name,
                query: message.params.arguments?.query,
                auth,
            });
    }
    return createMcpHandler(
        () => {
            const server = new McpServer({ name: id, version: "1" });
            fakeServers[id](server);
            return server;
        },
        { legacy: "stateless" },
    ).fetch(req, {
        authInfo: { token: auth, clientId: "test", scopes: [] },
    });
}

before(async () => {
    const bundle = await build({
        entryPoints: [fileURLToPath(new URL("./worker.js", import.meta.url))],
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        conditions: ["workerd", "worker", "browser"],
        external: ["cloudflare:*", "node:*"],
        // Shared handler files live outside this standalone package.
        nodePaths: [fileURLToPath(new URL("./node_modules", import.meta.url))],
    });
    mf = new Miniflare(
        convertV4MiniflareOptions({
            name: "pollinations-code-test",
            modules: true,
            script: bundle.outputFiles[0].text,
            compatibilityDate: "2026-10-19",
            compatibilityFlags: ["nodejs_compat"],
            workerLoaders: { LOADER: {} },
            bindings: { POLLINATIONS_BASE_URL: gen },
            outboundService: fakeGen,
        }),
    );
    client = await connect(token);
});

async function connect(token, options) {
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        fetch: (input, init) =>
            mf.dispatchFetch(
                input instanceof Request ? input.url : String(input),
                init,
            ),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const connected = new Client(
        { name: "external-agent-test", version: "1" },
        options,
    );
    await connected.connect(transport);
    return connected;
}
after(async () => {
    try {
        await client?.close();
    } finally {
        await mf?.dispose();
    }
});

function run(code) {
    return client.callTool({ name: "code", arguments: { code } });
}

function value(result) {
    assert.ok(!result.isError, result.content[0]?.text);
    return JSON.parse(result.content[0].text);
}

test("offers one code tool naming every hosted server but itself", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(
        tools.map((tool) => tool.name),
        ["code"],
    );
    assert.match(tools[0].description, /^- pollinations: /m);
    assert.match(tools[0].description, /^- exa: /m);
    assert.match(tools[0].description, /^- ask_jev: /m);
    assert.doesNotMatch(tools[0].description, /pollinations_code/);
});

test("describes a server's live tools, then one tool as TypeScript, without calling them", async () => {
    const start = seen.length;
    const listed = value(await run(`async () => codemode.describe("exa")`));
    assert.deepEqual(listed.tools, { web_search: "Search the web" });
    const types = value(
        await run(`async () => codemode.describe("exa.web_search")`),
    );
    assert.match(types, /declare const exa/);
    assert.match(types, /web_search: \(input: WebSearchInput\)/);
    assert.equal(seen.length, start);
});

test("composes tools of several servers through Gen with the caller's key", async () => {
    const start = seen.length;
    const result = await run(`async () => {
        const [model] = await pollinations.listModels({type: 'image'});
        const images = await Promise.all(['one', 'two'].map(async prompt => {
            const image = await pollinations.generateImage({model: model.name, prompt});
            return image.data[0].url;
        }));
        return {model: model.name, images, search: await exa.web_search({query: 'bees'})};
    }`);
    assert.deepEqual(value(result), {
        model: "test-image",
        images: ["one", "two"].map((id) => `https://media.example/${id}.png`),
        search: "found bees",
    });
    const calls = seen.slice(start);
    assert.deepEqual(calls.map((call) => call.tool).sort(), [
        "generateImage",
        "generateImage",
        "listModels",
        "web-search",
    ]);
    assert.ok(calls.every((call) => call.auth === `Bearer ${token}`));
});

test("keeps a resource link whose URL is not in the tool's text", async () => {
    const result = await run(
        `async () => (await pollinations.getGenerationJob({id: 'job'})).content[0].uri`,
    );
    assert.equal(value(result), "https://media.example/job.mp4");
});

test("counts parallel attempts before dispatch and rejects the 21st", async () => {
    const start = seen.length;
    const result = await run(`async () => {
        const calls = await Promise.allSettled(Array.from({length: 21}, () => pollinations.listModels({})));
        return calls.map(call => call.status);
    }`);
    const statuses = value(result);
    assert.equal(statuses.filter((s) => s === "fulfilled").length, 20);
    assert.equal(statuses.filter((s) => s === "rejected").length, 1);
    assert.equal(seen.length - start, 20);
});

test("throws failed tool calls in the script and keeps successful siblings", async () => {
    const start = seen.length;
    const result = await run(`async () => {
        const outcomes = await Promise.allSettled([{prompt:'ok'}, {prompt:'denied'}, {prompt:''}].map(params => pollinations.generateImage(params)));
        return outcomes.map(outcome => outcome.status === 'fulfilled' ? 'ok' : outcome.reason.message);
    }`);
    const [ok, denied, invalid] = value(result);
    assert.equal(ok, "ok");
    assert.match(denied, /model unavailable/);
    assert.match(invalid, /prompt/);
    assert.equal(seen.length - start, 3);
});

test("refuses unknown servers and tools before any tool call, and direct fetch", async () => {
    const start = seen.length;
    const result = await run(`async () => {
        const failures = [];
        for (const call of [() => exa.nope({}), () => codemode.describe('nope'), () => fetch('${gen}/mcp/exa')])
            try { await call(); } catch (error) { failures.push(error.message); }
        return failures;
    }`);
    const [tool, server, network] = value(result);
    assert.match(tool, /Tool "nope" not found on exa/);
    assert.match(server, /Unknown MCP server: nope/);
    assert.match(network, /not permitted to access the internet/);
    assert.equal(seen.length, start);
});

test("fails only the calls Gen refuses", async () => {
    const result = await run(`async () => {
        const [machine, models] = await Promise.allSettled([machines.list({}), pollinations.listModels({})]);
        return [machine.reason?.message, models.value?.[0].name];
    }`);
    const [refused, model] = value(result);
    assert.match(refused, /402|Insufficient balance/);
    assert.equal(model, "test-model");
});

test("refuses oversized scripts and JSON results", async () => {
    const oversized = await run(`async () => 1 /*${"a".repeat(16_384)}*/`);
    assert.equal(oversized.isError, true);
    const result = await run(`async () => 'a'.repeat(32_769)`);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Return at most/);
});

test("caps huge results, errors and logs inside the sandbox, then keeps serving", async () => {
    for (const code of [
        "async () => 'a'.repeat(50_000_000)",
        "async () => new Array(1_000).fill('a'.repeat(1_000_000))",
        "async () => { throw new Error('a'.repeat(1_000_000)); }",
        "async () => { for (let i = 0; i < 40; i++) console.log('a'.repeat(1_000_000)); return 1; }",
    ]) {
        const result = await run(code);
        assert.ok(
            result.content[0].text.length <= 32_768,
            result.content[0].text.slice(0, 200),
        );
    }
    // Unbalanced braces escape the sandbox wrapper; the host still caps.
    const escaped = await run(
        "async () => 1; }; return 'a'.repeat(100_000); {",
    );
    assert.match(escaped.content[0].text, /^Return at most/);
    assert.equal(value(await run("async () => 1;")), 1);
    assert.equal(value(await run("async () => 1; // done")), 1);
});

test("isolates keys across concurrent external clients", async (t) => {
    const second = await connect("second-test-client", {
        versionNegotiation: { mode: "auto" },
    });
    t.after(() => second.close());
    const start = seen.length;
    const results = await Promise.all(
        [
            [client, "first"],
            [second, "second"],
        ].map(([caller, query]) =>
            caller.callTool({
                name: "code",
                arguments: {
                    code: `async () => (await pollinations.listModels({query: '${query}'}))[0].query`,
                },
            }),
        ),
    );
    assert.deepEqual(results.map(value), ["first", "second"]);
    assert.deepEqual(
        seen
            .slice(start)
            .map(({ query, auth }) => [query, auth])
            .sort(),
        [
            ["first", `Bearer ${token}`],
            ["second", "Bearer second-test-client"],
        ],
    );
});

test("allows omitted optional tool inputs", async () => {
    const result = await run(
        "async () => (await pollinations.listModels()).map((model) => model.name)",
    );
    assert.deepEqual(value(result), ["test-model"]);
});

test("keeps truncated error text on a character boundary", async () => {
    // The 32,768th UTF-16 unit lands inside an astral character here, so a
    // plain code-unit slice leaves half of that character at the end of the
    // error text the client receives.
    const result = await run(
        "async () => { throw new Error('a' + '\u{1F600}'.repeat(20_000)); }",
    );
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.ok(text.length <= 32_768, `length ${text.length}`);
    assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text),
        false,
        "truncated error text contains a lone high surrogate",
    );
});
