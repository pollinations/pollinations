import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createAudioCommand } from "./audio.js";

const originalStdinTTY = process.stdin.isTTY;
const originalCwd = process.cwd();

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
    process.chdir(originalCwd);
});

describe("gen audio output", () => {
    it("rejects a directory at the timestamps sidecar before fetching", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            mkdirSync("speech.mp3.json");
            setKeyOverride("sk_test");
            const fetchMock = vi.fn(async () =>
                Response.json({
                    audio_base64: "AQID",
                    alignment: null,
                    normalized_alignment: null,
                }),
            );
            vi.stubGlobal("fetch", fetchMock);
            vi.spyOn(process.stderr, "write").mockImplementation(() => true);
            await expect(
                createAudioCommand().parseAsync(["hi", "--timestamps"], {
                    from: "user",
                }),
            ).rejects.toThrow(ExitSignal);
            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("names Gemini TTS default WAV output with a wav extension", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            setKeyOverride("sk_test");
            setOutputMode("json");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(String(value));
                return true;
            });
            // Gemini TTS defaults to WAV when response_format is omitted.
            vi.stubGlobal(
                "fetch",
                async () =>
                    new Response(
                        Buffer.from("RIFF\u0000\u0000\u0000\u0000WAVE"),
                        {
                            headers: { "Content-Type": "audio/wav" },
                        },
                    ),
            );

            await createAudioCommand().parseAsync(
                ["Hello", "--model", "google/gemini-3.8-flash-tts"],
                { from: "user" },
            );

            const meta = JSON.parse(output.join(""));
            expect(meta.path).toBe("speech.wav");
            expect(readFileSync("speech.wav").subarray(0, 4).toString()).toBe(
                "RIFF",
            );
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it.each(["mp3", "opus", "aac", "flac", "wav"])(
        "uses the requested %s format for the default filename",
        async (format) => {
            const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
            try {
                process.chdir(folder);
                Object.defineProperty(process.stdin, "isTTY", {
                    configurable: true,
                    value: true,
                });
                setKeyOverride("sk_test");
                setOutputMode("json");
                const output: string[] = [];
                vi.spyOn(process.stdout, "write").mockImplementation(
                    (value) => {
                        output.push(String(value));
                        return true;
                    },
                );
                vi.stubGlobal(
                    "fetch",
                    async (_url: string, _init: RequestInit) =>
                        new Response(new Uint8Array([1, 2, 3])),
                );

                await createAudioCommand().parseAsync(
                    ["hi", "--format", format],
                    {
                        from: "user",
                    },
                );

                const file = `speech.${format}`;
                expect([...readFileSync(file)]).toEqual([1, 2, 3]);
                expect(JSON.parse(output.join("")).path).toBe(file);
            } finally {
                process.chdir(originalCwd);
                rmSync(folder, { recursive: true });
            }
        },
    );

    it.each([
        [[], null],
        [["--voice", "alloy"], "alloy"],
    ])("sends voice only when --voice is passed (%j)", async (args, voice) => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            Object.defineProperty(process.stdin, "isTTY", {
                configurable: true,
                value: true,
            });
            setKeyOverride("sk_test");
            setOutputMode("json");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(String(value));
                return true;
            });
            let requestUrl = "";
            vi.stubGlobal("fetch", async (url: string) => {
                requestUrl = url;
                return new Response(new Uint8Array([1, 2, 3]));
            });

            await createAudioCommand().parseAsync(["hi", ...args], {
                from: "user",
            });

            expect(new URL(requestUrl).searchParams.get("voice")).toBe(voice);
            expect(JSON.parse(output.join("")).voice).toBe(voice ?? undefined);
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("saves character timings alongside the audio with --timestamps", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            Object.defineProperty(process.stdin, "isTTY", {
                configurable: true,
                value: true,
            });
            setKeyOverride("sk_test");
            setOutputMode("json");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(String(value));
                return true;
            });
            let requestPath: string | undefined;
            let requestBody: Record<string, unknown> | undefined;
            vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
                requestPath = url;
                requestBody = JSON.parse(String(init.body));
                return Response.json({
                    audio_base64: Buffer.from([1, 2, 3]).toString("base64"),
                    alignment: { characters: ["h", "i"] },
                    normalized_alignment: { characters: ["h", "i"] },
                });
            });

            await createAudioCommand().parseAsync(["hi", "--timestamps"], {
                from: "user",
            });

            expect(requestPath).toContain("/v1/audio/speech/with-timestamps");
            expect(requestBody?.input).toBe("hi");
            expect(requestBody).not.toHaveProperty("voice");
            expect([...readFileSync("speech.mp3")]).toEqual([1, 2, 3]);
            const alignment = JSON.parse(
                readFileSync("speech.mp3.json", "utf-8"),
            );
            expect(alignment.alignment.characters).toEqual(["h", "i"]);
            const meta = JSON.parse(output.join(""));
            expect(meta.timestamps).toBe("speech.mp3.json");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it.each([
        ["missing", undefined],
        ["empty", ""],
        ["whitespace-only", " \n\t"],
        ["undecodable", "===="],
    ])(
        "fails without writing files when timestamped audio is %s",
        async (_case, audio_base64) => {
            const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
            try {
                process.chdir(folder);
                setKeyOverride("sk_test");
                setOutputMode("json");
                vi.spyOn(process.stdout, "write").mockImplementation(
                    () => true,
                );
                const stderr: string[] = [];
                vi.spyOn(process.stderr, "write").mockImplementation((str) => {
                    stderr.push(String(str));
                    return true;
                });
                vi.stubGlobal("fetch", async () =>
                    Response.json({
                        audio_base64,
                        alignment: { characters: ["h", "i"] },
                        normalized_alignment: null,
                    }),
                );

                await expect(
                    createAudioCommand().parseAsync(["hi", "--timestamps"], {
                        from: "user",
                    }),
                ).rejects.toThrow(ExitSignal);

                expect(stderr.join("")).toContain("no audio");
                expect(readdirSync(folder)).toEqual([]);
            } finally {
                process.chdir(originalCwd);
                rmSync(folder, { recursive: true });
            }
        },
    );

    it.each(["speech", "speech.json"])(
        "keeps alignment separate from --output %s",
        async (outputPath) => {
            const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
            try {
                process.chdir(folder);
                Object.defineProperty(process.stdin, "isTTY", {
                    configurable: true,
                    value: true,
                });
                setKeyOverride("sk_test");
                setOutputMode("json");
                vi.spyOn(process.stdout, "write").mockImplementation(
                    () => true,
                );
                vi.stubGlobal("fetch", async () =>
                    Response.json({
                        audio_base64: Buffer.from([1, 2, 3]).toString("base64"),
                        alignment: { characters: ["h", "i"] },
                        normalized_alignment: { characters: ["h", "i"] },
                    }),
                );

                await createAudioCommand().parseAsync(
                    ["hi", "--timestamps", "--output", outputPath],
                    { from: "user" },
                );

                expect([...readFileSync(outputPath)]).toEqual([1, 2, 3]);
                const alignment = JSON.parse(
                    readFileSync(`${outputPath}.json`, "utf-8"),
                );
                expect(alignment.alignment.characters).toEqual(["h", "i"]);
            } finally {
                process.chdir(originalCwd);
                rmSync(folder, { recursive: true });
            }
        },
    );
    it("rejects --speed instead of sending a parameter the API ignores", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);

        await expect(
            createAudioCommand()
                .exitOverride()
                .parseAsync(["hi", "--speed", "4"], { from: "user" }),
        ).rejects.toMatchObject({ code: "commander.unknownOption" });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        [["hi", "--timestamps", "--duration", "30"]],
        [["hi", "--timestamps", "--instrumental"]],
        [["hi", "--timestamps", "--duration", "30", "--instrumental"]],
        [["hi", "--timestamps", "--negative-prompt", "vocals"]],
        [["hi", "--timestamps", "--negative-prompt", ""]],
        [["hi", "--timestamps", "--steps", "8"]],
        [["hi", "--timestamps", "--steps", ""]],
        [["hi", "--timestamps", "--instructions", "softly"]],
    ])(
        "rejects --timestamps combined with music options (%j)",
        async (args) => {
            const fetchMock = vi.fn();
            vi.stubGlobal("fetch", fetchMock);
            const stderr: string[] = [];
            vi.spyOn(process.stderr, "write").mockImplementation((str) => {
                stderr.push(String(str));
                return true;
            });

            await expect(
                createAudioCommand().parseAsync(args, { from: "user" }),
            ).rejects.toThrow(ExitSignal);

            expect(fetchMock).not.toHaveBeenCalled();
            expect(stderr.join("")).toContain(
                "--timestamps cannot be combined with --duration, --instrumental, --negative-prompt, --steps or --instructions",
            );
        },
    );

    it("forwards --negative-prompt, --steps and --instructions to the audio request", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            Object.defineProperty(process.stdin, "isTTY", {
                configurable: true,
                value: true,
            });
            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            let requestUrl = "";
            vi.stubGlobal("fetch", async (url: string) => {
                requestUrl = url;
                return new Response(new Uint8Array([1, 2, 3]));
            });

            await createAudioCommand().parseAsync(
                [
                    "lofi rain",
                    "--model",
                    "stability-ai/stable-audio-3",
                    "--negative-prompt",
                    "vocals, drums",
                    "--steps",
                    "8",
                    "--instructions",
                    "speak softly",
                ],
                { from: "user" },
            );

            const params = new URL(requestUrl).searchParams;
            expect(params.get("negative_prompt")).toBe("vocals, drums");
            expect(params.get("steps")).toBe("8");
            expect(params.get("instructions")).toBe("speak softly");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it.each(["0", "101", "-1", "2.5", "many", ""])(
        "rejects --steps %j before fetching",
        async (steps) => {
            const fetchMock = vi.fn();
            vi.stubGlobal("fetch", fetchMock);
            const stderr: string[] = [];
            vi.spyOn(process.stderr, "write").mockImplementation((str) => {
                stderr.push(String(str));
                return true;
            });

            await expect(
                createAudioCommand().parseAsync(
                    ["lofi rain", "--steps", steps],
                    { from: "user" },
                ),
            ).rejects.toThrow(ExitSignal);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(stderr.join("")).toContain(
                "--steps must be an integer between 1 and 100",
            );
        },
    );

    it.each(["3", "9", "50"])(
        "rejects --steps %s for stable-audio-3 (range 4-8) before fetching",
        async (steps) => {
            const fetchMock = vi.fn();
            vi.stubGlobal("fetch", fetchMock);
            const stderr: string[] = [];
            vi.spyOn(process.stderr, "write").mockImplementation((str) => {
                stderr.push(String(str));
                return true;
            });

            await expect(
                createAudioCommand().parseAsync(
                    [
                        "lofi rain",
                        "--model",
                        "stability-ai/stable-audio-3",
                        "--steps",
                        steps,
                    ],
                    { from: "user" },
                ),
            ).rejects.toThrow(ExitSignal);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(stderr.join("")).toContain(
                "--steps must be an integer between 4 and 8",
            );
        },
    );

    it.each([
        ["stability-ai/stable-audio-3-medium", "1"],
        ["stability-ai/stable-audio-3-medium", "100"],
        ["stability-ai/stable-audio-3", "4"],
        ["stability-ai/stable-audio-3", "8"],
        // No --model: 50 is valid for stable-audio-3-medium, so accept.
        [undefined, "50"],
    ])("accepts boundary --steps for model %s: %s", async (model, steps) => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-test-"));
        try {
            process.chdir(folder);
            Object.defineProperty(process.stdin, "isTTY", {
                configurable: true,
                value: true,
            });
            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            let requestUrl = "";
            vi.stubGlobal("fetch", async (url: string) => {
                requestUrl = url;
                return new Response(new Uint8Array([1, 2, 3]));
            });

            await createAudioCommand().parseAsync(
                [
                    "lofi rain",
                    ...(model ? ["--model", model] : []),
                    "--steps",
                    steps,
                ],
                { from: "user" },
            );

            expect(new URL(requestUrl).searchParams.get("steps")).toBe(steps);
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("rejects an invalid --format before fetching", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);

        await expect(
            createAudioCommand()
                .exitOverride()
                .parseAsync(["hi", "--format", "ogg"], { from: "user" }),
        ).rejects.toMatchObject({ code: "commander.invalidArgument" });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects --timestamps combined with --reference-video", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const stderr: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((str) => {
            stderr.push(String(str));
            return true;
        });

        await expect(
            createAudioCommand().parseAsync(
                [
                    "hi",
                    "--timestamps",
                    "--reference-video",
                    "https://example.com/clip.mp4",
                ],
                { from: "user" },
            ),
        ).rejects.toThrow(ExitSignal);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(stderr.join("")).toContain(
            "--timestamps cannot be combined with --reference-video",
        );
    });

    it("sends --safe and --reference-video", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-safe-"));
        try {
            process.chdir(folder);
            setKeyOverride("sk_test");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            const requests: string[] = [];
            vi.stubGlobal("fetch", async (url: string) => {
                requests.push(url);
                return new Response(new Uint8Array([1]));
            });
            const video = "https://example.com/clip.mp4";
            await createAudioCommand().parseAsync(
                ["steps", "--safe", "--reference-video", video],
                { from: "user" },
            );
            const query = new URLSearchParams(requests[0].split("?")[1]);
            expect(query.get("safe")).toBe("true");
            expect(query.get("reference_video")).toBe(video);
            expect(query.get("steps")).toBeNull();
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });
});
