import {
    closeSync,
    ftruncateSync,
    mkdtempSync,
    openSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createTranscribeCommand } from "./transcribe.js";

const LIMIT = 50 * 1024 * 1024;
const folders: string[] = [];

function tempFile(name: string, bytes?: number): string {
    const folder = mkdtempSync(join(tmpdir(), "polli-transcribe-test-"));
    folders.push(folder);
    const file = join(folder, name);
    if (bytes === undefined) {
        writeFileSync(file, "");
    } else {
        const fd = openSync(file, "w");
        try {
            ftruncateSync(fd, bytes);
        } finally {
            closeSync(fd);
        }
    }
    return file;
}

function capture() {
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
    return { stdout: () => stdout.join(""), stderr: () => stderr.join("") };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

describe("gen transcribe validation", () => {
    it("rejects an empty file before fetching", async () => {
        setKeyOverride("sk_test");
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const { stderr } = capture();

        await expect(
            createTranscribeCommand().parseAsync([tempFile("empty.mp3")], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);

        expect(fetch).not.toHaveBeenCalled();
        expect(stderr()).toContain("Audio file is empty");
    });

    it("rejects an oversized regular file before reading or fetching", async () => {
        setKeyOverride("sk_test");
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const { stderr } = capture();

        await expect(
            createTranscribeCommand().parseAsync(
                [tempFile("huge.mp3", LIMIT + 1)],
                { from: "user" },
            ),
        ).rejects.toThrow(ExitSignal);

        expect(fetch).not.toHaveBeenCalled();
        expect(stderr()).toContain("Audio file is too large");
    });

    it("accepts a file exactly at the 50 MB limit", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
            Response.json({ text: "ok" }),
        );
        vi.stubGlobal("fetch", fetch);
        const { stdout } = capture();

        await createTranscribeCommand().parseAsync(
            [tempFile("limit.mp3", LIMIT)],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        const form = fetch.mock.calls[0][1].body as FormData;
        expect((form.get("file") as Blob).size).toBe(LIMIT);
        expect(JSON.parse(stdout())).toEqual({ text: "ok" });
    });

    it.each([{}, { text: null }, { text: 42 }, [], null])(
        "rejects a malformed successful response %j",
        async (payload) => {
            setKeyOverride("sk_test");
            setOutputMode("json");
            const fetch = vi.fn(async () => Response.json(payload));
            vi.stubGlobal("fetch", fetch);
            const { stdout, stderr } = capture();

            await expect(
                createTranscribeCommand().parseAsync(
                    [tempFile("clip.mp3", 8)],
                    { from: "user" },
                ),
            ).rejects.toThrow(ExitSignal);

            expect(stdout()).toBe("");
            expect(stderr()).toContain("Invalid transcription response");
        },
    );

    it("accepts a present empty transcript", async () => {
        setKeyOverride("sk_test");
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ text: "" })),
        );
        const { stdout } = capture();

        await createTranscribeCommand().parseAsync(
            [tempFile("silent.mp3", 8)],
            { from: "user" },
        );

        expect(stdout()).toBe("\n");
    });
});
