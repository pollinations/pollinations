import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    wrapAudioResponse,
    wrapImageResponse,
    wrapVideoResponse,
} from "./extras.js";

function makeBytes(size: number, fill: number): ArrayBuffer {
    const view = new Uint8Array(size);
    view.fill(fill);
    return view.buffer;
}

describe("saveToFile", () => {
    const dirs: string[] = [];

    async function makeTempDir(): Promise<string> {
        const dir = await fs.mkdtemp(join(tmpdir(), "polli-save-"));
        dirs.push(dir);
        return dir;
    }

    afterEach(async () => {
        vi.restoreAllMocks();
        await Promise.all(
            dirs
                .splice(0)
                .map((dir) => fs.rm(dir, { recursive: true, force: true })),
        );
    });

    it("saves image, video, and audio buffers without leaving staging files", async () => {
        const dir = await makeTempDir();
        const cases = [
            {
                name: "out.png",
                wrap: wrapImageResponse({
                    buffer: makeBytes(64, 0x41),
                    contentType: "image/png",
                    url: "https://example.com/out.png",
                }),
                fill: 0x41,
            },
            {
                name: "out.mp4",
                wrap: wrapVideoResponse({
                    buffer: makeBytes(64, 0x42),
                    contentType: "video/mp4",
                }),
                fill: 0x42,
            },
            {
                name: "out.mp3",
                wrap: wrapAudioResponse({
                    buffer: makeBytes(64, 0x43),
                    contentType: "audio/mpeg",
                }),
                fill: 0x43,
            },
        ];

        for (const item of cases) {
            const dest = join(dir, item.name);
            await item.wrap.saveToFile(dest);
            const written = await fs.readFile(dest);
            expect(written).toEqual(Buffer.alloc(64, item.fill));
        }

        expect((await fs.readdir(dir)).sort()).toEqual([
            "out.mp3",
            "out.mp4",
            "out.png",
        ]);
    });

    it("does not leave a partial file or staging file on write failure", async () => {
        const dir = await makeTempDir();
        const dest = join(dir, "partial.png");
        const origWriteFile = fs.writeFile.bind(fs);

        vi.spyOn(fs, "writeFile").mockImplementation(
            async (target, _data, opts) => {
                await origWriteFile(target, Buffer.alloc(16, 0xaa), opts);
                const err = Object.assign(new Error("EFBIG: file too large"), {
                    code: "EFBIG",
                });
                throw err;
            },
        );

        const wrapped = wrapImageResponse({
            buffer: makeBytes(128, 0x55),
            contentType: "image/png",
            url: "https://example.com/partial.png",
        });

        await expect(wrapped.saveToFile(dest)).rejects.toThrow("EFBIG");
        await expect(fs.lstat(dest)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readdir(dir)).toEqual([]);
    });

    it("retains preexisting file contents when write fails", async () => {
        const dir = await makeTempDir();
        const dest = join(dir, "existing.png");
        const existing = Buffer.from("existing-complete-result");
        await fs.writeFile(dest, existing);

        const origWriteFile = fs.writeFile.bind(fs);
        vi.spyOn(fs, "writeFile").mockImplementation(
            async (target, _data, opts) => {
                await origWriteFile(target, Buffer.alloc(8, 0x00), opts);
                throw Object.assign(
                    new Error("ENOSPC: no space left on device"),
                    {
                        code: "ENOSPC",
                    },
                );
            },
        );

        const wrapped = wrapVideoResponse({
            buffer: makeBytes(128, 0x77),
            contentType: "video/mp4",
        });

        await expect(wrapped.saveToFile(dest)).rejects.toThrow("ENOSPC");
        expect(await fs.readFile(dest)).toEqual(existing);
        expect(await fs.readdir(dir)).toEqual(["existing.png"]);
    });

    it("refuses to overwrite a read-only destination file", async () => {
        const dir = await makeTempDir();
        const dest = join(dir, "readonly.png");
        const existing = Buffer.from("keep-me");
        await fs.writeFile(dest, existing);
        await fs.chmod(dest, 0o444);

        const wrapped = wrapAudioResponse({
            buffer: makeBytes(32, 0x99),
            contentType: "audio/mpeg",
        });

        try {
            await expect(wrapped.saveToFile(dest)).rejects.toThrow();
            expect(await fs.readFile(dest)).toEqual(existing);
            expect(await fs.readdir(dir)).toEqual(["readonly.png"]);
        } finally {
            await fs.chmod(dest, 0o644);
        }
    });

    it("handles concurrent saves to the same destination without torn output", async () => {
        const dir = await makeTempDir();
        const dest = join(dir, "concurrent.bin");

        const payloads = Array.from({ length: 8 }, (_, index) =>
            Buffer.alloc(4096, 0x10 + index),
        );

        await Promise.all(
            payloads.map((buf) =>
                wrapImageResponse({
                    buffer: buf.buffer.slice(
                        buf.byteOffset,
                        buf.byteOffset + buf.byteLength,
                    ),
                    contentType: "image/png",
                    url: "https://example.com/concurrent.bin",
                }).saveToFile(dest),
            ),
        );

        const finalBytes = await fs.readFile(dest);
        expect(payloads.some((buf) => finalBytes.equals(buf))).toBe(true);
        expect(await fs.readdir(dir)).toEqual(["concurrent.bin"]);
    });
});
