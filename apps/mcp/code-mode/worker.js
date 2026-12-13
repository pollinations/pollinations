import {
    DynamicWorkerExecutor,
    jsonSchemaToType,
    normalizeCode,
} from "@cloudflare/codemode";
import {
    createMcpHandler,
    McpServer,
    z,
} from "../../../packages/mcp/src/server.js";
import { discoveryTools } from "../../../packages/mcp/src/services/discoveryService.js";
import { imageTools } from "../../../packages/mcp/src/services/imageService.js";

const MAX_CALLS = 4;
const MAX_CODE_CHARS = 16_384;
const MAX_RESULT_CHARS = 32_768;
const TIMEOUT_MS = 180_000;

// Both handlers return their Gen JSON as a text block. generateImage also
// includes a resource link for MCP clients. Scripts use the JSON data[].url.
// `async` is dropped: it returns a job id that only getGenerationJob reads.
const tools = new Map(
    [...discoveryTools, ...imageTools]
        .filter(([name]) => name === "listModels" || name === "generateImage")
        .map(([name, , { async: _async, ...shape }, handle]) => [
            name,
            { schema: z.object(shape), handle },
        ]),
);
const signatures = Array.from(tools, ([name, { schema }]) =>
    jsonSchemaToType(z.toJSONSchema(schema), `${name}Input`),
).join("\n");
const description = `Run a JavaScript async function, e.g. async () => (await pollinations.listModels({type: "image", limit: 3})).map(m => m.name). Return a JSON value and await all calls. pollinations.listModels(listModelsInput) returns the live model array with names and pricing. pollinations.generateImage(generateImageInput) bills your key and returns the image API JSON with data[0].url. Up to ${MAX_CALLS} calls per execution, including failures. Rejoin a generation by sending identical image parameters.\n${signatures}`;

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
// codemode 0.5.6 keeps and `(async () => 1;)()` would reject.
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

async function runCode(loader, code, context) {
    const executor = new DynamicWorkerExecutor({
        // The executor accepts a WorkerLoader. Set the isolate's CPU budget
        // on its WorkerCode independently of the wall time allowed for images.
        loader: {
            load: (config) =>
                loader.load({ ...config, limits: { cpuMs: 100 } }),
        },
        timeout: TIMEOUT_MS,
        globalOutbound: null,
    });
    let calls = 0;
    let active = true;
    const controller = new AbortController();
    const callContext = context
        ? { ...context, signal: controller.signal }
        : { signal: controller.signal };
    const binding = {
        async callTool(name, input) {
            if (!active) throw new Error("Code execution has ended");
            if (++calls > MAX_CALLS)
                throw new Error(
                    `Limit of ${MAX_CALLS} tool calls per execution`,
                );
            const tool = tools.get(name);
            if (!tool) throw new Error(`Unknown Pollinations tool: ${name}`);
            // Connector methods can be called with every optional argument omitted.
            const result = await tool.handle(
                tool.schema.parse(input ?? {}),
                callContext,
            );
            return JSON.parse(
                result.content.find((block) => block.type === "text").text,
            );
        },
    };
    let timer;
    try {
        // Enforce wall time in the host as well as inside the dynamic isolate.
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new Error("Code execution timed out"));
            }, TIMEOUT_MS);
        });
        const { result, error } = await Promise.race([
            executor.execute(boundedCode(code), [], {
                connectors: [{ name: "pollinations", binding }],
            }),
            deadline,
        ]);
        if (error) throw new Error(error);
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
        controller.abort();
        clearTimeout(timer);
    }
}

export default {
    fetch(request, env) {
        const token = request.headers
            .get("authorization")
            ?.match(/^Bearer\s+(\S+)$/i)?.[1];
        if (!token)
            return new Response("Bearer token required", { status: 401 });
        const handler = createMcpHandler(
            () => {
                const server = new McpServer({
                    name: "pollinations-code",
                    version: "0.1.0",
                });
                server.registerTool(
                    "code",
                    {
                        description,
                        inputSchema: z.object({
                            code: z.string().min(1).max(MAX_CODE_CHARS),
                        }),
                    },
                    ({ code }, context) => runCode(env.LOADER, code, context),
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
