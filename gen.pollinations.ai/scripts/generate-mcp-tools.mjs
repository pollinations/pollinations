// From the repo root, use Node 22.15+ and install dependencies
// in the root, packages/mcp and each apps/mcp/* package, then run
// node --import tsx gen.pollinations.ai/scripts/generate-mcp-tools.mjs [--check]
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import {
    COMPOSIO_ROUTER_TOOLS,
    MCP_SERVERS,
} from "../../shared/registry/mcp.ts";

const root = new URL("../../apps/mcp/", import.meta.url);
const output = new URL("../src/routes/mcp-tools.json", import.meta.url);

// Computer uses the v1 SDK. Listing its registered tools needs no workspace.
async function computer() {
    const path = new URL("computer/src/server.ts", root);
    const { createComputerMcpServer } = await import(path.href);
    const require = createRequire(path);
    const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
    const {
        InMemoryTransport,
    } = require("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "catalog", version: "1" });
    const server = createComputerMcpServer({}, () => {});
    try {
        await Promise.all([server.connect(a), client.connect(b)]);
        return (await client.listTools()).tools;
    } finally {
        await Promise.all([client.close(), server.close()]);
    }
}

// Exercise the actual stateless handlers in process. Never send an HTTP
// request to a deployment or execute a tool.
async function list(id) {
    if (id === "computer") return computer();
    if (id === "composio") return connectors();
    const dir = id === "pollinations-code" ? "code-mode" : id;
    const mod = await import(new URL(`${dir}/worker.js`, root).href);
    const worker = mod.default ?? mod.createWorker({});
    const result = [];
    let cursor;
    do {
        const response = await worker.fetch(
            new Request("https://catalog.invalid/", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    authorization: "Bearer local-catalog",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/list",
                    params: { cursor },
                }),
            }),
            {},
        );
        assert.equal(response.status, 200, id);
        const raw = await response.text();
        const data = response.headers
            .get("content-type")
            ?.includes("text/event-stream")
            ? raw
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).trim())
                  .find((line) => line.startsWith("{"))
            : raw;
        const page = JSON.parse(data).result;
        result.push(...page.tools);
        cursor = page.nextCursor;
    } while (cursor);
    return result;
}

// Code Mode imports Cloudflare runtime base classes. No instance or
// executor is needed for tools/list in this standalone Node process.
registerHooks({
    resolve(specifier, context, next) {
        if (specifier === "cloudflare:workers")
            return {
                shortCircuit: true,
                url: "data:text/javascript,export class WorkerEntrypoint{};export class DurableObject{};export class RpcTarget{}",
            };
        return next(specifier, context);
    },
});
const catalog = {};
for (const { id } of MCP_SERVERS) {
    const tools = await list(id);
    assert.ok(tools.length, id);
    catalog[id] = tools.map(({ name, description, inputSchema }) => {
        assert.ok(
            name && description && inputSchema?.type === "object",
            `${id}/${name}`,
        );
        return { name, description, inputSchema };
    });
}
// One tool per line keeps schema diffs reviewable.
const rows = Object.entries(catalog).map(([id, tools]) => {
    const entries = tools
        .map((tool) => `    ${JSON.stringify(tool)}`)
        .join(",\n");
    return `  ${JSON.stringify(id)}: [\n${entries}\n  ]`;
});
const json = `{\n${rows.join(",\n")}\n}\n`;
if (process.argv.includes("--check"))
    assert.equal(await readFile(output, "utf8"), json);
else await writeFile(output, json);

// Composio has no local server. Publish only the stable router arguments
// (https://docs.composio.dev/toolkits/meta-tools), never a user's session.
function connectors() {
    const string = { type: "string" };
    const strings = { type: "array", items: string };
    const boolean = { type: "boolean" };
    const object = (properties, required) => ({
        type: "object",
        properties,
        required,
    });
    const definitions = {
        COMPOSIO_SEARCH_TOOLS: [
            "Find tools for one or more tasks.",
            object(
                {
                    queries: {
                        type: "array",
                        items: object(
                            { use_case: string, known_fields: string },
                            ["use_case"],
                        ),
                    },
                    session: { type: "object" },
                    model: string,
                    search_strategy: string,
                },
                ["queries"],
            ),
        ],
        COMPOSIO_GET_TOOL_SCHEMAS: [
            "Inspect argument schemas for discovered tool slugs.",
            object(
                { tool_slugs: strings, include: strings, session_id: string },
                ["tool_slugs"],
            ),
        ],
        COMPOSIO_MANAGE_CONNECTIONS: [
            "Check or start connections to selected toolkits.",
            object(
                {
                    toolkits: strings,
                    reinitiate_all: boolean,
                    session_id: string,
                },
                ["toolkits"],
            ),
        ],
        COMPOSIO_MULTI_EXECUTE_TOOL: [
            "Run independent tools with their respective arguments.",
            object(
                {
                    tools: {
                        type: "array",
                        items: object(
                            {
                                tool_slug: string,
                                arguments: { type: "object" },
                            },
                            ["tool_slug", "arguments"],
                        ),
                    },
                    thought: string,
                    sync_response_to_workbench: boolean,
                    current_step: string,
                    current_step_metric: string,
                    session_id: string,
                },
                ["tools", "sync_response_to_workbench"],
            ),
        ],
    };
    return [...COMPOSIO_ROUTER_TOOLS].map((name) => {
        const [description, inputSchema] = definitions[name];
        return { name, description, inputSchema };
    });
}
