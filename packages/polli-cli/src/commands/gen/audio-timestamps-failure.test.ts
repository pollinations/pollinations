import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createAudioCommand } from "./audio.js";

const originalCwd = process.cwd();

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.chdir(originalCwd);
});

describe("gen audio timestamps failure", () => {
    it("keeps the saved audio when the sidecar cannot be written", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-audio-sidecar-"));
        try {
            process.chdir(folder);
            setKeyOverride("sk_test");
            setOutputMode("json");
            const stderr: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            vi.spyOn(process.stderr, "write").mockImplementation((value) => {
                stderr.push(String(value));
                return true;
            });
            const fetchMock = vi.fn(async () => {
                // The sidecar path becomes a directory after preflight.
                mkdirSync("speech.mp3.json");
                return Response.json({
                    audio_base64: Buffer.from([1, 2, 3]).toString("base64"),
                    alignment: { characters: ["h", "i"] },
                    normalized_alignment: null,
                });
            });
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                createAudioCommand().parseAsync(["hi", "--timestamps"], {
                    from: "user",
                }),
            ).rejects.toThrow(ExitSignal);

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect([...readFileSync("speech.mp3")]).toEqual([1, 2, 3]);
            expect(stderr.join("")).toContain("speech.mp3");
            expect(stderr.join("")).toContain("speech.mp3.json");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true, force: true });
        }
    });
});
