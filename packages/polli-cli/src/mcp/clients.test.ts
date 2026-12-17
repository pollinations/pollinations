import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import spawn from "cross-spawn";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { commandExists } from "../harnesses/fs.js";
import { hermesHome } from "../harnesses/hermes.js";
import { BASE_URL } from "../lib/config.js";
import type { McpServer } from "./catalog.js";
import {
    codexInstalledIds,
    findClient,
    MCP_CLIENTS,
    type McpContext,
} from "./clients.js";
import { writeJsonObject } from "./config-files.js";

const SERVERS: McpServer[] = [
    {
        id: "pollinations",
        name: "Pollinations",
        url: `${BASE_URL}/mcp/pollinations`,
    },
    { id: "ffmpeg", name: "FFmpeg", url: `${BASE_URL}/mcp/ffmpeg` },
];

const freshCtx = (): McpContext => ({
    home: mkdtempSync(join(tmpdir(), "polli-mcp-home-")),
    env: {},
});

describe("client table", () => {
    it("lists the supported clients in priority order", () => {
        expect(MCP_CLIENTS.map((client) => client.id)).toEqual([
            "claude-code",
            "codex",
            "vscode",
            "cursor",
            "opencode",
            "gemini",
            "copilot",
            "windsurf",
            "antigravity",
            "cline",
            "amp",
            "kiro",
            "zed",
            "warp",
            "hermes",
            "pi",
        ]);
    });
});

describe("json config clients", () => {
    it.each([undefined, "~/custom-pi"])(
        "Pi preserves unrelated config and supports its agent directory (%s)",
        async (agentDir) => {
            const ctx = freshCtx();
            ctx.env.PI_CODING_AGENT_DIR = agentDir;
            const file = join(
                ctx.home,
                agentDir ? "custom-pi" : ".pi/agent",
                "mcp.json",
            );
            const foreign = { url: "https://example.org/mcp" };
            writeJsonObject(file, {
                autoEnableCodemode: false,
                mcpServers: { personal: foreign, ffmpeg: foreign },
            });
            const client = findClient("pi");
            if (!client) throw new Error("Missing Pi adapter");
            await client.install(ctx, SERVERS, "sk-test");
            await client.install(ctx, SERVERS, "sk-test");
            const config = JSON.parse(readFileSync(file, "utf8"));
            expect(config.mcpServers.pollinations).toEqual({
                url: SERVERS[0].url,
                headers: { Authorization: "Bearer sk-test" },
            });
            expect(client.status(ctx).installed).toEqual(["pollinations"]);
            expect(client.existingKey?.(ctx)).toBe("sk-test");
            expect((await client.remove(ctx)).removed).toEqual([
                "pollinations",
            ]);
            expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
                autoEnableCodemode: false,
                mcpServers: { personal: foreign, ffmpeg: foreign },
            });
        },
    );

    it.each([
        ["0.84.4", 0, false],
        ["0.98.9", 0, false],
        ["0.99.0", 0, true],
        ["1.0.0", 0, true],
        ["unrecognized", 0, false],
        ["1.0.0", 1, false],
    ])("Pi MCP preflight checks %s (exit %s)", (version, exit, supported) => {
        const ctx = freshCtx();
        // npm installs Pi as a .cmd shim on Windows; Node cannot spawn that
        // directly, so the fixture has to be a shim there too.
        const windows = process.platform === "win32";
        const bin = join(ctx.home, windows ? "pi.cmd" : "pi");
        writeFileSync(
            bin,
            windows
                ? `@echo off\r\n"${process.execPath}" -e "process.stdout.write('${version}');process.exit(${exit})"\r\n`
                : `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(version)}); process.exit(${exit});\n`,
            { mode: 0o700 },
        );
        ctx.env.PATH = [ctx.home, dirname(process.execPath)].join(delimiter);
        const check = () => findClient("pi")?.preflight?.(ctx);
        if (supported) expect(check).not.toThrow();
        else expect(check).toThrow("Pi 0.99+ is required");
    });

    it("Pi MCP preflight fails when Pi is not installed", () => {
        const ctx = freshCtx();
        ctx.env.PATH = ctx.home;
        expect(() => findClient("pi")?.preflight?.(ctx)).toThrow(
            "Install or upgrade:",
        );
    });

    it("preserves settings when installing into OpenCode's existing JSONC file", async () => {
        const ctx = freshCtx();
        const dir = join(ctx.home, ".config", "opencode");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "opencode.jsonc");
        writeFileSync(
            file,
            '{ // user settings\n "theme": "dark", "mcp": {}, }',
        );
        const result = await findClient("opencode")?.install(
            ctx,
            SERVERS,
            "sk-test",
        );
        expect(result?.files).toEqual([file]);
        expect(JSON.parse(readFileSync(file, "utf8")).theme).toBe("dark");
    });

    it("Amp reads the documented flat amp.mcpServers table", () => {
        const ctx = freshCtx();
        writeJsonObject(join(ctx.home, ".config", "amp", "settings.json"), {
            "amp.mcpServers": {
                pollinations: {
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-test" },
                },
            },
        });
        expect(findClient("amp")?.status(ctx).installed).toEqual([
            "pollinations",
        ]);
        expect(findClient("amp")?.existingKey?.(ctx)).toBe("sk-test");
    });
    it("cursor installs url+headers entries and reports status", async () => {
        const ctx = freshCtx();
        const cursor = findClient("cursor");
        expect(cursor).toBeDefined();
        const result = await cursor?.install(ctx, SERVERS, "sk-test");
        expect(result?.installed.sort()).toEqual(["ffmpeg", "pollinations"]);
        const config = JSON.parse(
            readFileSync(join(ctx.home, ".cursor", "mcp.json"), "utf-8"),
        );
        expect(config.mcpServers.pollinations).toEqual({
            url: `${BASE_URL}/mcp/pollinations`,
            headers: { Authorization: "Bearer sk-test" },
        });
        expect(cursor?.status(ctx).installed.sort()).toEqual([
            "ffmpeg",
            "pollinations",
        ]);
    });

    it("re-install is idempotent and preserves foreign entries", async () => {
        const ctx = freshCtx();
        const cursor = findClient("cursor");
        await cursor?.install(ctx, SERVERS, "sk-one");
        await cursor?.install(ctx, [SERVERS[0]], "sk-two");
        const file = join(ctx.home, ".cursor", "mcp.json");
        const config = JSON.parse(readFileSync(file, "utf-8"));
        config.mcpServers.notion = { url: "https://mcp.notion.com/mcp" };
        writeJsonObject(file, config);
        await cursor?.install(ctx, [SERVERS[1]], "sk-two");
        const after = JSON.parse(readFileSync(file, "utf-8"));
        expect(Object.keys(after.mcpServers).sort()).toEqual([
            "ffmpeg",
            "notion",
            "pollinations",
        ]);
        expect(after.mcpServers.pollinations.headers.Authorization).toBe(
            "Bearer sk-two",
        );
    });

    it("install never overwrites a foreign entry that reuses a server id", async () => {
        const ctx = freshCtx();
        const cursor = findClient("cursor");
        await cursor?.install(ctx, SERVERS, "sk-test");
        const file = join(ctx.home, ".cursor", "mcp.json");
        const config = JSON.parse(readFileSync(file, "utf-8"));
        // The user's own "ffmpeg" server, pointing at another provider.
        config.mcpServers.ffmpeg = { url: "https://elsewhere.example/mcp" };
        writeJsonObject(file, config);
        const result = await cursor?.install(ctx, SERVERS, "sk-test");
        const after = JSON.parse(readFileSync(file, "utf-8"));
        expect(after.mcpServers.ffmpeg).toEqual({
            url: "https://elsewhere.example/mcp",
        });
        expect(result?.installed).toEqual(["pollinations"]);
        expect(
            result?.notes.some((note) =>
                note.includes('non-Pollinations server "ffmpeg"'),
            ),
        ).toBe(true);
    });

    it("remove deletes only Pollinations-owned entries", async () => {
        const ctx = freshCtx();
        const cursor = findClient("cursor");
        await cursor?.install(ctx, SERVERS, "sk-test");
        const file = join(ctx.home, ".cursor", "mcp.json");
        const config = JSON.parse(readFileSync(file, "utf-8"));
        // A user entry that happens to reuse our server id but points elsewhere.
        config.mcpServers.ffmpeg = { url: "https://elsewhere.example/mcp" };
        config.mcpServers.notion = { url: "https://mcp.notion.com/mcp" };
        writeJsonObject(file, config);
        const removed = await cursor?.remove(ctx);
        expect(removed?.removed).toEqual(["pollinations"]);
        const after = JSON.parse(readFileSync(file, "utf-8"));
        expect(Object.keys(after.mcpServers).sort()).toEqual([
            "ffmpeg",
            "notion",
        ]);
    });

    it("vscode writes authenticated HTTP servers without an extra prompt", async () => {
        const ctx = freshCtx();
        const vscode = findClient("vscode");
        const result = await vscode?.install(ctx, SERVERS, "sk-secret");
        const [file] = result?.files ?? [];
        const config = JSON.parse(readFileSync(file, "utf-8"));
        expect(file.endsWith(join("Code", "User", "mcp.json"))).toBe(true);
        expect(config.servers.pollinations.headers.Authorization).toBe(
            "Bearer sk-secret",
        );
        expect(config.inputs).toBeUndefined();
        expect(result?.notes.join(" ")).not.toContain("sk-secret");
    });

    it("opencode uses the mcp table with type remote", async () => {
        const ctx = freshCtx();
        await findClient("opencode")?.install(ctx, [SERVERS[0]], "sk-test");
        const config = JSON.parse(
            readFileSync(
                join(ctx.home, ".config", "opencode", "opencode.json"),
                "utf-8",
            ),
        );
        expect(config.mcp.pollinations).toEqual({
            type: "remote",
            url: `${BASE_URL}/mcp/pollinations`,
            headers: { Authorization: "Bearer sk-test" },
            enabled: true,
        });
    });

    // Zed's own config dir per platform (zed crates/paths config_dir).
    it.each([
        ["win32", ["Roaming", "Zed"]],
        ["darwin", [".config", "zed"]],
        ["linux", ["xdg", "zed"]],
    ])("zed uses native authenticated HTTP on %s", async (platform, dir) => {
        const ctx = freshCtx();
        ctx.env.APPDATA = join(ctx.home, "Roaming");
        ctx.env.XDG_CONFIG_HOME = join(ctx.home, "xdg");
        const original = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { value: platform });
        try {
            const zed = findClient("zed");
            await zed?.install(ctx, [SERVERS[1]], "sk-test");
            const config = JSON.parse(
                readFileSync(join(ctx.home, ...dir, "settings.json"), "utf-8"),
            );
            expect(config.context_servers.ffmpeg).toEqual({
                url: `${BASE_URL}/mcp/ffmpeg`,
                headers: { Authorization: "Bearer sk-test" },
            });
            expect(zed?.status(ctx).installed).toEqual(["ffmpeg"]);
            const removed = await zed?.remove(ctx);
            expect(removed?.removed).toEqual(["ffmpeg"]);
        } finally {
            if (original) Object.defineProperty(process, "platform", original);
        }
    });

    it("windsurf uses serverUrl; cline declares streamableHttp; kiro and warp use url", async () => {
        const ctx = freshCtx();
        await findClient("windsurf")?.install(ctx, [SERVERS[0]], "k");
        await findClient("cline")?.install(ctx, [SERVERS[0]], "k");
        await findClient("kiro")?.install(ctx, [SERVERS[0]], "k");
        await findClient("warp")?.install(ctx, [SERVERS[0]], "k");
        await findClient("copilot")?.install(ctx, [SERVERS[0]], "k");

        const windsurf = JSON.parse(
            readFileSync(
                join(ctx.home, ".codeium", "windsurf", "mcp_config.json"),
                "utf-8",
            ),
        );
        expect(windsurf.mcpServers.pollinations.serverUrl).toBe(
            `${BASE_URL}/mcp/pollinations`,
        );

        const cline = JSON.parse(
            readFileSync(join(ctx.home, ".cline", "mcp.json"), "utf-8"),
        );
        expect(cline.mcpServers.pollinations.type).toBe("streamableHttp");

        const kiro = JSON.parse(
            readFileSync(
                join(ctx.home, ".kiro", "settings", "mcp.json"),
                "utf-8",
            ),
        );
        expect(kiro.mcpServers.pollinations.url).toBe(
            `${BASE_URL}/mcp/pollinations`,
        );

        const warp = JSON.parse(
            readFileSync(join(ctx.home, ".warp", ".mcp.json"), "utf-8"),
        );
        expect(warp.mcpServers.pollinations.url).toBe(
            `${BASE_URL}/mcp/pollinations`,
        );

        const copilot = JSON.parse(
            readFileSync(
                join(ctx.home, ".copilot", "mcp-config.json"),
                "utf-8",
            ),
        );
        expect(copilot.mcpServers.pollinations.type).toBe("http");

        for (const id of ["windsurf", "cline", "kiro", "warp", "copilot"]) {
            expect(findClient(id)?.status(ctx).installed).toEqual([
                "pollinations",
            ]);
        }
    });
});

describe("hermes yaml client", () => {
    it("installs into a bare mcp_servers section", async () => {
        const ctx = freshCtx();
        const file = join(hermesHome(ctx), "config.yaml");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "model:\n  provider: openai-api\nmcp_servers:\n");
        const client = findClient("hermes");
        await client?.install(ctx, SERVERS, "sk-test");
        const config = parse(readFileSync(file, "utf8"));
        expect(config.model.provider).toBe("openai-api");
        expect(config.mcp_servers.pollinations.url).toBe(SERVERS[0].url);
    });

    it("preserves comments within foreign MCP entries and skips collisions", async () => {
        const ctx = freshCtx();
        const file = join(hermesHome(ctx), "config.yaml");
        mkdirSync(dirname(file), { recursive: true });
        const foreign =
            "  pollinations:\n    # private server\n    url: https://example.com/mcp # keep inline comment\n";
        writeFileSync(file, `mcp_servers:\n${foreign}`);
        const client = findClient("hermes");
        const result = await client?.install(ctx, SERVERS, "sk-test");
        expect(result?.notes.join(" ")).toContain("not overwritten");
        expect(readFileSync(file, "utf8")).toContain(foreign);
        await client?.remove(ctx);
        expect(readFileSync(file, "utf8")).toContain(foreign);
    });
    it("writes mcp_servers into config.yaml, preserving comments and config", async () => {
        const ctx = freshCtx();
        const file = join(hermesHome(ctx), "config.yaml");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
            file,
            "# user comment\nmodel:\n  provider: openai-api\n  default: gpt-5\n",
        );

        const hermes = findClient("hermes");
        const result = await hermes?.install(ctx, SERVERS, "sk-test");
        const text = readFileSync(file, "utf8");
        expect(text).toContain("# user comment");

        const config = parse(text);
        expect(config.mcp_servers.pollinations).toEqual({
            url: `${BASE_URL}/mcp/pollinations`,
            headers: { Authorization: "Bearer sk-test" },
        });
        expect(config.model.provider).toBe("openai-api");
        expect(result?.installed.sort()).toEqual(["ffmpeg", "pollinations"]);
        expect(hermes?.status(ctx).installed.sort()).toEqual([
            "ffmpeg",
            "pollinations",
        ]);
        expect(hermes?.existingKey?.(ctx)).toBe("sk-test");

        const removed = await hermes?.remove(ctx);
        expect(removed?.removed?.sort()).toEqual(["ffmpeg", "pollinations"]);
        expect(parse(readFileSync(file, "utf8")).mcp_servers).toBeUndefined();
    });

    it("leaves config.yaml untouched when there is nothing to remove", async () => {
        const ctx = freshCtx();
        const file = join(hermesHome(ctx), "config.yaml");
        mkdirSync(dirname(file), { recursive: true });
        const original = "# comment\nmodel:\n  provider: openai-api\n";
        writeFileSync(file, original);

        const removed = await findClient("hermes")?.remove(ctx);
        expect(removed?.removed).toEqual([]);
        expect(readFileSync(file, "utf8")).toBe(original);
    });
});

describe("Claude config directory", () => {
    it("reads servers and the key from CLAUDE_CONFIG_DIR", () => {
        const ctx = freshCtx();
        ctx.env.CLAUDE_CONFIG_DIR = join(ctx.home, "custom-claude");
        writeJsonObject(join(ctx.env.CLAUDE_CONFIG_DIR, ".claude.json"), {
            mcpServers: {
                pollinations: {
                    type: "http",
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-stored" },
                },
            },
        });
        const client = findClient("claude-code");
        expect(client?.status(ctx).installed).toEqual(["pollinations"]);
        expect(client?.existingKey?.(ctx)).toBe("sk-stored");
    });
});

describe("real Claude CLI", () => {
    it.skipIf(!commandExists("claude", process.env))(
        "reinstalls and removes only owned servers",
        async () => {
            const ctx = freshCtx();
            const previous = process.env.CLAUDE_CONFIG_DIR;
            process.env.CLAUDE_CONFIG_DIR = ctx.home;
            try {
                writeJsonObject(join(ctx.home, ".claude.json"), {
                    mcpServers: {
                        ffmpeg: {
                            type: "http",
                            url: "https://example.org/foreign",
                        },
                    },
                });
                const client = findClient("claude-code");
                if (!client) throw new Error("Missing Claude Code adapter");
                await client.install(ctx, SERVERS, "sk-test");
                await client.install(ctx, SERVERS, "sk-test");
                expect(client.status(ctx).installed).toEqual(["pollinations"]);
                expect((await client.remove(ctx)).removed).toEqual([
                    "pollinations",
                ]);
                const config = JSON.parse(
                    readFileSync(join(ctx.home, ".claude.json"), "utf8"),
                );
                expect(config.mcpServers.ffmpeg.url).toBe(
                    "https://example.org/foreign",
                );
            } finally {
                if (previous === undefined)
                    delete process.env.CLAUDE_CONFIG_DIR;
                else process.env.CLAUDE_CONFIG_DIR = previous;
            }
        },
        30000,
    );
});

describe("claude-code, gemini, and amp install without keys in argv", () => {
    const recordSpawns = async (run: () => Promise<void>) => {
        const spawnCalls: Array<{ command: string; args: string[] }> = [];
        const spawnSync = vi.spyOn(spawn, "sync").mockImplementation(((
            command: string,
            args: readonly string[],
        ) => {
            spawnCalls.push({ command, args: [...args] });
            return { status: 0, stdout: "", stderr: "" };
        }) as unknown as typeof spawn.sync);
        try {
            await run();
        } finally {
            spawnSync.mockRestore();
        }
        return spawnCalls;
    };

    it("writes the same config the CLIs write instead of spawning them", async () => {
        const ctx = freshCtx();
        // No child process may receive the key: process arguments are
        // readable by any local process via /proc/<pid>/cmdline or ps.
        const spawnCalls = await recordSpawns(async () => {
            for (const id of ["claude-code", "gemini", "amp"]) {
                const client = findClient(id);
                if (!client) throw new Error(`Missing ${id} adapter`);
                await client.install(ctx, SERVERS, "sk-argv-test");
            }
        });
        expect(spawnCalls).toEqual([]);
        // Claude Code 2.1.346 `claude mcp add --transport http` shape.
        expect(
            JSON.parse(readFileSync(join(ctx.home, ".claude.json"), "utf8")),
        ).toEqual({
            mcpServers: {
                pollinations: {
                    type: "http",
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
                ffmpeg: {
                    type: "http",
                    url: SERVERS[1].url,
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
            },
        });
        // Gemini CLI 0.73.0 `gemini mcp add --transport http` shape.
        expect(
            JSON.parse(
                readFileSync(
                    join(ctx.home, ".gemini", "settings.json"),
                    "utf8",
                ),
            ),
        ).toEqual({
            mcpServers: {
                pollinations: {
                    url: SERVERS[0].url,
                    type: "http",
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
                ffmpeg: {
                    url: SERVERS[1].url,
                    type: "http",
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
            },
        });
        // Amp's documented flat amp.mcpServers table.
        expect(
            JSON.parse(
                readFileSync(
                    join(ctx.home, ".config", "amp", "settings.json"),
                    "utf8",
                ),
            ),
        ).toEqual({
            "amp.mcpServers": {
                pollinations: {
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
                ffmpeg: {
                    url: SERVERS[1].url,
                    headers: { Authorization: "Bearer sk-argv-test" },
                },
            },
        });
        for (const id of ["claude-code", "gemini", "amp"]) {
            expect(findClient(id)?.existingKey?.(ctx)).toBe("sk-argv-test");
            expect(findClient(id)?.status(ctx).installed).toEqual([
                "pollinations",
                "ffmpeg",
            ]);
        }
    });

    it("reinstalls over old CLI-written entries and removes only owned ones", async () => {
        const ctx = freshCtx();
        // Entries in the exact shapes `claude|gemini|amp mcp add` used to write.
        writeJsonObject(join(ctx.home, ".claude.json"), {
            mcpServers: {
                pollinations: {
                    type: "http",
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-old" },
                },
                foreign: { type: "http", url: "https://example.org/x" },
            },
        });
        writeJsonObject(join(ctx.home, ".gemini", "settings.json"), {
            mcpServers: {
                pollinations: {
                    url: SERVERS[0].url,
                    type: "http",
                    headers: { Authorization: "Bearer sk-old" },
                },
                foreign: { url: "https://example.org/x" },
            },
        });
        writeJsonObject(join(ctx.home, ".config", "amp", "settings.json"), {
            "amp.mcpServers": {
                pollinations: {
                    url: SERVERS[0].url,
                    headers: { Authorization: "Bearer sk-old" },
                },
                foreign: { url: "https://example.org/x" },
            },
        });
        const spawnCalls = await recordSpawns(async () => {
            for (const id of ["claude-code", "gemini", "amp"]) {
                const client = findClient(id);
                if (!client) throw new Error(`Missing ${id} adapter`);
                expect(client.existingKey?.(ctx)).toBe("sk-old");
                await client.install(ctx, SERVERS, "sk-new");
                expect(client.existingKey?.(ctx)).toBe("sk-new");
                const removed = await client.remove(ctx);
                expect(removed.removed).toEqual(["pollinations", "ffmpeg"]);
            }
        });
        expect(spawnCalls).toEqual([]);
        // Foreign entries are never touched.
        expect(
            JSON.parse(readFileSync(join(ctx.home, ".claude.json"), "utf8")),
        ).toEqual({
            mcpServers: {
                foreign: { type: "http", url: "https://example.org/x" },
            },
        });
        expect(
            JSON.parse(
                readFileSync(
                    join(ctx.home, ".gemini", "settings.json"),
                    "utf8",
                ),
            ),
        ).toEqual({
            mcpServers: { foreign: { url: "https://example.org/x" } },
        });
        expect(
            JSON.parse(
                readFileSync(
                    join(ctx.home, ".config", "amp", "settings.json"),
                    "utf8",
                ),
            ),
        ).toEqual({
            "amp.mcpServers": { foreign: { url: "https://example.org/x" } },
        });
    });
});

describe("key recovery for reinstalls", () => {
    it("cursor recovers the key from owned entry headers", async () => {
        const ctx = freshCtx();
        const cursor = findClient("cursor");
        await cursor?.install(ctx, SERVERS, "sk-stored");
        expect(cursor?.existingKey?.(ctx)).toBe("sk-stored");
    });

    it("json clients return null before any install", () => {
        const ctx = freshCtx();
        expect(findClient("cursor")?.existingKey?.(ctx)).toBeNull();
        expect(findClient("opencode")?.existingKey?.(ctx)).toBeNull();
    });

    it("never recovers a key from a foreign entry", () => {
        const ctx = freshCtx();
        writeJsonObject(join(ctx.home, ".cursor", "mcp.json"), {
            mcpServers: {
                notion: {
                    url: "https://mcp.notion.com/mcp",
                    headers: { Authorization: "Bearer sk-foreign" },
                },
            },
        });
        expect(findClient("cursor")?.existingKey?.(ctx)).toBeNull();
    });

    it("zed recovers the key from its HTTP headers", async () => {
        const ctx = freshCtx();
        const zed = findClient("zed");
        await zed?.install(ctx, [SERVERS[1]], "sk-bridge");
        expect(zed?.existingKey?.(ctx)).toBe("sk-bridge");
    });

    it("vscode recovers its key for reinstall", async () => {
        const ctx = freshCtx();
        const vscode = findClient("vscode");
        await vscode?.install(ctx, SERVERS, "sk-secret");
        expect(vscode?.existingKey?.(ctx)).toBe("sk-secret");
    });

    it("codex recovers the key from its .env file", () => {
        const ctx = freshCtx();
        mkdirSync(join(ctx.home, ".codex"));
        writeFileSync(
            join(ctx.home, ".codex", ".env"),
            "POLLI_MCP_CODEX_API_KEY=sk-codex\n",
            { mode: 0o600 },
        );
        expect(findClient("codex")?.existingKey?.(ctx)).toBe("sk-codex");
    });
});

describe("codexInstalledIds", () => {
    it("does not treat gateway text in a foreign URL or comment as ownership", () => {
        const toml = `[mcp_servers.foreign]
url = "https://example.org/?next=${BASE_URL}/mcp/ffmpeg"
[mcp_servers.comment]
url = "https://example.org/mcp" # ${BASE_URL}/mcp/ffmpeg
`;
        expect(codexInstalledIds(toml)).toEqual([]);
    });
    it("parses owned [mcp_servers.*] sections from config.toml", () => {
        const toml = `
model = "gpt-5"

[mcp_servers.pollinations]
url = "${BASE_URL}/mcp/pollinations"
bearer_token_env_var = "POLLI_MCP_CODEX_API_KEY"

[mcp_servers.notion]
url = "https://mcp.notion.com/mcp"

[other]
value = 1
`;
        expect(codexInstalledIds(toml, BASE_URL)).toEqual(["pollinations"]);
    });

    it("handles quoted server names", () => {
        const toml = `[mcp_servers."ffmpeg"]\nurl = "${BASE_URL}/mcp/ffmpeg"\n`;
        expect(codexInstalledIds(toml, BASE_URL)).toEqual(["ffmpeg"]);
    });
});

describe("antigravity adapter", () => {
    it("installs, recovers key, and removes servers in ~/.gemini/config/mcp_config.json", async () => {
        const ctx = freshCtx();
        const client = findClient("antigravity");
        expect(client).toBeDefined();
        await client?.install(ctx, SERVERS, "sk-agy");
        expect(client?.status(ctx).installed).toEqual([
            "pollinations",
            "ffmpeg",
        ]);
        expect(client?.existingKey?.(ctx)).toBe("sk-agy");
        await client?.remove(ctx, ["ffmpeg"]);
        expect(client?.status(ctx).installed).toEqual(["pollinations"]);
    });
});
