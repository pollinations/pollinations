import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { requireFile } from "../lib/input-file.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { agentsCommand } from "./agents.js";
import { createChatCommand } from "./gen/chat.js";
import { createGenCommand } from "./gen/index.js";
import { createIsolateCommand } from "./gen/isolate.js";
import { createStemsCommand } from "./gen/stems.js";
import { createTextCommand } from "./gen/text.js";
import { createTranscribeCommand } from "./gen/transcribe.js";
import { createVoiceChangeCommand } from "./gen/voice-change.js";
import { keysCommand } from "./keys.js";
import { modelsCommand } from "./models.js";
import { uploadCommand } from "./upload.js";

const originalStdinTTY = process.stdin.isTTY;

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
});

function prepare() {
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
    });
    setKeyOverride("sk_test");
    setOutputMode("json");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({
            choices: [{ message: { content: "ok" } }],
            model: "test",
        }),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

describe("CLI argument validation", () => {
    it("prints an invalid key budget only once", async () => {
        const fetch = prepare();
        await expect(
            keysCommand.parseAsync(
                ["create", "--name", "test", "--budget", "-1"],
                { from: "user" },
            ),
        ).rejects.toThrow(ExitSignal);
        expect(vi.mocked(process.stderr.write).mock.calls).toEqual([
            [expect.stringContaining("--budget must be a non-negative number")],
        ]);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("prints an invalid agent option only once", async () => {
        const fetch = prepare();
        await expect(
            agentsCommand.parseAsync(
                [
                    "create",
                    "--config",
                    "unused.json",
                    "--visibility",
                    "invalid",
                ],
                { from: "user" },
            ),
        ).rejects.toThrow(ExitSignal);
        expect(vi.mocked(process.stderr.write).mock.calls).toEqual([
            [
                expect.stringContaining(
                    "--visibility must be 'private', 'unlisted', or 'public'",
                ),
            ],
        ]);
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each(["bogus", "Text", ""])(
        "rejects unknown model type %j before fetching",
        async (type) => {
            const fetch = prepare();
            await expect(
                modelsCommand
                    .exitOverride()
                    .parseAsync(["--type", type], { from: "user" }),
            ).rejects.toMatchObject({ code: "commander.invalidArgument" });
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("rejects an unknown model type in stats mode too", async () => {
        const fetch = prepare();
        await expect(
            modelsCommand
                .exitOverride()
                .parseAsync(["--stats", "--type", "bogus"], { from: "user" }),
        ).rejects.toMatchObject({ code: "commander.invalidArgument" });
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        ["--temperature", "abc"],
        ["--temperature", "-99"],
        ["--max-tokens", "1.5"],
        ["--top-p", "Infinity"],
        ["--frequency-penalty", "abc"],
        ["--presence-penalty", "3"],
        ["--seed", "1.2"],
    ])("rejects invalid text %s %s before fetching", async (flag, value) => {
        const fetch = prepare();
        await expect(
            createTextCommand().parseAsync(["hi", flag, value], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("rejects a local image path before fetching", async () => {
        const fetch = prepare();
        await expect(
            createTextCommand().parseAsync(["hi", "--image", "./photo.jpg"], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("rejects invalid chat numbers before starting a session", async () => {
        const fetch = prepare();
        await expect(
            createChatCommand().parseAsync(["--temperature", "abc"], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
    });

    // Windows has no path that statSync reports as a device.
    it.skipIf(process.platform === "win32")(
        "lets pipes and devices such as /dev/stdin through",
        () => {
            expect(requireFile("/dev/null")).toBe(0);
        },
    );

    describe.each([
        ["upload", () => uploadCommand],
        ["gen transcribe", createTranscribeCommand],
        ["gen audio-isolate", createIsolateCommand],
        ["gen audio-voice-change", createVoiceChangeCommand],
        ["gen audio-stems", createStemsCommand],
    ])("%s input path", (_name, command) => {
        it("rejects a directory as one CLI error before reading or fetching", async () => {
            const folder = mkdtempSync(join(tmpdir(), "polli-input-dir-"));
            try {
                const fetch = prepare();
                await expect(
                    command().parseAsync([folder], { from: "user" }),
                ).rejects.toThrow(ExitSignal);
                expect(vi.mocked(process.stderr.write).mock.calls).toEqual([
                    [expect.stringContaining(`Not a file: ${folder}`)],
                ]);
                expect(fetch).not.toHaveBeenCalled();
            } finally {
                rmSync(folder, { recursive: true });
            }
        });

        it("rejects a missing path as one CLI error before fetching", async () => {
            const fetch = prepare();
            await expect(
                command().parseAsync(["nope.mp3"], { from: "user" }),
            ).rejects.toThrow(ExitSignal);
            expect(vi.mocked(process.stderr.write).mock.calls).toEqual([
                [expect.stringContaining("File not found: nope.mp3")],
            ]);
            expect(fetch).not.toHaveBeenCalled();
        });
    });

    it.each(["isolate", "voice-change"])(
        "keeps gen %s as an alias",
        async (name) => {
            const fetch = prepare();
            await expect(
                createGenCommand().parseAsync([name, "nope.mp3"], {
                    from: "user",
                }),
            ).rejects.toThrow(ExitSignal);
            expect(vi.mocked(process.stderr.write).mock.calls).toEqual([
                [expect.stringContaining("File not found: nope.mp3")],
            ]);
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("sends valid numeric options and an HTTP image URL", async () => {
        const fetch = prepare();
        await createTextCommand().parseAsync(
            [
                "hi",
                "--no-stream",
                "--temperature",
                "0.5",
                "--seed",
                "-1",
                "--image",
                "https://example.com/image.png",
            ],
            { from: "user" },
        );
        const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
        expect(body.temperature).toBe(0.5);
        expect(body.seed).toBe(-1);
        expect(body.messages[0].content[1].image_url.url).toBe(
            "https://example.com/image.png",
        );
    });
});
