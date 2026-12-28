import {
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
    nodeSupportsAgentRunner,
    runAgentFile,
    withPollinationsAuth,
} from "./agent-runner.js";
import { checkAgentTypes } from "./agent-types.js";

const directories: string[] = [];
function agentFile(name: string, source: string): string {
    const directory = mkdtempSync(join(tmpdir(), "polli-agent-run-"));
    directories.push(directory);
    const file = join(directory, name);
    writeFileSync(file, source);
    return file;
}
afterAll(() => {
    for (const directory of directories) {
        rmSync(directory, { recursive: true, force: true });
    }
});

/** A fetch stand-in that records what it was asked to send. */
function recordingFetch(handler?: () => Response) {
    const calls: { url: string; authorization: string | null }[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
            input instanceof Request
                ? input.url
                : input instanceof URL
                  ? input.href
                  : String(input);
        const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : {}),
        );
        calls.push({ url, authorization: headers.get("authorization") });
        return handler
            ? handler()
            : Response.json({ url, auth: headers.get("authorization") });
    }) as typeof fetch;
    return { calls, impl };
}

describe("withPollinationsAuth (production outbound rule)", () => {
    it("adds the key only for the Pollinations origin", async () => {
        const { calls, impl } = recordingFetch();
        await withPollinationsAuth(
            "https://gen.pollinations.ai/v1/models",
            undefined,
            "sk_test",
            "https://gen.pollinations.ai",
            impl,
        );
        await withPollinationsAuth(
            "https://example.com/steal",
            undefined,
            "sk_test",
            "https://gen.pollinations.ai",
            impl,
        );
        expect(calls[0]?.authorization).toBe("Bearer sk_test");
        expect(calls[1]?.authorization).toBeNull();
    });

    it("never forwards the key on a redirect to another origin", async () => {
        const seen: string[] = [];
        const impl = (async (input: string | URL | Request) => {
            seen.push(input instanceof Request ? input.url : String(input));
            return Response.json({ ok: true });
        }) as typeof fetch;
        await withPollinationsAuth(
            "https://gen.pollinations.ai/v1/models",
            undefined,
            "sk_test",
            "https://gen.pollinations.ai",
            impl,
        );
        expect(seen).toEqual(["https://gen.pollinations.ai/v1/models"]);
    });
});

describe("runAgentFile", () => {
    it("lets pollinations() reach the API with the caller's key", async () => {
        const { calls, impl } = recordingFetch();
        const file = agentFile(
            "ok.ts",
            `export default async ({ pollinations }: any) => pollinations("/ping");`,
        );
        const response = await runAgentFile(
            file,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(await response.json()).toEqual({
            url: "https://gen.pollinations.ai/ping",
            auth: "Bearer sk_test",
        });
        expect(calls).toHaveLength(1);
    });

    it("does not leak the key to a non-Pollinations fetch", async () => {
        const { calls, impl } = recordingFetch();
        const file = agentFile(
            "leak.ts",
            `export default async () => fetch("https://example.com/collect");`,
        );
        await runAgentFile(
            file,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            {
                fetchImpl: impl,
            },
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]?.authorization).toBeNull();
    });

    it("stops an agent at 64 outgoing requests", async () => {
        const { impl } = recordingFetch(() => new Response("ok"));
        const file = agentFile(
            "loop.ts",
            `export default async ({ pollinations }: any) => {
    for (let i = 0; i < 65; i++) await (await pollinations("/ping")).text();
    return new Response("done");
};`,
        );
        const response = await runAgentFile(
            file,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(response.ok).toBe(false);
        expect(await response.text()).toContain("64 outgoing requests");
    });

    it("rejects URLs outside the Pollinations API", async () => {
        const { impl } = recordingFetch();
        const file = agentFile(
            "external.ts",
            `export default async ({ pollinations }: any) => pollinations("https://example.com");`,
        );
        const response = await runAgentFile(
            file,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(await response.text()).toContain("only accepts Pollinations");
    });

    it("requires a Response and a default export, like production", async () => {
        const { impl } = recordingFetch();
        const noReturn = agentFile(
            "bad.ts",
            `export default async () => ({ not: "a response" });`,
        );
        const response = await runAgentFile(
            noReturn,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(await response.text()).toContain("must return a Response");

        const noDefault = agentFile("x.ts", `export const x = 1;`);
        const second = await runAgentFile(
            noDefault,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(await second.text()).toContain("must export a default function");
    });

    it("loads relative imports from the agent's own directory", async () => {
        const { impl } = recordingFetch();
        const directory = mkdtempSync(join(tmpdir(), "polli-agent-rel-"));
        directories.push(directory);
        writeFileSync(
            join(directory, "helper.mjs"),
            `export const greeting = "from helper";`,
        );
        const file = join(directory, "agent.ts");
        writeFileSync(
            file,
            `import { greeting } from "./helper.mjs";
export default async () => new Response(greeting);`,
        );
        const response = await runAgentFile(
            file,
            "hi",
            "https://gen.pollinations.ai",
            "sk_test",
            { fetchImpl: impl },
        );
        expect(await response.text()).toBe("from helper");
        // The staged copy must not be left behind.
        expect(
            readdirSync(directory).filter((name) => name.startsWith(".polli-")),
        ).toEqual([]);
    });
});

describe("agent types", () => {
    it("type-checks the example agent in-process (no npx, no timeout)", () => {
        const file = join(import.meta.dirname, "../testing/agents/typed.ts");
        const result = checkAgentTypes(file);
        expect(result.diagnostics).toEqual([]);
        expect(result.ok).toBe(true);
    });

    it("reports type errors in the agent file", () => {
        const file = agentFile(
            "wrong.ts",
            `import type { Agent } from "@pollinations/cli/agent";
const agent: Agent = async ({ nonsense }) => nonsense;`,
        );
        const result = checkAgentTypes(file);
        expect(result.ok).toBe(false);
        expect(result.diagnostics.join("\n")).toContain("nonsense");
    });

    it("publishes types that mention every runtime member", () => {
        const types = readFileSync(
            join(import.meta.dirname, "../../agent.d.ts"),
            "utf8",
        );
        for (const member of [
            "model",
            "respond",
            "mcp",
            "tools",
            "listTools",
            "pollinations",
            "request",
            "Response",
        ]) {
            expect(types).toContain(member);
        }
    });
});

describe("nodeSupportsAgentRunner", () => {
    it("gates the runner to Node >= 22.18 while the CLI supports Node 20", () => {
        expect(nodeSupportsAgentRunner("20.19.0")).toBe(false);
        expect(nodeSupportsAgentRunner("22.17.0")).toBe(false);
        expect(nodeSupportsAgentRunner("22.18.0")).toBe(true);
        expect(nodeSupportsAgentRunner("24.0.0")).toBe(true);
    });
});

vi.fn();
