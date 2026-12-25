import { afterEach, expect, it, vi } from "vitest";
import { setOutputMode } from "../lib/output.js";
import { agentRunCommand } from "./agent-run.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
});

it("runs a local agent.ts with the caller's key and enforces the MCP tool-call cap", async () => {
    const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "polli-agent-run-"));
    const file = join(dir, "agent.ts");
    writeFileSync(
        file,
        `export default async function ({ request, mcp, pollinations, respond, model }) {
  const body = await request.json();
  const tools = await mcp.tools("pollinations");
  for (let i = 0; i < 17; i++) {
    try { await tools.mcp__pollinations__ping.execute({}, { abortSignal: new AbortController().signal, toolCallId: "t" + i, messages: [] }); } catch (e) {
      return Response.json({ error: String(e), prompt: body.input[0].content });
    }
  }
  return Response.json({ ok: true });
}
`,
    );

    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
            method?: string;
        };
        if (body.method === "tools/list") {
            return Response.json({
                jsonrpc: "2.0",
                id: 1,
                result: {
                    tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
                },
            });
        }
        return Response.json({ jsonrpc: "2.0", id: 2, result: { ok: true } });
    });
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("POLLINATIONS_API_KEY", "sk_test_local_runner");
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

    try {
        await agentRunCommand.parseAsync([file, "Hello local"], {
            from: "user",
        });
        const output = write.mock.calls.flat().join("");
        expect(output).toContain("maximum of 16 tool calls");
        expect(output).toContain("Hello local");
        expect(fetch.mock.calls.length).toBeLessThanOrEqual(64);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
