import { readFileSync } from "node:fs";

const MAX_OUTGOING_REQUESTS = 64;

type Agent = (context: unknown) => Promise<Response> | Response;

/** Run an agent.ts through the production runtime, billing the caller's key. */
export async function runAgentFile(
    file: string,
    prompt: string,
    baseUrl: string,
    apiKey: string,
): Promise<Response> {
    const nodeModule = await import("node:module");
    if (
        typeof nodeModule.registerHooks !== "function" ||
        typeof nodeModule.stripTypeScriptTypes !== "function"
    ) {
        throw new Error(
            "Running a code agent locally requires Node.js 22.18 or newer",
        );
    }
    const { registerHooks, stripTypeScriptTypes } = nodeModule;

    // The agent resolves `ai` and the provider to the pinned copies, as in production.
    const pinned: Record<string, string> = {
        ai: import.meta.resolve("ai"),
        "@ai-sdk/openai-compatible": import.meta.resolve(
            "@ai-sdk/openai-compatible",
        ),
    };
    registerHooks({
        resolve: (specifier, context, next) =>
            pinned[specifier]
                ? { url: pinned[specifier], shortCircuit: true }
                : next(specifier, context),
    });
    // Like deployment, strip types and load the file regardless of package.json.
    const source = readFileSync(file, "utf8");
    const code = file.endsWith(".ts") ? stripTypeScriptTypes(source) : source;
    const agent = (
        await import(
            `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
        )
    ).default as Agent;

    const origin = new URL(baseUrl).origin;
    const platformFetch = globalThis.fetch;
    let outgoing = 0;
    globalThis.fetch = (input, init) => {
        if (++outgoing > MAX_OUTGOING_REQUESTS) {
            throw new Error(
                `Agent exceeded the maximum of ${MAX_OUTGOING_REQUESTS} outgoing requests`,
            );
        }
        const request = new Request(input, init);
        if (new URL(request.url).origin !== origin) {
            return platformFetch(request);
        }
        const headers = new Headers(request.headers);
        headers.set("authorization", `Bearer ${apiKey}`);
        return platformFetch(
            new Request(request, { headers, redirect: "manual" }),
        );
    };
    try {
        // Load the production runtime only on Node versions that can run agents.
        const { default: createCodeAgentWorker } = await import(
            // @ts-expect-error the production runtime is plain JS outside this package
            "../../../../enter.pollinations.ai/src/services/code-agent-runtime.js"
        );
        return await createCodeAgentWorker(agent).fetch(
            new Request(`${origin}/v1/responses`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ model: "local", input: prompt }),
            }),
            { POLLINATIONS_BASE_URL: baseUrl },
        );
    } finally {
        globalThis.fetch = platformFetch;
    }
}
