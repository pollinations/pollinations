import { pathToFileURL } from "node:url";
import type { createCodeAgentAI } from "../src/services/code-agent-ai.ts";
import createWorker from "../src/services/code-agent-runtime.js";

type Arguments = Parameters<typeof createCodeAgentAI>;
type Mcp = Arguments[3];
export type CodeAgentContext = ReturnType<typeof createCodeAgentAI> & {
    request: Request;
    pollinations: Arguments[2];
    mcp: {
        (
            server: string,
            tool: string,
            args?: Record<string, unknown>,
            signal?: AbortSignal,
        ): Promise<unknown>;
        tools: NonNullable<Mcp["tools"]>;
        listTools: Mcp["listTools"];
    };
};
export type CodeAgent = (
    context: CodeAgentContext,
) => Response | Promise<Response>;

const origin = "https://gen.pollinations.ai";

// One trusted local agent per process. Install before importing the agent so
// even top-level fetch calls count. Leave the budget in place for streams.
export function localFetch(key: string, send: typeof fetch): typeof fetch {
    let count = 0;
    return async (input, init) => {
        if (++count > 64)
            throw new Error("Agent exceeded 64 outgoing requests");
        const request = new Request(input, init);
        if (new URL(request.url).origin === origin)
            request.headers.set("authorization", `Bearer ${key}`);
        return send(request, { redirect: "manual" });
    };
}

async function main() {
    const [file, ...prompt] = process.argv.slice(2);
    const key = process.env.POLLINATIONS_API_KEY;
    if (!file || !prompt.length || !key)
        throw new Error(
            'Set POLLINATIONS_API_KEY and run tsx scripts/run-code-agent.ts ./agent.ts "prompt"',
        );
    delete process.env.POLLINATIONS_API_KEY;
    globalThis.fetch = localFetch(key, globalThis.fetch);
    const { default: agent } = await import(pathToFileURL(file).href);
    const request = new Request(`${origin}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            model: "local",
            input: prompt.join(" "),
            stream: false,
        }),
    });
    const response = await createWorker(agent).fetch(request, {
        POLLINATIONS_BASE_URL: origin,
    });
    if (!response.ok) process.exitCode = 1;
    if (response.body)
        for await (const chunk of response.body) process.stdout.write(chunk);
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
