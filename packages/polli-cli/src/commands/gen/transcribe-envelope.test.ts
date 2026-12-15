import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createTranscribeCommand } from "./transcribe.js";

const originalExitCode = process.exitCode;
let folder = "";
let file = "";

beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "polli-transcribe-"));
    file = join(folder, "clip.mp3");
    writeFileSync(file, "audio");
});

afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.exitCode = originalExitCode;
});

function runTranscribe(payload: unknown, mode: "human" | "json") {
    setKeyOverride("sk_test");
    setOutputMode(mode);
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        stdout.push(String(value));
        return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((value) => {
        stderr.push(String(value));
        return true;
    });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(payload)));
    const result = createTranscribeCommand().parseAsync([file], {
        from: "user",
    });
    return { result, stdout, stderr };
}

describe("transcribe response envelope", () => {
    it.each([
        ["human", {}],
        ["json", { text: null }],
        ["human", null],
    ] as const)(
        "rejects a response without a string text in %s mode: %j",
        async (mode, payload) => {
            const { result, stdout, stderr } = runTranscribe(payload, mode);
            await expect(result).rejects.toThrow(ExitSignal);
            expect(stdout.join("")).toBe("");
            expect(stderr.join("")).toContain("Malformed transcription");
        },
    );

    it.each([
        ["silent", ""],
        ["hello", "hello"],
    ])("prints a valid transcript %j in human mode", async (_name, text) => {
        const { result, stdout } = runTranscribe({ text }, "human");
        await expect(result).resolves.toBeDefined();
        expect(stdout.join("")).toBe(`${text}\n`);
    });
});
