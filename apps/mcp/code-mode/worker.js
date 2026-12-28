import {
    DynamicWorkerExecutor,
    generateTypesFromJsonSchema,
    McpConnector,
    normalizeCode,
    runCode,
    sanitizeToolName,
} from "@cloudflare/codemode";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MCP_SERVERS } from "../../../shared/registry/mcp.ts";

const MAX_CALLS = 20;
const MAX_CODE_CHARS = 16_384;
const MAX_RESULT_CHARS = 32_768;
// Below the 300 s proxy read timeout on Gen's zone, so a slow run ends with
// this Worker's error rather than the edge's.
const TIMEOUT_MS = 240_000;

// Every hosted MCP server but this one.
const servers = MCP_SERVERS.filter(({ id }) => id !== "pollinations-code");
const description = `Run a JavaScript async function that calls Pollinations' hosted MCP servers. Each server below is a global whose methods are its MCP tools, called through gen.pollinations.ai/mcp/<id> with your key, so each call is billed and limited as a direct MCP call. List a server's tools with \`async () => codemode.describe("exa")\` and get one tool's TypeScript types with \`codemode.describe("exa.web_search_exa")\` before calling it, e.g. async () => (await pollinations.listModels({type: "image", limit: 3})).map(m => m.name). Return a JSON value and await all calls. Up to ${MAX_CALLS} calls per execution, describe calls and failures included.\n\nServers:\n${servers
    .map((server) => `- ${sanitizeToolName(server.id)}: ${server.description}`)
    .join("\n")}`;

// Cut to at most `limit` UTF-16 units without splitting a surrogate pair: the
// limit is a budget for what crosses back to this Worker, and half of an astral
// character is not text (JSON.stringify would render it as a lone \uD83D).
function cutAtCharacterBoundary(text, limit) {
    if (text.length <= limit) return text;
    const head = text.slice(0, limit);
    const last = head.charCodeAt(head.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

// Serialize and cap the result inside the sandbox, so normally at most
// MAX_RESULT_CHARS cross back to this Worker. Logs are not returned, so the
// sandbox keeps none. The assignment accepts a trailing `;` or comment, which
// normalizeCode keeps in codemode 0.5.7 and `(async () => 1;)()` rejects
// (cloudflare/agents#4059, fixed by #4062 after 0.5.7).
function boundedCode(code) {
    return `async () => {
    console.log = console.warn = console.error = () => {};
    // Same cut as the host, inlined: this function only exists in the sandbox.
    const cut = (value, limit) => {
        if (value.length <= limit) return value;
        const head = value.slice(0, limit);
        const last = head.charCodeAt(head.length - 1);
        return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
    };
    try {
        const run =
${normalizeCode(code)}
        ;
        const text = JSON.stringify(await run());
        if (text === undefined) throw new Error("Return a JSON value from the code function");
        if (text.length > ${MAX_RESULT_CHARS}) throw new Error("Return at most ${MAX_RESULT_CHARS} characters of JSON");
        return text;
    } catch (error) {
        throw new Error(cut(String(error?.message ?? error), ${MAX_RESULT_CHARS}));
    }
}`;
}

// Cloudflare's MCP connector: it lists the server's tools, names them as
// sandbox methods and turns their results into plain values. Ours is only
// where the server lives (Gen, with the caller's key) and how long a call may
// take: the MCP client's own 60 s default would cut slow tools short.
class GenMcpConnector extends McpConnector {
    constructor(ctx, env, server, token, clients) {
        super(ctx, env);
        Object.assign(this, { server, token, clients });
    }
    name() {
        return sanitizeToolName(this.server.id);
    }
    async createConnection() {
        const client = new Client({
            name: "pollinations-code",
            version: "0.2.0",
        });
        this.clients.push(client);
        await client.connect(
            new StreamableHTTPClientTransport(
                new URL(
                    `/mcp/${this.server.id}`,
                    this.env.POLLINATIONS_BASE_URL,
                ),
                {
                    requestInit: {
                        headers: { authorization: `Bearer ${this.token}` },
                    },
                },
            ),
        );
        return {
            client: {
                // Media tools return a resource link plus JSON text. When the
                // text already holds the link's URL and type, drop the link so
                // the connector parses the text and scripts read
                // `image.data[0].url` as before. Otherwise keep the raw result.
                callTool: async (params) => {
                    const result = await client.callTool(params, {
                        timeout: TIMEOUT_MS,
                    });
                    const text = result.content?.filter(
                        ({ type }) => type === "text",
                    );
                    const joined = text?.map((block) => block.text).join("\n");
                    const redundant = (block) =>
                        block.type === "resource_link" &&
                        joined.includes(block.uri) &&
                        (!block.mimeType || joined.includes(block.mimeType));
                    return text?.length &&
                        result.content.every(
                            (block) =>
                                block.type === "text" || redundant(block),
                        )
                        ? { ...result, content: text }
                        : result;
                },
            },
            instructions: client.getInstructions(),
            fetchTools: async () => (await client.listTools()).tools,
        };
    }
}

async function execute(ctx, env, code, token) {
    const executor = new DynamicWorkerExecutor({
        // The executor accepts a WorkerLoader. Set the isolate's CPU budget
        // on its WorkerCode independently of the wall time allowed for tools.
        loader: {
            load: (config) =>
                env.LOADER.load({ ...config, limits: { cpuMs: 100 } }),
        },
        timeout: TIMEOUT_MS,
        globalOutbound: null,
    });
    let calls = 0;
    let active = true;
    const count = () => {
        if (!active) throw new Error("Code execution has ended");
        if (++calls > MAX_CALLS)
            throw new Error(`Limit of ${MAX_CALLS} tool calls per execution`);
    };
    // One connector per server for this execution; each connects to Gen on
    // its first call only.
    const clients = [];
    const connectors = new Map(
        servers.map((server) => {
            const connector = new GenMcpConnector(
                ctx,
                env,
                server,
                token,
                clients,
            );
            return [connector.name(), connector];
        }),
    );
    const bindings = Array.from(connectors, ([name, connector]) => ({
        name,
        binding: {
            callTool(method, input) {
                count();
                return connector.executeTool(method, input ?? {});
            },
        },
    }));
    // Cloudflare's codemode.describe lives in its Durable Object runtime, so
    // this rebuilds its shape from the connector's own description: a server
    // lists its tools, "server.tool" gives that tool's TypeScript types. A
    // whole server's types can exceed the result limit.
    const codemode = {
        name: "codemode",
        fns: {
            async describe(target) {
                count();
                const [name, method] = String(target).split(".");
                const connector = connectors.get(name);
                if (!connector) throw new Error(`Unknown MCP server: ${name}`);
                const { instructions, descriptors } =
                    await connector.describe();
                if (!method)
                    return {
                        instructions,
                        tools: Object.fromEntries(
                            Object.entries(descriptors).map(([tool, d]) => [
                                tool,
                                d.description,
                            ]),
                        ),
                    };
                if (!descriptors[method])
                    throw new Error(`Tool "${method}" not found on ${name}`);
                return generateTypesFromJsonSchema({
                    [method]: descriptors[method],
                }).replace("declare const codemode", `declare const ${name}`);
            },
        },
    };
    let timer;
    try {
        // Enforce wall time in the host as well, just after the isolate's own
        // timeout so the executor normally ends and cleans up first.
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(new Error("Code execution timed out")),
                TIMEOUT_MS + 5_000,
            );
        });
        const { result } = await Promise.race([
            runCode({
                code: boundedCode(code),
                executor,
                providers: [codemode],
                connectors: bindings,
            }),
            deadline,
        ]);
        // Script code can bypass the sandbox wrapper, so check again here.
        if (typeof result !== "string" || result.length > MAX_RESULT_CHARS)
            throw new Error(
                `Return at most ${MAX_RESULT_CHARS} characters of JSON`,
            );
        return { content: [{ type: "text", text: result }] };
    } catch (error) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: cutAtCharacterBoundary(
                        String(error.message ?? error),
                        MAX_RESULT_CHARS,
                    ),
                },
            ],
        };
    } finally {
        active = false;
        clearTimeout(timer);
        ctx.waitUntil(
            Promise.allSettled(clients.map((client) => client.close())),
        );
    }
}

export default {
    fetch(request, env, ctx) {
        const token = request.headers
            .get("authorization")
            ?.match(/^Bearer\s+(\S+)$/i)?.[1];
        if (!token)
            return new Response("Bearer token required", { status: 401 });
        const handler = createMcpHandler(
            () => {
                const server = new McpServer({
                    name: "pollinations-code",
                    version: "0.2.0",
                });
                server.registerTool(
                    "code",
                    {
                        description,
                        inputSchema: z.object({
                            code: z.string().min(1).max(MAX_CODE_CHARS),
                        }),
                    },
                    ({ code }) => execute(ctx, env, code, token),
                );
                return server;
            },
            { legacy: "stateless" },
        );
        return handler.fetch(request, {
            authInfo: { token, clientId: "pollinations-api-key", scopes: [] },
        });
    },
};
