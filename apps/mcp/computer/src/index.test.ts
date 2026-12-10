import { env, runInDurableObject, SELF } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { MCP_MAX_BODY_BYTES } from "../../../../shared/mcp-request.ts";
import {
    MCP_USAGE_HEADERS,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
} from "../../../../shared/registry/mcp.ts";

const MCP_URL = "https://mcp.internal/";

let lastResponse: Response | undefined;

async function connect(userId: string, github?: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
        fetch: async (input, init) => {
            const headers = new Headers(init?.headers);
            headers.set(MCP_USER_ID_HEADER, userId);
            if (github) headers.set(MCP_USER_GITHUB_HEADER, github);
            lastResponse = await SELF.fetch(input, { ...init, headers });
            return lastResponse;
        },
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);
    return client;
}

function bash(
    client: Client,
    command: string,
    stdin?: string,
    cwd?: string,
): Promise<{ text: string; isError: boolean }> {
    return callTool(client, "bash", { command, stdin, cwd });
}

async function callTool(
    client: Client,
    name: string,
    args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text?: string }[];
    const text = content
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
    return { text, isError: result.isError === true };
}

describe("computer MCP worker", () => {
    it("answers health without a user", async () => {
        const response = await SELF.fetch("https://mcp.internal/health");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("ok\n");
    });

    it("rejects requests without the user header", async () => {
        const response = await SELF.fetch(MCP_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        expect(response.status).toBe(401);
    });

    it("rejects oversized streamed bodies before parsing JSON", async () => {
        const response = await SELF.fetch(MCP_URL, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                [MCP_USER_ID_HEADER]: "user-body-limit",
            },
            body: new Blob([new Uint8Array(MCP_MAX_BODY_BYTES + 1)]).stream(),
        });
        expect(response.status).toBe(413);
        expect(response.headers.has(MCP_USAGE_HEADERS.cost)).toBe(false);
    });

    it("returns 400 when reading the request body fails", async () => {
        const stub = env.COMPUTER.get(
            env.COMPUTER.idFromName("user:body-read-error"),
        );
        const result = await runInDurableObject(stub, async (computer) => {
            const response = await computer.fetch(
                new Request(MCP_URL, {
                    method: "POST",
                    headers: {
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json",
                    },
                    body: new ReadableStream({
                        pull(controller) {
                            controller.error(new Error("Interrupted upload"));
                        },
                    }),
                }),
            );
            return { status: response.status, message: await response.text() };
        });
        expect(result).toEqual({
            status: 400,
            message: "Unable to read request body",
        });
    });

    it("exposes bash and javascript tools", async () => {
        const client = await connect("user-tools");
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(["bash", "javascript"]);
        expect(lastResponse?.headers.has(MCP_USAGE_HEADERS.cost)).toBe(false);
        await client.close();
    });

    it("reports a flat usage receipt per call", async () => {
        const client = await connect("user-billing");
        await bash(client, "ls /workspace");
        const headers = lastResponse?.headers;
        expect(headers?.get(MCP_USAGE_HEADERS.cost)).toBe("0.0002");
        expect(headers?.get(MCP_USAGE_HEADERS.tool)).toBe("bash");
        expect(headers?.get(MCP_USAGE_HEADERS.status)).toBe("200");
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentId)).toBe(
            "computer.tool_call.v1",
        );
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("1");
        await client.close();
    });

    it("bills a command that executed and failed", async () => {
        const client = await connect("user-billing-failure");
        const result = await bash(client, "cat /workspace/missing.txt");
        expect(result.isError).toBe(true);
        // The command ran and consumed the sandbox, so it stays billable.
        const headers = lastResponse?.headers;
        expect(headers?.get(MCP_USAGE_HEADERS.cost)).toBe("0.0002");
        expect(headers?.get(MCP_USAGE_HEADERS.tool)).toBe("bash");
        expect(headers?.get(MCP_USAGE_HEADERS.status)).toBe("200");
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentId)).toBe(
            "computer.tool_call.v1",
        );
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("1");
        await client.close();
    });

    it("bills output delivered before a caller-chosen non-zero exit", async () => {
        const client = await connect("user-billing-exit-code");
        const result = await bash(client, "printf 'delivered'; exit 1");
        expect(result.isError).toBe(true);
        expect(result.text).toContain("delivered");
        const headers = lastResponse?.headers;
        expect(headers?.get(MCP_USAGE_HEADERS.cost)).toBe("0.0002");
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("1");
        await client.close();
    });

    it("bills a javascript call that ran before throwing", async () => {
        const client = await connect("user-js-throw");
        const result = await callTool(client, "javascript", {
            code: 'export default () => { console.log("ran"); throw new Error("boom"); };',
        });
        expect(result.isError).toBe(true);
        expect(result.text).toContain("ran");
        const headers = lastResponse?.headers;
        expect(headers?.get(MCP_USAGE_HEADERS.cost)).toBe("0.0002");
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("1");
        await client.close();
    });

    it("does not bill a call with invalid arguments", async () => {
        const client = await connect("user-billing-invalid");
        const result = await client.callTool({
            name: "bash",
            arguments: {},
        });
        expect(result.isError).toBe(true);
        const headers = lastResponse?.headers;
        expect(headers?.get(MCP_USAGE_HEADERS.cost)).toBe("0");
        expect(headers?.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("0");
        await client.close();
    });

    it("does not bill a tools/call notification that has no id", async () => {
        const response = await SELF.fetch(MCP_URL, {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                [MCP_USER_ID_HEADER]: "user-billing-notification",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    name: "bash",
                    arguments: { command: "echo notification" },
                },
            }),
        });
        // The MCP transport accepts a notification (202, no body) but does not
        // run the handler, so there is no executed call to charge for.
        expect(response.status).toBe(202);
        const headers = response.headers;
        expect(headers.get(MCP_USAGE_HEADERS.cost)).toBe("0");
        expect(headers.get(MCP_USAGE_HEADERS.tool)).toBe("bash");
        expect(headers.get(MCP_USAGE_HEADERS.status)).toBe("202");
        expect(headers.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe("0");
        await response.arrayBuffer();
    });

    it("bills each executed call in a batch and skips invalid arguments", async () => {
        const response = await SELF.fetch(MCP_URL, {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                [MCP_USER_ID_HEADER]: "user-billing-batch",
            },
            body: JSON.stringify([
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "bash",
                        arguments: { command: "echo one" },
                    },
                },
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: {
                        name: "bash",
                        arguments: { command: "cat /workspace/missing.txt" },
                    },
                },
                {
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: {
                        name: "bash",
                        arguments: { command: "echo two" },
                    },
                },
                {
                    jsonrpc: "2.0",
                    id: 4,
                    method: "tools/call",
                    params: {
                        name: "bash",
                        arguments: {},
                    },
                },
            ]),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get(MCP_USAGE_HEADERS.cost)).toBe("0.0006");
        expect(response.headers.get(MCP_USAGE_HEADERS.tool)).toBe("batch");
        expect(response.headers.get(MCP_USAGE_HEADERS.status)).toBe("200");
        expect(response.headers.get(MCP_USAGE_HEADERS.adjustmentId)).toBe(
            "computer.tool_call.v1",
        );
        expect(response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe(
            "3",
        );
        await response.arrayBuffer();
    });

    it("does not bill a batch with no executed calls", async () => {
        const response = await SELF.fetch(MCP_URL, {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                [MCP_USER_ID_HEADER]: "user-billing-batch-invalid",
            },
            body: JSON.stringify([
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "bash", arguments: {} },
                },
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: { name: "bash", arguments: {} },
                },
            ]),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get(MCP_USAGE_HEADERS.cost)).toBe("0");
        expect(response.headers.get(MCP_USAGE_HEADERS.tool)).toBe("batch");
        expect(response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits)).toBe(
            "0",
        );
        await response.arrayBuffer();
    });

    it("seeds a README that explains the memory convention", async () => {
        const client = await connect("user-readme");
        const readme = await bash(client, "cat /workspace/README.md");
        expect(readme.isError).toBe(false);
        expect(readme.text).toContain("/workspace/memory/facts.md");
        await client.close();
    });

    it("writes files from stdin that persist across connections", async () => {
        const client = await connect("user-files");
        const write = await bash(
            client,
            "cat > /workspace/memory/facts.md",
            "favourite colour: 'blue' $HOME `date` — “naïve” ✓\n",
        );
        expect(write.isError).toBe(false);
        const edit = await bash(
            client,
            "sed -i s/blue/green/ /workspace/memory/facts.md",
        );
        expect(edit.isError).toBe(false);
        await client.close();

        const again = await connect("user-files");
        const read = await bash(again, "grep -r green /workspace/memory");
        expect(read.text).toContain(
            "facts.md:favourite colour: 'green' $HOME `date` — “naïve” ✓",
        );
        await again.close();
    });

    it("stores UTF-8 and binary bytes unchanged on every write path", async () => {
        const client = await connect("user-bytes");
        const line = "Notes — café · ✓"; // 22 bytes, 23 with the newline
        const writes = [
            ["cat > stdin.txt", `${line}\n`],
            [`cat > heredoc.txt <<'EOF'\n${line}\nEOF`],
            [`printf '%s\\n' '${line}' > printf.txt`],
            ["cat stdin.txt | tee tee.txt > /dev/null"],
            ["cat < heredoc.txt > redirect.txt"],
            [
                `printf 'Notes — ' > append.txt; printf 'café · ✓\\n' >> append.txt`,
            ],
            ["echo iVBORw0KGgoA/w== | base64 -d > image.bin"],
        ];
        for (const [command, stdin] of writes) {
            const write = await bash(
                client,
                command,
                stdin,
                "/workspace/bytes",
            );
            expect(write.isError, command).toBe(false);
        }
        const sizes = await bash(
            client,
            "for f in stdin heredoc printf tee redirect append; do wc -c < $f.txt; done; wc -c < image.bin; base64 image.bin; cat heredoc.txt",
            undefined,
            "/workspace/bytes",
        );
        expect(sizes.text.split("\n").map((part) => part.trim())).toEqual([
            ...Array(6).fill("23"),
            "10",
            "iVBORw0KGgoA/w==",
            line,
            "",
        ]);
        // git reads the stored bytes directly, as a push to GitHub would.
        const git = await bash(
            client,
            "git init . >/dev/null && git add . && git commit -m bytes >/dev/null && git show HEAD:heredoc.txt | wc -c",
            undefined,
            "/workspace/bytes",
        );
        expect(git.text.trim()).toBe("23");
        await client.close();
    });

    it("reads UTF-8 lines into variables unchanged", async () => {
        const client = await connect("user-read");
        const line = "Notes — café · ✓"; // 22 bytes, 23 with the newline
        const reads = await bash(
            client,
            [
                'read -r a; echo "$a" | wc -c',
                `printf '%s\\n' '${line}' | { read -r b; echo "$b" | wc -c; }`,
                `read -r c <<< '${line}'; echo "$c" | wc -c`,
                `printf '%s\\n' '${line}' | { mapfile -t d; echo "\${d[0]}" | wc -c; }`,
            ].join("\n"),
            `${line}\n`,
        );
        expect(reads.text.split("\n").map((part) => part.trim())).toEqual([
            ...Array(4).fill("23"),
            "",
        ]);
        await client.close();
    });

    it("keeps UTF-8 intact through command substitution", async () => {
        const client = await connect("user-substitution");
        // "Época" is 6 bytes; each line prints the byte count of $x.
        const count = '; printf "%s" "$x" | wc -c';
        const result = await bash(
            client,
            [
                `printf '{"t":"\\\\u00c9poca"}' > e.json`,
                `x=$(printf '\\303\\211poca')${count}`,
                `x=$(jq -r .t e.json)${count}`,
                `x=$(jq -r .t e.json | cat)${count}`,
                `x=$(base64 -d <<< w4lwb2Nh)${count}`,
                `f() { printf 'Época'; }; x=$(f)${count}`,
                `x=$(printf 'Época'; exit 3); echo "$?"`,
                'echo "A $(jq -r .t e.json)" | jq -R .',
            ].join("\n"),
            undefined,
            "/workspace/substitution",
        );
        expect(result.isError, result.text).toBe(false);
        expect(result.text.split("\n").map((part) => part.trim())).toEqual([
            ...Array(5).fill("6"),
            "3",
            '"A Época"',
            "",
        ]);
        await client.close();
    });

    it("empties /tmp after every call", async () => {
        const client = await connect("user-tmp");
        const write = await bash(
            client,
            "echo scratch > /tmp/note.txt && cat /tmp/note.txt",
            "unused stdin",
        );
        expect(write.text.trim()).toBe("scratch");
        const later = await bash(client, "ls /tmp");
        expect(later.text.trim()).toBe("");
        await client.close();
    });

    it("reports stderr and non-zero exit codes as errors", async () => {
        const client = await connect("user-errors");
        const result = await bash(client, "cat /workspace/missing.txt");
        expect(result.isError).toBe(true);
        expect(result.text).toContain("[stderr]");
        expect(result.text).toContain("[exit code 1]");
        await client.close();
    });

    it("runs JavaScript modules against the same files", async () => {
        const client = await connect("user-javascript");
        await bash(
            client,
            "cat > /workspace/js/lib.js",
            "export const double = (n) => n * 2;\n",
            "/workspace/js",
        );
        const run = await callTool(client, "javascript", {
            cwd: "/workspace/js",
            code: `
                import fs from "node:fs/promises";
                import { double } from "./lib.js";
                export default async () => {
                    console.log("hello");
                    await fs.writeFile("/workspace/js/out.txt", String(double(21)));
                    await fs.writeFile("/tmp/scratch.txt", "tmp");
                    const scratch = await fs.readFile("/tmp/scratch.txt", "utf8");
                    const page = await fetch("https://example.com/");
                    return { doubled: double(21), scratch, status: page.status };
                };
            `,
        });
        expect(run.isError).toBe(false);
        expect(run.text).toBe(
            'hello\n\n[result]\n{"doubled":42,"scratch":"tmp","status":200}',
        );
        const read = await bash(client, "cat /workspace/js/out.txt");
        expect(read.text).toBe("42");
        await client.close();
    });

    it("reports thrown JavaScript errors", async () => {
        const client = await connect("user-javascript-errors");
        const run = await callTool(client, "javascript", {
            code: 'export default () => { throw new Error("boom"); };',
        });
        expect(run.isError).toBe(true);
        expect(run.text).toContain("boom");
        await client.close();
    });

    it("keeps users isolated", async () => {
        const alice = await connect("user-alice");
        await bash(alice, "echo 'alice only' > /workspace/secret.txt");
        await alice.close();

        const bob = await connect("user-bob");
        const ls = await bash(bob, "ls /workspace");
        expect(ls.text).not.toContain("secret.txt");
        await bob.close();
    });

    it("creates the cwd folder and keeps projects on one computer", async () => {
        const client = await connect("user-projects");
        const write = await bash(
            client,
            "echo 'thesis plan' > plan.md",
            undefined,
            "/workspace/thesis",
        );
        expect(write.isError).toBe(false);
        const ls = await bash(
            client,
            "ls /workspace/thesis && head -1 ../README.md",
            undefined,
            "/workspace/thesis",
        );
        expect(ls.text).toContain("plan.md");
        expect(ls.text).toContain("# Your computer");
        await client.close();
    });

    it("clones a public repository", async () => {
        const client = await connect("user-clone");
        const clone = await bash(
            client,
            "git clone https://github.com/octocat/Hello-World.git hello >/dev/null 2>&1 && cat hello/README",
            undefined,
            "/workspace/import",
        );
        expect(clone.isError).toBe(false);
        expect(clone.text).toContain("Hello World!");
        await client.close();
    });

    it("publishes a file to media storage with assets publish", async () => {
        const client = await connect("user-publish");
        const html = "<h1>héllo — “quotes”</h1>\n";
        await bash(client, "cat > /workspace/report.html", html);
        const publish = await bash(
            client,
            "assets publish /workspace/report.html",
        );
        expect(publish.isError).toBe(false);
        const url = publish.text.trim();
        expect(url).toMatch(
            /^https:\/\/media\.pollinations\.ai\/[0-9a-f-]{36}$/,
        );
        const stored = await env.MEDIA.get(url.slice(url.lastIndexOf("/") + 1));
        expect(stored?.headers.get("content-type")).toBe(
            "text/html; charset=utf-8",
        );
        expect(await stored?.text()).toBe(html);
        await client.close();
    });

    it("downloads files with curl", async () => {
        const client = await connect("user-curl");
        const download = await bash(
            client,
            "curl -sS -o /workspace/example.html https://example.com/ && grep -c 'Example Domain' /workspace/example.html",
        );
        expect(download.isError).toBe(false);
        expect(download.text.trim()).toBe("1");
        await client.close();
    });

    it("converts CSV and HTML and identifies files", async () => {
        const client = await connect("user-data-commands");
        const result = await bash(
            client,
            [
                "printf 'a,b\\n1,2\\n' | xan select b",
                "printf '<h1>Title</h1>' | html-to-markdown",
                "printf '%s' '{}' > /workspace/x.json && file /workspace/x.json",
            ].join(" && "),
        );
        expect(result.isError).toBe(false);
        expect(result.text).toContain("b\n2");
        expect(result.text).toContain("# Title");
        expect(result.text).toContain("x.json:");
        await client.close();
    });

    it("sends a User-Agent with curl unless one is given", async () => {
        const client = await connect("user-curl-agent");
        const result = await bash(
            client,
            "curl -sS https://postman-echo.com/headers | jq -r '.headers[\"user-agent\"]'; curl -sS -A custom/1 https://postman-echo.com/headers | jq -r '.headers[\"user-agent\"]'",
        );
        expect(result.text.trim().split("\n")).toEqual([
            "pollinations-computer (+https://pollinations.ai)",
            "custom/1",
        ]);
        await client.close();
    });

    it("tells clients about collective memory", async () => {
        const client = await connect("user-instructions");
        expect(client.getInstructions()).toContain(
            "https://github.com/pollinations/collective-memory",
        );
        await client.close();
    });

    it("runs pipelines, jq and git", async () => {
        const client = await connect("user-shell");
        const result = await bash(
            client,
            [
                "cd /workspace",
                "printf 'one\\ntwo\\nthree\\n' > notes.txt",
                "wc -l < notes.txt",
                "echo '{\"a\":[1,2,3]}' | jq -c '.a | length'",
                "git init . >/dev/null && git add notes.txt && git commit -m init >/dev/null && git log --oneline | wc -l",
            ].join(" && "),
        );
        expect(result.text.split("\n").map((line) => line.trim())).toEqual([
            "3",
            "3",
            "1",
            "",
        ]);
        expect(result.isError).toBe(false);
        await client.close();
    });

    it("authors commits as the caller's GitHub account unless configured", async () => {
        const client = await connect("user-github", "583231+octocat");
        const result = await bash(
            client,
            [
                "echo 1 > a.txt && git init . >/dev/null && git add a.txt && git commit -m one >/dev/null",
                "git config user.name Me && git config user.email me@example.com",
                "echo 2 > a.txt && git add a.txt && git commit -m two >/dev/null",
                "git log | grep Author",
            ].join(" && "),
            undefined,
            "/workspace",
        );
        expect(result.text.trim().split("\n")).toEqual([
            "Author: Me <me@example.com>",
            "Author: octocat <583231+octocat@users.noreply.github.com>",
        ]);
        await client.close();
    });

    it("supports mv, rebase, ranges and log formats", async () => {
        const client = await connect("user-git-more");
        const result = await bash(
            client,
            [
                "echo 1 > a.txt && git init -b main . >/dev/null && git add a.txt && git commit -m one >/dev/null",
                "git switch -c topic >/dev/null 2>&1 && git mv a.txt b.txt && git commit -m move >/dev/null",
                "git switch main >/dev/null 2>&1 && echo 2 > c.txt && git add c.txt && git commit -m two >/dev/null",
                "git switch topic >/dev/null 2>&1 && git rebase main >/dev/null 2>&1",
                "git log --format=%s main..topic",
                "ls",
            ].join(" && "),
            undefined,
            "/workspace/rebase",
        );
        expect(result.isError).toBe(false);
        expect(result.text.trim().split("\n")).toEqual([
            "move",
            "b.txt",
            "c.txt",
        ]);
        await client.close();
    });
});
