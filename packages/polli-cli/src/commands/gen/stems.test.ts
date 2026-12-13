import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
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

// Build a ZIP with one deflated entry from `data`. Random bytes barely
// compress, so the deflated stream is larger than the source; that is the case
// where reading the uncompressed size instead of the compressed one fails.
function zipWithDeflatedEntry(name: string, data: Buffer): Buffer {
    const compressed = deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(compressed.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);

    const localPart = Buffer.concat([local, nameBuf, compressed]);
    const centralPart = Buffer.concat([central, nameBuf]);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(centralPart.length, 12);
    end.writeUInt32LE(localPart.length, 16);
    return Buffer.concat([localPart, centralPart, end]);
}

// Deterministic high-entropy bytes. Deflate cannot shrink them, so the
// compressed stream ends up longer than the source.
function lcgBytes(length: number, seed = 12345): Buffer {
    const out = Buffer.alloc(length);
    let state = seed >>> 0;
    for (let index = 0; index < length; index += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[index] = state >>> 24;
    }
    return out;
}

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

    it("reads the compressed length, not the uncompressed one", async () => {
        // Audio does not compress, so a stem's deflated stream is longer than
        // its raw bytes. Slicing the uncompressed size truncates the stream and
        // inflate fails with "unexpected end of file".
        const folder = mkdtempSync(join(tmpdir(), "polli-stems-inflate-"));
        try {
            process.chdir(folder);
            writeFileSync("song.mp3", "source audio");
            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            const stem = lcgBytes(2048);
            const archive = zipWithDeflatedEntry("vocals.mp3", stem);
            vi.stubGlobal(
                "fetch",
                async () => new Response(new Uint8Array(archive)),
            );

            await createStemsCommand().parseAsync(["song.mp3"], {
                from: "user",
            });

            expect(readFileSync("song-stems/vocals.mp3")).toEqual(stem);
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
});
