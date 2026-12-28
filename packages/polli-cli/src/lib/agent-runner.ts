import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import runtimeModule from "./agent-runtime.bundle.mjs";

export const MAX_OUTGOING_REQUESTS = 64;
export const MAX_AGENT_SOURCE_BYTES = 65_536;

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

export function nodeSupportsAgentRunner(
    version: string = process.versions.node,
): boolean {
    const [major = 0, minor = 0] = version.split(".").map(Number);
    return (
        major > MIN_NODE_MAJOR ||
        (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)
    );
}

export function assertAgentRunnerNode(): void {
    if (!nodeSupportsAgentRunner()) {
        throw new Error(
            `polli agents run needs Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (you have ${process.versions.node}); ` +
                "every other polli command works on Node 20",
        );
    }
}

/**
 * The production outbound rule, shared with enter's
 * `code-agent-outbound.ts`: the caller's key is added only after a request
 * has left untrusted agent code, and only for the Pollinations origin.
 * Anything else is forwarded untouched — an agent fetch to another site
 * never sees the key.
 */
export function withPollinationsAuth(
    input: string | URL | Request,
    init: RequestInit | undefined,
    apiKey: string,
    origin: string,
    platformFetch: typeof fetch,
): Promise<Response> {
    const url = new URL(
        input instanceof Request
            ? input.url
            : input instanceof URL
              ? input.href
              : input,
    );
    if (url.origin !== origin) return platformFetch(input, init);

    const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : {}),
    );
    headers.set("authorization", `Bearer ${apiKey}`);
    const request =
        input instanceof Request
            ? new Request(input, { ...init, headers, redirect: "manual" })
            : new Request(url, { ...init, headers, redirect: "manual" });
    return platformFetch(request);
}

export type RunAgentOptions = {
    /** Model id sent in the synthetic request; the agent picks its own via `model()`. */
    model?: string;
    /** Forward `stream: true` in the synthetic request. */
    stream?: boolean;
    /** Injectable for tests; production uses the global fetch. */
    fetchImpl?: typeof fetch;
};

/**
 * Run one `agent.ts` through a bundle of the production
 * `code-agent-runtime.js`, against the real API with the caller's own key.
 * The runtime itself enforces the 16 `mcp.tools` calls and the 8-step
 * default; this runner adds the 64-outgoing-request cap production also
 * applies, and the origin-scoped key injection above. The production
 * 5-second CPU limit is not enforced locally (documented in the docs).
 */
export async function runAgentFile(
    file: string,
    prompt: string,
    baseUrl: string,
    apiKey: string,
    options: RunAgentOptions = {},
): Promise<Response> {
    assertAgentRunnerNode();

    const sourcePath = resolve(file);
    const source = readFileSync(sourcePath, "utf8");
    if (Buffer.byteLength(source, "utf8") > MAX_AGENT_SOURCE_BYTES) {
        throw new Error(
            `agent.ts must be at most 64 KiB (got ${Buffer.byteLength(source, "utf8")} bytes)`,
        );
    }
    // Deployment strips types and loads the file regardless of package.json;
    // do the same so local behaviour matches production.
    const code = sourcePath.endsWith(".ts")
        ? stripTypeScriptTypes(source)
        : source;
    // Load from the agent's own directory (a cache-busting query keeps repeat
    // runs in one process fresh) so relative imports resolve like they would
    // next to the file, while bare `ai` imports hit the pinned copies above.
    const stagedPath = join(
        dirname(sourcePath),
        `.polli-agent-${process.pid}.mjs`,
    );
    const { writeFileSync, rmSync } = await import("node:fs");
    writeFileSync(stagedPath, code);
    let agent: unknown;
    try {
        ({ default: agent } = await import(
            `${pathToFileURL(stagedPath).href}?polli=${Date.now()}`
        ));
    } finally {
        rmSync(stagedPath, { force: true });
    }

    // Stage the runtime bundle to a real file: its banner creates a
    // require() from import.meta.url, which needs a file URL.
    const runtimePath = join(
        tmpdir(),
        `polli-agent-runtime-${process.pid}.mjs`,
    );
    writeFileSync(runtimePath, runtimeModule);
    let runtime: {
        default: (agent: unknown) => {
            fetch(request: Request, env: unknown): Promise<Response>;
        };
    };
    try {
        runtime = (await import(
            `${pathToFileURL(runtimePath).href}?polli=${Date.now()}`
        )) as typeof runtime;
    } finally {
        rmSync(runtimePath, { force: true });
    }

    const origin = new URL(baseUrl).origin;
    const platformFetch = options.fetchImpl ?? globalThis.fetch;
    let outgoing = 0;
    const countingFetch: typeof fetch = (input, init) => {
        if (++outgoing > MAX_OUTGOING_REQUESTS) {
            throw new Error(
                `Agent exceeded the maximum of ${MAX_OUTGOING_REQUESTS} outgoing requests`,
            );
        }
        return withPollinationsAuth(input, init, apiKey, origin, platformFetch);
    };

    registerHooks({
        resolve: (specifier, _context, next) => {
            if (
                specifier === "ai" ||
                specifier === "@ai-sdk/openai-compatible"
            ) {
                // Resolve to this CLI's pinned copies — the exact versions
                // the bundled production runtime was built from.
                return {
                    url: import.meta.resolve(specifier),
                    shortCircuit: true,
                };
            }
            return next(specifier, _context);
        },
    });

    const previousFetch = globalThis.fetch;
    globalThis.fetch = countingFetch;
    try {
        return await runtime.default(agent).fetch(
            new Request(`${origin}/v1/responses`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: options.model ?? "local",
                    input: prompt,
                    ...(options.stream ? { stream: true } : {}),
                }),
            }),
            { POLLINATIONS_BASE_URL: baseUrl },
        );
    } finally {
        globalThis.fetch = previousFetch;
    }
}
