import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
// @ts-expect-error the production runtime is plain JS outside this package
import createCodeAgentWorker from "../../../../enter.pollinations.ai/src/services/code-agent-runtime.js";

const MAX_OUTGOING_REQUESTS = 64;

/** Run an agent.ts through the production runtime, billing the caller's key. */
export async function runAgentFile(
    file: string,
    prompt: string,
    baseUrl: string,
    apiKey: string,
): Promise<Response> {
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
    ).default;

    const origin = new URL(baseUrl).origin;
    const platformFetch = globalThis.fetch;
    let outgoing = 0;
    globalThis.fetch = (input, init) => {
        if (++outgoing > MAX_OUTGOING_REQUESTS) {
            throw new Error(
                `Agent exceeded the maximum of ${MAX_OUTGOING_REQUESTS} outgoing requests`,
            );
        }
        const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : {}),
        );
        headers.set("authorization", `Bearer ${apiKey}`);
        return platformFetch(input, { ...init, headers });
    };
    try {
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
