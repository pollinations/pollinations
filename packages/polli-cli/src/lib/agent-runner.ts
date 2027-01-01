import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transform } from "sucrase";

export const MAX_AGENT_SOURCE_BYTES = 65_536;
export const MAX_AGENT_REQUESTS = 64;
export const MIN_NODE_VERSION = "22.15.0";

type Fetch = typeof fetch;

export type RunAgentOptions = {
    filePath: string;
    prompt: string;
    baseUrl: string;
    apiKey: string;
    model?: string;
    stream?: boolean;
    /** Injectable transport for tests; defaults to the current global fetch. */
    fetch?: Fetch;
};

function compareVersions(a: string, b: string): number {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    for (let index = 0; index < 3; index += 1) {
        const difference = (left[index] ?? 0) - (right[index] ?? 0);
        if (difference !== 0) return difference;
    }
    return 0;
}

export function supportsLocalAgentRunner(
    version = process.versions.node,
): boolean {
    return compareVersions(version, MIN_NODE_VERSION) >= 0;
}

function readAgentSource(filePath: string): string {
    const path = resolve(filePath);
    const source = readFileSync(path).toString("utf8");
    if (Buffer.byteLength(source) > MAX_AGENT_SOURCE_BYTES) {
        throw new Error("agent.ts must be at most 64 KiB");
    }
    const trimmed = source.trim();
    if (!trimmed) {
        throw new Error("agent.ts must not be empty");
    }
    const extension = extname(path).toLowerCase();
    if (extension === ".ts" || extension === ".mts") {
        return transform(trimmed, {
            transforms: ["typescript"],
            disableESTransforms: true,
        }).code;
    }
    if (extension === ".js" || extension === ".mjs") {
        return trimmed;
    }
    throw new Error("Agent source must be a .ts, .mts, .js, or .mjs file");
}

type RuntimeHooks = {
    registerHooks: NonNullable<typeof import("node:module").registerHooks>;
};

let installedRuntimeUrl: string | undefined;

async function loadRuntimeModule(): Promise<{
    default: (agent: unknown) => {
        fetch(
            request: Request,
            env: { POLLINATIONS_BASE_URL: string },
        ): Promise<Response>;
    };
}> {
    const runtimeUrl = pathToFileURL(
        fileURLToPath(new URL("./agent-runtime.mjs", import.meta.url)),
    ).href;
    const moduleApi = (await import("node:module")) as RuntimeHooks;
    if (typeof moduleApi.registerHooks !== "function") {
        throw new Error(
            `Local code agents require Node.js ${MIN_NODE_VERSION} or newer`,
        );
    }
    if (installedRuntimeUrl !== runtimeUrl) {
        const runtimeUrls = new Set([
            runtimeUrl,
            "ai",
            "@ai-sdk/openai-compatible",
        ]);
        moduleApi.registerHooks({
            resolve(specifier, context, nextResolve) {
                if (runtimeUrls.has(specifier) && specifier !== runtimeUrl) {
                    return { url: runtimeUrl, shortCircuit: true };
                }
                return nextResolve(specifier, context);
            },
        });
        installedRuntimeUrl = runtimeUrl;
    }
    return (await import(runtimeUrl)) as {
        default: (agent: unknown) => {
            fetch(
                request: Request,
                env: { POLLINATIONS_BASE_URL: string },
            ): Promise<Response>;
        };
    };
}

function createCountingFetch(
    apiKey: string,
    origin: string,
    platformFetch: Fetch,
): Fetch {
    let requests = 0;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests += 1;
        if (requests > MAX_AGENT_REQUESTS) {
            throw new Error(
                `Agent exceeded the maximum of ${MAX_AGENT_REQUESTS} outgoing requests`,
            );
        }
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin !== origin) return platformFetch(request);

        const headers = new Headers(request.headers);
        headers.set("Authorization", `Bearer ${apiKey}`);
        return platformFetch(
            new Request(request, {
                headers,
                // Never follow a redirect with the caller's token attached.
                redirect: "manual",
            }),
        );
    }) as Fetch;
}

function restoreWhenBodySettles(
    response: Response,
    restore: () => void,
): Response {
    if (!response.body) {
        restore();
        return response;
    }
    const reader = response.body.getReader();
    let restored = false;
    const finish = () => {
        if (restored) return;
        restored = true;
        restore();
    };
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    finish();
                    controller.close();
                    return;
                }
                controller.enqueue(value);
            } catch (error) {
                finish();
                controller.error(error);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } finally {
                finish();
            }
        },
    });
    return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

export async function runAgentFile({
    filePath,
    prompt,
    baseUrl,
    apiKey,
    model = "local",
    stream = false,
    fetch: injectedFetch,
}: RunAgentOptions): Promise<Response> {
    if (!supportsLocalAgentRunner()) {
        throw new Error(
            `Local code agents require Node.js ${MIN_NODE_VERSION} or newer (running ${process.versions.node})`,
        );
    }
    const source = readAgentSource(filePath);
    const origin = new URL(baseUrl).origin;
    const runtime = await loadRuntimeModule();
    const directory = mkdtempSync(join(tmpdir(), "polli-agent-"));
    const modulePath = join(directory, "agent.mjs");
    const previousFetch = globalThis.fetch;
    const platformFetch = injectedFetch ?? previousFetch;
    let restored = false;
    const restore = () => {
        if (restored) return;
        restored = true;
        globalThis.fetch = previousFetch;
    };

    try {
        writeFileSync(modulePath, source, { mode: 0o600 });
        globalThis.fetch = createCountingFetch(apiKey, origin, platformFetch);
        const agentModule = (await import(pathToFileURL(modulePath).href)) as {
            default?: unknown;
        };
        const worker = runtime.default(agentModule.default);
        const request = new Request(new URL("/v1/responses", origin), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model,
                input: prompt,
                ...(stream ? { stream: true } : {}),
            }),
        });

        const response = await worker.fetch(request, {
            POLLINATIONS_BASE_URL: baseUrl,
        });
        if (response instanceof Response) {
            return restoreWhenBodySettles(response, restore);
        }
        // The worker returns a 500 Response for non-Response results, but keep
        // the runner safe if that behavior changes.
        restore();
        return Response.json(
            { error: { message: "Code agent must return a Response" } },
            { status: 500 },
        );
    } catch (error) {
        restore();
        throw error;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
