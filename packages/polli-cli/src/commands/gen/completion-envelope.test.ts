import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createChatCommand } from "./chat.js";
import { createTextCommand } from "./text.js";

// readline double so the interactive chat command can be driven line by line.
const h = vi.hoisted(() => {
    const state = {
        lineHandler: undefined as
            | ((line: string) => Promise<void> | void)
            | undefined,
    };
    const fakeRl = {
        prompt() {},
        close() {},
        on(event: string, handler: (line: string) => Promise<void> | void) {
            if (event === "line") state.lineHandler = handler;
            return fakeRl;
        },
    };
    return { state, fakeRl };
});

vi.mock("node:readline", () => ({ createInterface: () => h.fakeRl }));

const originalExitCode = process.exitCode;
const originalStdoutTTY = process.stdout.isTTY;
const originalStdinTTY = process.stdin.isTTY;

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.exitCode = originalExitCode;
    Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: originalStdoutTTY,
    });
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
});

describe("buffered completion envelope", () => {
    it("keeps an existing text file when choices or the message are missing", async () => {
        Object.defineProperty(process.stdout, "isTTY", {
            configurable: true,
            value: false,
        });
        Object.defineProperty(process.stdin, "isTTY", {
            configurable: true,
            value: true,
        });
        setKeyOverride("sk_test");
        setOutputMode("json");
        vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        const errors: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            errors.push(String(value));
            return true;
        });
        const folder = mkdtempSync(join(tmpdir(), "polli-text-envelope-"));
        try {
            for (const payload of [{ choices: [] }, { choices: [{}] }, {}]) {
                const file = join(folder, "reply.txt");
                writeFileSync(file, "previous answer");
                vi.stubGlobal("fetch", async () => Response.json(payload));
                await expect(
                    createTextCommand().parseAsync(["hi", "--output", file], {
                        from: "user",
                    }),
                ).rejects.toThrow(ExitSignal);
                expect(readFileSync(file, "utf8")).toBe("previous answer");
            }
            expect(errors.join("")).toContain("Malformed completion response");
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    it("does not record an empty assistant turn for a malformed JSON chat reply", async () => {
        Object.defineProperty(process.stdout, "isTTY", {
            configurable: true,
            value: false,
        });
        setKeyOverride("sk_test");
        setOutputMode("json");
        vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const requests: { messages: { role: string; content: string }[] }[] =
            [];
        vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
            requests.push(JSON.parse(String(init.body)));
            return Response.json({ choices: [{}] });
        });
        await createChatCommand().parseAsync([], { from: "user" });
        const line = h.state.lineHandler;
        if (!line) throw new Error("chat never registered a line handler");

        await line("first");
        expect(process.exitCode).toBe(1);
        await line("second");

        expect(requests[1]?.messages).not.toContainEqual({
            role: "assistant",
            content: "",
        });
        expect(requests[1]?.messages).toEqual([
            { role: "user", content: "second" },
        ]);
    });
});
