import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createStemsCommand } from "./stems.js";

const originalCwd = process.cwd();

// Python zipfile: a "stems/" folder entry, a deflated stems/vocals.mp3 and a
// stored instrumental.mp3.
const ZIP = Buffer.from(
    "UEsDBBQAAAAAANqJil0AAAAAAAAAAAAAAAAGAAAAc3RlbXMvUEsDBBQAAAAIAAAAIQDzekOTDAAAAIwAAAAQAAAAc3RlbXMvdm9jYWxzLm1wMyvLT07MKVYoGwwUAFBLAwQUAAAAAADaiYpdezvDeQwAAAAMAAAAEAAAAGluc3RydW1lbnRhbC5tcDNpbnN0cnVtZW50YWxQSwECFAMUAAAAAADaiYpdAAAAAAAAAAAAAAAABgAAAAAAAAAAABAA/UEAAAAAc3RlbXMvUEsBAhQDFAAAAAgAAAAhAPN6Q5MMAAAAjAAAABAAAAAAAAAAAAAAAIABJAAAAHN0ZW1zL3ZvY2Fscy5tcDNQSwECFAMUAAAAAADaiYpdezvDeQwAAAAMAAAAEAAAAAAAAAAAAAAAgAFeAAAAaW5zdHJ1bWVudGFsLm1wM1BLBQYAAAAAAwADALAAAACYAAAAAAA=",
    "base64",
);

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.chdir(originalCwd);
});

describe("gen audio-stems", () => {
    it("uploads the song and unzips the stems next to it", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-stems-test-"));
        try {
            process.chdir(folder);
            writeFileSync("song.wav", "source audio");
            setKeyOverride("sk_test");
            setOutputMode("json");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(String(value));
                return true;
            });
            let request: { url: string; body: FormData } | undefined;
            vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
                request = { url, body: init.body as FormData };
                return new Response(ZIP);
            });

            await createStemsCommand().parseAsync(["song.wav"], {
                from: "user",
            });

            expect(request?.url).toContain("/alpha/audio/stem-separation");
            const file = request?.body.get("file") as Blob;
            expect(file.size).toBe("source audio".length);
            expect(request?.body.get("stem_variation_id")).toBe("two_stems_v1");
            const meta = JSON.parse(output.join(""));
            expect(meta.files).toEqual([
                join("song-stems", "vocals.mp3"),
                join("song-stems", "instrumental.mp3"),
            ]);
            expect(readFileSync(meta.files[0], "utf8")).toBe(
                "vocals ".repeat(20),
            );
            expect(readFileSync(meta.files[1], "utf8")).toBe("instrumental");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("asks for six stems and writes them to --output", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-stems-six-"));
        try {
            process.chdir(folder);
            writeFileSync("song.mp3", "source audio");
            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            let body: FormData | undefined;
            vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
                body = init.body as FormData;
                return new Response(ZIP);
            });

            await createStemsCommand().parseAsync(
                [
                    "song.mp3",
                    "--stems",
                    "6",
                    "--model",
                    "elevenlabs/stem-separation",
                    "--output",
                    "out/parts",
                ],
                { from: "user" },
            );

            expect(body?.get("stem_variation_id")).toBe("six_stems_v1");
            expect(body?.get("model")).toBe("elevenlabs/stem-separation");
            expect(readFileSync("out/parts/instrumental.mp3", "utf8")).toBe(
                "instrumental",
            );
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("rejects an --output that is a file before the paid request", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-stems-bad-out-"));
        try {
            process.chdir(folder);
            writeFileSync("song.mp3", "source audio");
            writeFileSync("taken", "");
            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stderr, "write").mockImplementation(() => true);
            const fetch = vi.fn();
            vi.stubGlobal("fetch", fetch);

            await expect(
                createStemsCommand().parseAsync(
                    ["song.mp3", "--output", "taken"],
                    { from: "user" },
                ),
            ).rejects.toThrow(ExitSignal);

            expect(fetch).not.toHaveBeenCalled();
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("fails cleanly on a truncated ZIP instead of throwing RangeError", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-stems-bad-zip-"));
        try {
            process.chdir(folder);
            writeFileSync("song.mp3", "source audio");
            setKeyOverride("sk_test");
            setOutputMode("json");
            const errors: string[] = [];
            vi.spyOn(process.stderr, "write").mockImplementation((value) => {
                errors.push(String(value));
                return true;
            });
            vi.stubGlobal(
                "fetch",
                async () => new Response(Buffer.from([0x50, 0x4b, 0x05, 0x06])),
            );

            await expect(
                createStemsCommand().parseAsync(["song.mp3"], { from: "user" }),
            ).rejects.toThrow(ExitSignal);

            expect(errors.join("")).toContain(
                "Stem separation did not return a valid ZIP file",
            );
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });
});
