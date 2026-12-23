import { execFileSync } from "node:child_process";
import {
    fstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (original) => {
    const os = await original<typeof import("node:os")>();
    return { ...os, homedir: vi.fn(os.homedir) };
});

vi.mock("node:fs", async (original) => {
    const fs = await original<typeof import("node:fs")>();
    return {
        ...fs,
        openSync: vi.fn(fs.openSync),
        fstatSync: vi.fn(fs.fstatSync),
    };
});

let home: string;

beforeEach(() => {
    vi.resetModules();
    // Short, so ssh's connection-sharing socket path fits.
    home = mkdtempSync(
        process.platform === "win32" ? join(tmpdir(), "polli-") : "/tmp/polli-",
    );
    vi.mocked(homedir).mockReturnValue(home);
    mkdirSync(join(home, ".pollinations", "ssh"), { recursive: true });
    // Avoid generating an SSH key; setup only needs this file to exist.
    writeFileSync(join(home, ".pollinations", "ssh", "id_ed25519"), "");
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "config"), "Host existing.example\n");
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
    const { setOutputMode } = await import("../../lib/output.js");
    setOutputMode("human");
});

describe.each(["human", "json"] as const)("sandbox create (%s)", (mode) => {
    async function prepare(response: Response) {
        const { setKeyOverride } = await import("../../lib/config.js");
        const { setOutputMode } = await import("../../lib/output.js");
        setKeyOverride("sk_test");
        setOutputMode(mode);
        let stdout = "";
        let stderr = "";
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout += String(value);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr += String(value);
            return true;
        });
        const fetch = vi.fn(async () => response);
        vi.stubGlobal("fetch", fetch);
        const { sandboxCommand } = await import("./index.js");
        return {
            run: (...args: string[]) =>
                sandboxCommand.parseAsync(["create", ...args], {
                    from: "user",
                }),
            output: () => ({ stdout, stderr }),
            fetch,
        };
    }

    it("preserves the created ID when local SSH setup fails", async () => {
        // A directory blocks the native config write.
        const config = join(home, ".pollinations", "ssh", "config");
        mkdirSync(config);
        const command = await prepare(
            Response.json({ sandboxID: "created123" }),
        );

        await expect(command.run()).rejects.toMatchObject({ code: 1 });

        expect(command.fetch).toHaveBeenCalledTimes(1);
        const { stdout, stderr } = command.output();
        expect(stdout).toContain("created123");
        if (mode === "json")
            expect(JSON.parse(stdout)).toEqual({ id: "created123" });
        else expect(stdout).toContain("id: created123");
        expect(stdout).not.toContain("ssh created123.polli");
        expect(stderr).toContain(
            "Sandbox created123 created, but failed to set up ssh",
        );
        expect(stderr).toContain(config);
        expect(stderr).not.toContain("Failed to create sandbox");
        expect(stderr.match(/error:/g)).toHaveLength(1);
    });

    it("keeps normal creation and SSH output unchanged", async () => {
        const command = await prepare(
            Response.json({ sandboxID: "created123" }),
        );

        await command.run();

        const { stdout, stderr } = command.output();
        if (mode === "json") {
            expect(JSON.parse(stdout)).toEqual({
                id: "created123",
                ssh: "ssh created123.polli",
            });
            expect(stderr).toBe("");
        } else {
            expect(stdout).toContain("id: created123");
            expect(stdout).toContain("ssh: ssh created123.polli");
            expect(stderr).toContain(
                "Sandbox created123 created. It pauses after 10 minutes without an ssh session; `--timeout 0` keeps it running.",
            );
        }
        expect(command.fetch).toHaveBeenCalledTimes(1);
        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes"),
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({
                    templateID: "pollinations",
                    timeout: 600,
                    autoPause: true,
                }),
            }),
        );
        expect(readFileSync(join(home, ".ssh", "config"), "utf8")).toBe(
            "Include ~/.pollinations/ssh/config\n\nHost existing.example\n",
        );
    });

    it("shows gen's notice when the sandbox's login needs a budget", async () => {
        const notice =
            "This sandbox's polli login has a budget of $0. Give the login a budget at https://enter.pollinations.ai/edit-key?id=k1";
        const command = await prepare(
            Response.json({ sandboxID: "created123", notice }),
        );

        await command.run();

        const { stdout } = command.output();
        if (mode === "json")
            expect(JSON.parse(stdout)).toMatchObject({ notice });
        else expect(stdout).toContain(`notice: ${notice}`);
    });

    it("asks for E2B's auto-resume with --auto-resume", async () => {
        const command = await prepare(
            Response.json({ sandboxID: "created123" }),
        );

        await command.run("--auto-resume");

        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes"),
            expect.objectContaining({
                body: JSON.stringify({
                    templateID: "pollinations",
                    timeout: 600,
                    autoPause: true,
                    autoResume: { enabled: true },
                }),
            }),
        );
    });

    it("asks for a login that can publish with --publish", async () => {
        const command = await prepare(
            Response.json({ sandboxID: "created123" }),
        );

        await command.run("--publish");

        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes"),
            expect.objectContaining({
                body: JSON.stringify({
                    templateID: "pollinations",
                    timeout: 600,
                    autoPause: true,
                    publish: true,
                }),
            }),
        );
    });

    it("asks for E2B's largest timeout with --timeout 0", async () => {
        const command = await prepare(
            Response.json({ sandboxID: "created123" }),
        );

        await command.run("--timeout", "0");

        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes"),
            expect.objectContaining({
                body: JSON.stringify({
                    templateID: "pollinations",
                    timeout: 2 ** 31 - 1,
                    autoPause: true,
                }),
            }),
        );
        if (mode === "human") {
            expect(command.output().stderr).toContain(
                "It runs until you pause or kill it",
            );
        }
    });

    it("reports a remote creation failure without running SSH setup", async () => {
        const command = await prepare(
            new Response("template not found", { status: 404 }),
        );

        await expect(command.run()).rejects.toMatchObject({ code: 1 });

        const { stdout, stderr } = command.output();
        expect(stdout).toBe("");
        expect(stderr).toContain("Failed to create sandbox: 404");
        expect(stderr).toContain("template not found");
        expect(stderr).not.toContain("failed to set up ssh");
        expect(stderr.match(/error:/g)).toHaveLength(1);
        expect(readFileSync(join(home, ".ssh", "config"), "utf8")).toBe(
            "Host existing.example\n",
        );
    });

    it("says which consent box to tick when the login lacks account:machines", async () => {
        const grant =
            "https://enter.pollinations.ai/grant?id=key1&permission=machines";
        const command = await prepare(
            Response.json(
                {
                    code: 403,
                    message: `API key does not have 'account:machines' permission. Allow it at ${grant}`,
                },
                { status: 403 },
            ),
        );

        await expect(command.run()).rejects.toMatchObject({ code: 1 });

        const { stderr } = command.output();
        expect(stderr).toContain(
            'Run `polli auth login` again and tick "Run hosted sandboxes and manage sites".',
        );
        expect(stderr).toContain(`Or allow it for this login: ${grant}`);
        expect(stderr).not.toContain("403");
    });
});

describe("sandbox timeout and pause", () => {
    async function prepare(
        mode: "human" | "json" = "human",
        responses: Response[] = [],
    ) {
        const { setKeyOverride } = await import("../../lib/config.js");
        const { setOutputMode } = await import("../../lib/output.js");
        setKeyOverride("sk_test");
        setOutputMode(mode);
        let stdout = "";
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout += String(value);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        let call = 0;
        const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
            return responses[call++] ?? Response.json({ sandboxID: "sbx1" });
        });
        vi.stubGlobal("fetch", fetch);
        const { sandboxCommand } = await import("./index.js");
        return {
            run: (...args: string[]) =>
                sandboxCommand.parseAsync(args, { from: "user" }),
            fetch,
            stdout: () => stdout,
        };
    }

    it("never expires a sandbox with a timeout of 0", async () => {
        const command = await prepare();

        await command.run("timeout", "sbx1", "0");

        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes/sbx1/connect"),
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ timeout: 2 ** 31 - 1 }),
            }),
        );
    });

    it("pauses a sandbox", async () => {
        const command = await prepare();

        await command.run("pause", "sbx1");

        expect(command.fetch).toHaveBeenCalledWith(
            expect.stringContaining("/alpha/e2b/sandboxes/sbx1/pause"),
            expect.objectContaining({ method: "POST" }),
        );
    });

    it("prints the sandbox id and end time as JSON for a timeout", async () => {
        const endAt = "2026-12-09T00:00:00.000Z";
        const command = await prepare("json", [
            Response.json({ sandboxID: "sbx1" }),
            Response.json({ sandboxID: "sbx1", endAt }),
        ]);

        await command.run("timeout", "sbx1", "600");

        expect(JSON.parse(command.stdout())).toEqual({ id: "sbx1", endAt });
    });

    it("prints the paused sandbox id as JSON", async () => {
        const command = await prepare("json", [
            new Response(null, { status: 204 }),
        ]);

        await command.run("pause", "sbx1");

        expect(JSON.parse(command.stdout())).toEqual({ id: "sbx1" });
    });

    it("prints every killed sandbox id as JSON", async () => {
        const command = await prepare("json", [
            new Response(null, { status: 204 }),
            new Response(null, { status: 204 }),
        ]);

        await command.run("kill", "sbx1", "sbx2");

        expect(JSON.parse(command.stdout())).toEqual({
            ids: ["sbx1", "sbx2"],
        });
    });
});

describe("ssh connections", () => {
    async function prepare(response: Response) {
        const { setKeyOverride } = await import("../../lib/config.js");
        setKeyOverride("sk_test");
        let stderr = "";
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr += String(value);
            return true;
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => response),
        );
        const { sandboxCommand } = await import("./index.js");
        return {
            run: (...args: string[]) =>
                sandboxCommand.parseAsync(args, { from: "user" }),
            stderr: () => stderr,
        };
    }

    it("writes a config that shares one connection between ssh, scp and rsync and keeps idle ones open", async () => {
        const { setupSsh } = await import("./ssh.js");

        setupSsh();

        const config = readFileSync(
            join(home, ".pollinations", "ssh", "config"),
            "utf8",
        );
        expect(config).toContain("ServerAliveInterval 30");
        // ssh skips the block for names that could break the quoting.
        expect(config).toContain(`Host *.polli "!*'*" !*!*`);
        // SHARES_CONNECTIONS is false on win32: Windows' ssh cannot reuse one
        // connection between ssh, scp and rsync, so the file must not offer it.
        if (process.platform === "win32") {
            expect(config).not.toContain("ControlMaster");
        } else {
            expect(config).toContain("ControlMaster auto");
            expect(config).toContain("ControlPersist 10m");
            // The shell that runs ProxyCommand passes a host name with shell
            // syntax to the proxy unchanged.
            const host = '$(echo a)`echo b`;echo c|"\\x.polli';
            const command = config
                .match(/ProxyCommand (.*)/)?.[1]
                .replace("%h", () => host);
            const args = execFileSync(
                "sh",
                ["-c", `exec printf '%s\\n' ${command}`],
                { encoding: "utf8" },
            );
            expect(args.split("\n").slice(-5)).toEqual([
                "sandbox",
                "proxy",
                "--",
                host,
                "",
            ]);
        }
    });

    it("doesn't share connections when the socket path would be too long", async () => {
        const long = join(home, "a-long-company-managed-account-name");
        mkdirSync(join(long, ".pollinations", "ssh"), { recursive: true });
        writeFileSync(join(long, ".pollinations", "ssh", "id_ed25519"), "");
        vi.mocked(homedir).mockReturnValue(long);
        const { setupSsh } = await import("./ssh.js");

        setupSsh();

        const config = readFileSync(
            join(long, ".pollinations", "ssh", "config"),
            "utf8",
        );
        expect(config).not.toContain("ControlMaster");
    });

    it("prints JSON after writing the ssh config", async () => {
        const { setKeyOverride } = await import("../../lib/config.js");
        const { setOutputMode } = await import("../../lib/output.js");
        setKeyOverride("sk_test");
        setOutputMode("json");
        let stdout = "";
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout += String(value);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const { sandboxCommand } = await import("./index.js");

        await sandboxCommand.parseAsync(["ssh-config"], { from: "user" });

        expect(JSON.parse(stdout)).toEqual({ configured: true });
        expect(readFileSync(join(home, ".ssh", "config"), "utf8")).toContain(
            "Include ~/.pollinations/ssh/config",
        );
    });

    it("reaches envd and sshd at the domain connect returns", async () => {
        const { setKeyOverride } = await import("../../lib/config.js");
        setKeyOverride("sk_test");
        writeFileSync(
            join(home, ".pollinations", "ssh", "id_ed25519.pub"),
            "ssh-ed25519 AAAA polli-sandbox\n",
        );
        // envd's reply to the setup script: one message, its exit.
        const exit = Buffer.from(JSON.stringify({ event: { end: {} } }));
        const frame = Buffer.concat([Buffer.alloc(5), exit]);
        frame.writeUInt32BE(exit.length, 1);
        const calls: string[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) => {
                calls.push(url);
                return url.endsWith("/connect")
                    ? Response.json({
                          sandboxID: "box1",
                          envdAccessToken: "envd",
                          trafficAccessToken: "traffic",
                          domain: "pollinations.app",
                      })
                    : new Response(frame);
            }),
        );
        const sockets: unknown[] = [];
        vi.stubGlobal(
            "WebSocket",
            class {
                onclose?: () => void;
                constructor(url: string, { headers }: { headers: object }) {
                    sockets.push([url, headers]);
                    setTimeout(() => this.onclose?.());
                }
            },
        );
        vi.spyOn(process.stdin, "destroy").mockReturnValue(process.stdin);
        const { proxy } = await import("./ssh.js");

        // Windows' own ssh runs ProxyCommand without a shell, which leaves
        // the quotes around %h in place.
        await proxy("'box1.polli'");

        expect(calls).toEqual([
            "https://gen.pollinations.ai/alpha/e2b/sandboxes/box1/connect",
            "https://49983-box1.pollinations.app/process.Process/Start",
        ]);
        expect(sockets).toEqual([
            [
                "wss://8022-box1.pollinations.app",
                { "e2b-traffic-access-token": "traffic" },
            ],
        ]);
    });

    it("clears the backpressure drain interval on disconnect and avoids duplicate timers", async () => {
        vi.useFakeTimers();
        try {
            const { setKeyOverride } = await import("../../lib/config.js");
            setKeyOverride("sk_test");
            writeFileSync(
                join(home, ".pollinations", "ssh", "id_ed25519.pub"),
                "ssh-ed25519 AAAA polli-sandbox\n",
            );
            const exit = Buffer.from(JSON.stringify({ event: { end: {} } }));
            const frame = Buffer.concat([Buffer.alloc(5), exit]);
            frame.writeUInt32BE(exit.length, 1);
            vi.stubGlobal(
                "fetch",
                vi.fn(async (url: string) =>
                    url.endsWith("/connect")
                        ? Response.json({
                              sandboxID: "box1",
                              envdAccessToken: "envd",
                              trafficAccessToken: "traffic",
                              domain: "pollinations.app",
                          })
                        : new Response(frame),
                ),
            );
            let socket:
                | {
                      bufferedAmount: number;
                      onopen?: () => void;
                      onclose?: () => void;
                      send: ReturnType<typeof vi.fn>;
                  }
                | undefined;
            vi.stubGlobal(
                "WebSocket",
                class {
                    bufferedAmount = 5_000_000;
                    onopen?: () => void;
                    onclose?: () => void;
                    send = vi.fn();
                    constructor() {
                        socket = this;
                    }
                },
            );
            const pauseSpy = vi
                .spyOn(process.stdin, "pause")
                .mockReturnValue(process.stdin);
            const resumeSpy = vi
                .spyOn(process.stdin, "resume")
                .mockReturnValue(process.stdin);
            vi.spyOn(process.stdin, "destroy").mockReturnValue(process.stdin);
            const { proxy } = await import("./ssh.js");

            const done = proxy("box1.polli");
            await vi.waitFor(() => expect(socket?.onopen).toBeDefined());
            socket?.onopen?.();

            // Two chunks above the high-water mark should create only one drain interval.
            process.stdin.emit("data", Buffer.from("chunk1"));
            process.stdin.emit("data", Buffer.from("chunk2"));
            expect(pauseSpy).toHaveBeenCalledTimes(1);
            // 1 renew interval + 1 drain interval
            expect(vi.getTimerCount()).toBe(2);

            // Disconnect before the buffer drains; all timers must be cleared.
            resumeSpy.mockClear();
            socket?.onclose?.();
            await done;

            expect(vi.getTimerCount()).toBe(0);
            vi.advanceTimersByTime(100);
            expect(resumeSpy).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("prints Gen's refusal as a sentence on the terminal, where ssh doesn't hide it", async () => {
        const tty = join(home, "tty");
        const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
        // ssh with ControlPersist gives the proxy /dev/null as stderr, and
        // stderrToTerminal() rewrites the refusal to /dev/tty. Both devices are
        // POSIX-only, so on win32 the helper is a no-op and the refusal has to
        // reach stderr instead (asserted below).
        if (process.platform !== "win32") {
            vi.mocked(fstatSync).mockImplementation(((fd: number) =>
                fd === 2
                    ? fs.statSync("/dev/null")
                    : fs.fstatSync(fd)) as typeof fstatSync);
            vi.mocked(openSync).mockImplementation((path, ...rest) =>
                fs.openSync(path === "/dev/tty" ? tty : path, ...rest),
            );
        }
        const command = await prepare(
            Response.json(
                {
                    code: 429,
                    message:
                        "At most 3 sandboxes can run at once. Kill or pause one first.",
                },
                { status: 429 },
            ),
        );

        await expect(
            command.run("proxy", "paused1.polli"),
        ).rejects.toMatchObject({ code: 1 });

        const sentence =
            "Could not reach sandbox paused1.polli: At most 3 sandboxes can run at once. Kill or pause one first.\nSee your sandboxes: polli sandbox list";
        if (process.platform === "win32") {
            expect(command.stderr()).toContain(sentence);
        } else {
            expect(readFileSync(tty, "utf8")).toContain(sentence);
            expect(command.stderr()).toBe("");
        }
    });
});

describe("sandbox list", () => {
    it("shows a sandbox's name, and none for an unnamed one", async () => {
        const { setKeyOverride } = await import("../../lib/config.js");
        const { setOutputMode } = await import("../../lib/output.js");
        setKeyOverride("sk_test");
        setOutputMode("human");
        let stdout = "";
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout += String(value);
            return true;
        });
        const sandbox = {
            templateID: "pollinations",
            state: "paused",
            cpuCount: 2,
            memoryMB: 2048,
            endAt: "2026-10-14T00:00:00Z",
        };
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json([
                    {
                        ...sandbox,
                        sandboxID: "sbx1",
                        metadata: { name: "brave-otter" },
                    },
                    { ...sandbox, sandboxID: "sbx2" },
                ]),
            ),
        );
        const { sandboxCommand } = await import("./index.js");

        await sandboxCommand.parseAsync(["list"], { from: "user" });

        expect(stdout).toMatch(/sbx1\s+brave-otter\s+pollinations/);
        expect(stdout).toMatch(/sbx2\s+pollinations/);
    });
});

describe("sandbox id validation", () => {
    async function prepare() {
        const { setKeyOverride } = await import("../../lib/config.js");
        setKeyOverride("sk_test");
        let stderr = "";
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr += String(value);
            return true;
        });
        const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
            Response.json({ sandboxID: "sbx1" }),
        );
        vi.stubGlobal("fetch", fetch);
        const { sandboxCommand } = await import("./index.js");
        return {
            run: (...args: string[]) =>
                sandboxCommand.parseAsync(args, { from: "user" }),
            fetch,
            stderr: () => stderr,
        };
    }

    it("rejects a sandbox id that could escape the sandbox URL path", async () => {
        const command = await prepare();

        // A traversal id must never reach fetch as an authenticated path
        // (it would normalize to another gen route with the account's key).
        await expect(
            command.run("kill", "../../../account/keys"),
        ).rejects.toMatchObject({ code: 1 });
        await expect(command.run("pause", "sbx1?x=2")).rejects.toMatchObject({
            code: 1,
        });
        await expect(command.run("logs", "sbx1#end")).rejects.toMatchObject({
            code: 1,
        });
        await expect(
            command.run("timeout", "../../../account/keys", "0"),
        ).rejects.toMatchObject({ code: 1 });

        expect(command.stderr()).toContain("Expected a sandbox id");

        // The same shape ssh.ts accepts still works.
        await expect(command.run("pause", "sbx1")).resolves.toEqual(
            expect.anything(),
        );
        expect(command.fetch).toHaveBeenCalledTimes(1);
        for (const call of command.fetch.mock.calls) {
            expect(String(call[0])).toMatch(
                /\/alpha\/e2b\/sandboxes\/[a-z0-9-]+(\/(connect|pause|logs))?/,
            );
        }
    });
});
