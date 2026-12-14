import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createTranscribeCommand } from "./transcribe.js";

const folders: string[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    for (const folder of folders.splice(0))
        rmSync(folder, { recursive: true, force: true });
});

function prepare(body: unknown, mode: "human" | "json") {
    const folder = mkdtempSync(join(tmpdir(), "polli-transcribe-"));
    folders.push(folder);
    const audio = join(folder, "test.wav");
    writeFileSync(audio, "dummy");
    setKeyOverride("sk_test");
    setOutputMode(mode);
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body)),
    );
    const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
    return {
        stdout,
        stderr,
        run: () =>
            createTranscribeCommand().parseAsync([audio], { from: "user" }),
    };
}

it.each([
    ["human", {}],
    ["json", { text: null }],
] as const)(
    "rejects invalid transcript data in %s mode without printing audio text",
    async (mode, data) => {
        const { stdout, stderr, run } = prepare(data, mode);

        await expect(run()).rejects.toThrow("exit 1");
        expect(stdout).not.toHaveBeenCalled();
        expect(stderr.mock.calls.flat().join("")).toContain(
            'Transcription response is missing a string "text" field',
        );
    },
);

it("accepts empty text for silence and keeps additional response fields", async () => {
    const data = { text: "", segments: [] };
    const { stdout, run } = prepare(data, "json");
    await run();
    expect(JSON.parse(stdout.mock.calls.flat().join(""))).toEqual(data);
});
