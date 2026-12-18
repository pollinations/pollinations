import {
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POLLI_CLIENT } from "../../lib/client.js";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createChatCommand } from "./chat.js";

const STREAM_OK =
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';

// The interactive session owns a readline interface. Replace it with a double
// that records what the command does after a line is handled, so we can assert
// that a finished session is never prompted again.
const h = vi.hoisted(() => {
    const state = {
        closed: false,
        prompts: 0,
        promptsAfterClose: 0,
        onClose: undefined as (() => void) | undefined,
        onInterrupt: undefined as (() => void) | undefined,
        lineHandler: undefined as
            | ((line: string) => Promise<void> | void)
            | undefined,
    };
    const fakeRl = {
        prompt() {
            if (state.closed) {
                state.promptsAfterClose++;
                throw new Error("readline was closed");
            }
            state.prompts++;
        },
        close() {
            if (state.closed) return;
            state.closed = true;
            state.onClose?.();
        },
        interrupt() {
            if (state.onInterrupt) state.onInterrupt();
            else fakeRl.close();
        },
        on(event: string, handler: (line: string) => Promise<void> | void) {
            if (event === "line") state.lineHandler = handler;
            if (event === "close") state.onClose = handler as () => void;
            if (event === "SIGINT") state.onInterrupt = handler as () => void;
            return fakeRl;
        },
    };
    const reset = () => {
        state.closed = false;
        state.prompts = 0;
        state.promptsAfterClose = 0;
        state.onClose = undefined;
        state.onInterrupt = undefined;
        state.lineHandler = undefined;
    };
    return { state, fakeRl, reset };
});

vi.mock("node:readline", () => ({
    createInterface: () => {
        h.reset();
        return h.fakeRl;
    },
}));

const originalExitCode = process.exitCode;

function prepare(fetchImpl: () => Promise<Response>) {
    setKeyOverride("sk_test");
    setOutputMode("human");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const fetch = vi.fn(fetchImpl);
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

async function startSession(argv: string[] = []) {
    await createChatCommand().parseAsync(argv, { from: "user" });
    const line = h.state.lineHandler;
    if (!line) throw new Error("chat never registered a line handler");
    return line;
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.exitCode = originalExitCode;
});

describe("polli gen chat session lifecycle", () => {
    it("totals provider-reported usage across streamed turns on exit", async () => {
        prepare(
            async () =>
                new Response(
                    [
                        'data: {"choices":[{"delta":{"content":"hi"}}]}',
                        'data: {"choices":[],"usage":{"total_tokens":7}}',
                        "data: [DONE]",
                        "",
                    ].join("\n\n"),
                ),
        );

        const line = await startSession();
        await line("hello");
        await line("again");
        await line("/exit");

        expect(process.stderr.write).toHaveBeenCalledWith(
            expect.stringContaining("Session ended. 14 tokens used."),
        );
    });

    it("interrupts the active turn and drops queued input on Ctrl+C", async () => {
        prepare(async () => new Response(STREAM_OK));
        let activeSignal: AbortSignal | undefined;
        let activeStarted = false;
        let finishActive: () => void = () => {};
        const fetch = vi.fn(async (_url: string, init: RequestInit) => {
            if (activeStarted) return new Response(STREAM_OK);
            activeStarted = true;
            activeSignal = init.signal ?? undefined;
            return new Promise<Response>((resolve, reject) => {
                finishActive = () => resolve(new Response(STREAM_OK));
                activeSignal?.addEventListener(
                    "abort",
                    () => reject(activeSignal?.reason),
                    { once: true },
                );
            });
        });
        vi.stubGlobal("fetch", fetch);

        const line = await startSession();
        const active = line("first");
        const queued = line("queued");
        h.fakeRl.interrupt();
        finishActive();
        await Promise.all([active, queued]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(activeSignal?.aborted).toBe(true);
        expect(process.exitCode).toBe(130);
        expect(h.state.promptsAfterClose).toBe(0);
    });

    it("emits one compact JSON object per turn in JSON mode", async () => {
        prepare(async () =>
            Response.json({
                choices: [
                    {
                        message: { role: "assistant", content: "hi" },
                        finish_reason: "stop",
                    },
                ],
                model: "test-model",
                usage: { total_tokens: 7 },
            }),
        );
        setOutputMode("json");

        const line = await startSession();
        await line("hello");
        await line("again");
        await line("/exit");

        const output = vi
            .mocked(process.stdout.write)
            .mock.calls.map(([chunk]) => String(chunk))
            .join("");
        const lines = output.trim().split("\n");
        expect(lines).toHaveLength(2);
        expect(lines.map((value) => JSON.parse(value))).toEqual([
            {
                role: "assistant",
                content: "hi",
                model: "test-model",
                tokens: 7,
            },
            {
                role: "assistant",
                content: "hi",
                model: "test-model",
                tokens: 7,
            },
        ]);
    });

    it.each(["human", "json"] as const)(
        "does not retain a failed HTTP 200 completion in %s chat history",
        async (mode) => {
            const failed = {
                choices: [
                    {
                        message: { content: "partial" },
                        delta: {},
                        finish_reason: "error",
                        error: { message: "Provider failed" },
                    },
                ],
            };
            const fetch = prepare(async () =>
                mode === "json"
                    ? Response.json(failed)
                    : new Response(
                          `data: ${JSON.stringify(failed)}\n\ndata: [DONE]\n\n`,
                      ),
            );
            setOutputMode(mode);
            const line = await startSession();
            await line("failed turn");
            expect(process.exitCode).toBe(1);
            expect(process.stderr.write).toHaveBeenCalledWith(
                expect.stringContaining("Provider failed"),
            );
            await line("retry");
            const request = fetch.mock.calls[1] as unknown as [
                string,
                RequestInit,
            ];
            expect(
                JSON.parse(String(request[1].body)).messages,
            ).not.toContainEqual({ role: "assistant", content: "partial" });
            expect(
                JSON.parse(String(request[1].body)).messages,
            ).not.toContainEqual({ role: "user", content: "failed turn" });
            await line("/exit");
            expect(process.exitCode).toBe(1);
        },
    );

    it("ends on /exit without sending it and without prompting a closed interface", async () => {
        const fetch = prepare(async () => Response.json({ ok: true }));

        const line = await startSession();
        expect(h.state.prompts).toBe(1);

        await line("/exit");

        expect(fetch).not.toHaveBeenCalled();
        expect(h.state.promptsAfterClose).toBe(0);
        expect(process.exitCode).toBe(0);
    });

    it("keeps the exit code of a fatal API error instead of crashing after close", async () => {
        const fetch = prepare(async () =>
            Response.json(
                { error: { code: "INSUFFICIENT_BALANCE" } },
                { status: 402 },
            ),
        );

        const line = await startSession();
        await line("hello");

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(h.state.promptsAfterClose).toBe(0);
        expect(process.exitCode).toBe(1);
    });

    it.each(["human", "json"] as const)(
        "reports failed turns on EOF in %s mode",
        async (mode) => {
            prepare(async () =>
                Response.json(
                    { error: { message: "Invalid API key" } },
                    { status: 401 },
                ),
            );
            setOutputMode(mode);
            const line = await startSession();
            await line("hello");
            h.fakeRl.close();
            expect(process.exitCode).toBe(1);
        },
    );

    it("prompts again after a normal turn and still exits cleanly", async () => {
        const fetch = prepare(
            async () =>
                new Response(STREAM_OK, {
                    headers: { "Content-Type": "text/event-stream" },
                }),
        );

        const line = await startSession();
        await line("hello");

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(h.state.prompts).toBe(2);
        expect(h.state.promptsAfterClose).toBe(0);
        expect(process.exitCode).toBeUndefined();

        await line("/exit");

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(process.exitCode).toBe(0);
    });

    it("sends the X-Polli-Client attribution header the other commands set", async () => {
        prepare(
            async () =>
                new Response(STREAM_OK, {
                    headers: { "Content-Type": "text/event-stream" },
                }),
        );

        const line = await startSession();
        await line("hello");

        const headers = vi.mocked(globalThis.fetch).mock.calls[0][1]
            ?.headers as Record<string, string>;
        expect(headers["X-Polli-Client"]).toBe(POLLI_CLIENT);
        await line("/exit");
    });

    it("labels an omitted model as the API default without sending a model", async () => {
        prepare(async () => new Response(STREAM_OK));

        const line = await startSession();
        expect(process.stderr.write).toHaveBeenCalledWith(
            expect.stringContaining("model: API default"),
        );
        expect(createChatCommand().helpInformation()).toContain(
            "Text model (default: API default)",
        );

        await line("hello");
        const body = vi.mocked(fetch).mock.calls[0][1]?.body as string;
        expect(JSON.parse(body)).not.toHaveProperty("model");
        await line("/exit");
    });

    it("includes the preceding assistant reply in a quickly entered follow-up turn", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let turns = 0;
        const fetch = prepare(async () => {
            const content = ++turns === 1 ? "first reply" : "second reply";
            await gate;
            return new Response(
                `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
            );
        });
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-turns-"));
        const path = join(dir, "chat.txt");
        try {
            const line = await startSession(["--save", path]);
            const first = line("first question");
            const second = line("follow-up question");
            // EOF must drain both accepted turns before autosaving.
            h.fakeRl.close();
            release();
            await Promise.all([first, second]);

            expect(fetch).toHaveBeenCalledTimes(2);
            const body = vi.mocked(globalThis.fetch).mock.calls[1][1]
                ?.body as string;
            expect(JSON.parse(body).messages).toEqual([
                { role: "user", content: "first question" },
                { role: "assistant", content: "first reply" },
                { role: "user", content: "follow-up question" },
            ]);
            expect(h.state.promptsAfterClose).toBe(0);
            expect(readFileSync(path, "utf-8")).toBe(
                "You: first question\n\nAI: first reply\n\nYou: follow-up question\n\nAI: second reply",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("stops queued turns when the output pipe closes after stdin ends", async () => {
        const fetch = prepare(async () => new Response(STREAM_OK));
        const line = await startSession();
        // Piped prompts: both lines and EOF arrive before the first reply.
        const first = line("one");
        const second = line("two");
        h.fakeRl.close();
        const epipe = Object.assign(new Error("write EPIPE"), {
            code: "EPIPE",
        });
        process.stdout.emit("error", epipe);

        await first;
        await second;

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(process.exitCode).toBe(0);
    });

    it("aborts an active turn and saves only completed turns when output closes", async () => {
        prepare(async () => new Response(STREAM_OK));
        let activeSignal: AbortSignal | undefined;
        let finishActive = () => {};
        const fetch = vi
            .fn(
                async (_url: string, _init: RequestInit) =>
                    new Response(STREAM_OK),
            )
            .mockImplementationOnce(async () => new Response(STREAM_OK))
            .mockImplementationOnce(async (_url, init) => {
                activeSignal = init.signal ?? undefined;
                return new Promise<Response>((resolve, reject) => {
                    finishActive = () => resolve(new Response(STREAM_OK));
                    activeSignal?.addEventListener(
                        "abort",
                        () => reject(activeSignal?.reason),
                        { once: true },
                    );
                });
            });
        vi.stubGlobal("fetch", fetch);
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-output-"));
        const path = join(dir, "chat.txt");

        try {
            const line = await startSession(["--save", path]);
            await line("completed question");
            const active = line("active question");
            const queued = line("queued question");
            process.stderr.emit(
                "error",
                Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
            );
            // Let the test settle even on the broken path where nothing aborts.
            finishActive();
            await Promise.all([active, queued]);

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(activeSignal?.aborted).toBe(true);
            expect(readFileSync(path, "utf-8")).toBe(
                "You: completed question\n\nAI: hi",
            );
            expect(process.exitCode).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("does not prompt a closed interface when stdin ends mid-turn", async () => {
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const fetch = prepare(async () => {
            await gate;
            return new Response(STREAM_OK, {
                headers: { "Content-Type": "text/event-stream" },
            });
        });

        const line = await startSession();
        const turn = line("hello");
        // EOF closes readline while the request is still in flight.
        h.fakeRl.close();
        release?.();
        await turn;

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(h.state.promptsAfterClose).toBe(0);
        expect(process.exitCode).toBe(0);
    });

    it("only treats /save as a standalone slash command", async () => {
        const fetch = prepare(async () => new Response(STREAM_OK));
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-save-command-"));
        const path = join(dir, "chat.txt");
        try {
            const line = await startSession();
            const prompt = `/save${path}`;
            await line(prompt);
            expect(fetch).toHaveBeenCalledTimes(1);
            const body = vi.mocked(globalThis.fetch).mock.calls[0][1]
                ?.body as string;
            expect(JSON.parse(body).messages).toEqual([
                { role: "user", content: prompt },
            ]);
            expect(existsSync(path)).toBe(false);

            await line(`/save ${path}`);
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(readFileSync(path, "utf-8")).toBe(
                `You: ${prompt}\n\nAI: hi`,
            );
            await line("/exit");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("creates missing parent folders for an interactive /save path", async () => {
        const fetch = prepare(async () => new Response(STREAM_OK));
        const folder = mkdtempSync(join(tmpdir(), "polli-chat-save-nested-"));
        try {
            const path = join(folder, "exports", "today", "chat.txt");
            const line = await startSession();
            await line("hello");
            await line(`/save ${path}`);
            await line("/exit");

            expect(readFileSync(path, "utf-8")).toBe("You: hello\n\nAI: hi");
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it("saves the conversation, without /exit, when /exit meets --save", async () => {
        prepare(
            async () =>
                new Response(STREAM_OK, {
                    headers: { "Content-Type": "text/event-stream" },
                }),
        );
        const path = join(tmpdir(), `polli-chat-${process.pid}.txt`);
        rmSync(path, { force: true });

        const line = await startSession(["--save", path]);
        await line("hello");
        await line("/exit");

        expect(existsSync(path)).toBe(true);
        const transcript = readFileSync(path, "utf-8");
        expect(transcript).toContain("You: hello");
        expect(transcript).toContain("AI: hi");
        expect(transcript).not.toContain("/exit");
        rmSync(path, { force: true });
    });
});

describe("polli gen chat transcript errors", () => {
    it("rejects an unusable --save path before the first billed turn", async () => {
        const fetch = vi.fn();
        prepare(fetch);
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-save-early-"));
        try {
            await expect(startSession(["--save", dir])).rejects.toThrow(
                ExitSignal,
            );

            expect(fetch).not.toHaveBeenCalled();
            expect(process.stderr.write).toHaveBeenCalledWith(
                expect.stringContaining("it is a directory, not a file"),
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("allows retry after a failed /save and reports failed autosave on close", async () => {
        prepare(
            async () =>
                new Response(STREAM_OK, {
                    headers: { "Content-Type": "text/event-stream" },
                }),
        );
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-save-"));
        try {
            const line = await startSession();
            await line("hello");
            await line(`/save ${dir}`);

            expect(process.stderr.write).toHaveBeenCalledWith(
                expect.stringContaining("EISDIR"),
            );
            expect(h.state.closed).toBe(false);
            expect(h.state.prompts).toBe(3);
            expect(process.exitCode).toBeUndefined();

            const path = join(dir, "chat.txt");
            await line(`/save ${path}`);
            expect(readFileSync(path, "utf-8")).toBe("You: hello\n\nAI: hi");
            await line("/exit");
            expect(process.exitCode).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("rejects a --save path whose parent is a file before any turn", async () => {
        const fetch = vi.fn();
        prepare(fetch);
        const dir = mkdtempSync(join(tmpdir(), "polli-chat-save-parent-"));
        try {
            const blocker = join(dir, "chat.txt");
            writeFileSync(blocker, "");

            await expect(
                startSession(["--save", join(blocker, "transcript.txt")]),
            ).rejects.toThrow(ExitSignal);

            expect(fetch).not.toHaveBeenCalled();
            expect(process.stderr.write).toHaveBeenCalledWith(
                expect.stringContaining("Cannot prepare output path"),
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
