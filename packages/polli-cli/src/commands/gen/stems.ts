import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Command, Option } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import { mimeTypeFor } from "../../lib/mime.js";
import { fail, getOutputMode, printInfo, printMeta } from "../../lib/output.js";

const VARIATIONS = { 2: "two_stems_v1", 6: "six_stems_v1" } as const;

const MAX_ZIP_ENTRIES = 64;
const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 250 * 1024 * 1024;

function safeEntryFilename(rawName: string): string | null {
    const parts = rawName.split(/[/\\]/).filter(Boolean);
    const leaf = parts.at(-1) ?? "";
    if (!leaf || leaf === "." || leaf === "..") return null;
    return basename(leaf);
}

// The stems arrive as a ZIP. Read its central directory with zlib instead of
// adding a zip dependency; entries are either stored (0) or deflated (8).
export function unzip(
    zip: Buffer,
    limits: {
        maxEntries?: number;
        maxEntryBytes?: number;
        maxTotalBytes?: number;
    } = {},
): { name: string; data: Buffer }[] {
    const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;
    const maxEntryBytes = limits.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
    const maxTotalBytes = limits.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > zip.length)
        fail("Stem separation did not return a valid ZIP file");
    const entryCount = zip.readUInt16LE(end + 10);
    if (entryCount > maxEntries)
        fail(`Stem ZIP exceeds maximum entry count (${maxEntries})`);
    let entry = zip.readUInt32LE(end + 16);
    let totalBytes = 0;
    const files: { name: string; data: Buffer }[] = [];
    for (let i = entryCount; i > 0; i--) {
        if (entry < 0 || entry + 46 > zip.length)
            fail("Malformed stem ZIP central directory");
        const method = zip.readUInt16LE(entry + 10);
        const size = zip.readUInt32LE(entry + 20);
        const nameLen = zip.readUInt16LE(entry + 28);
        const extraLen = zip.readUInt16LE(entry + 30);
        const commentLen = zip.readUInt16LE(entry + 32);
        const nameEnd = entry + 46 + nameLen;
        const nextEntry = nameEnd + extraLen + commentLen;
        if (
            nameEnd > zip.length ||
            nextEntry > zip.length ||
            nextEntry <= entry
        )
            fail("Malformed stem ZIP entry header");
        const name = zip.toString("utf8", entry + 46, nameEnd);
        const local = zip.readUInt32LE(entry + 42);
        if (local < 0 || local + 30 > zip.length)
            fail("Malformed stem ZIP local header offset");
        const start =
            local +
            30 +
            zip.readUInt16LE(local + 26) +
            zip.readUInt16LE(local + 28);
        if (start < 0 || start + size > zip.length)
            fail("Malformed stem ZIP entry payload bounds");
        const raw = zip.subarray(start, start + size);
        if (method !== 0 && method !== 8)
            fail(`Unsupported compression in stem ZIP entry ${name}`);
        if (!name.endsWith("/") && !name.endsWith("\\")) {
            const safeName = safeEntryFilename(name);
            if (!safeName) fail(`Unsafe stem ZIP entry filename: ${name}`);
            let data: Buffer;
            if (method === 8) {
                try {
                    data = inflateRawSync(raw, {
                        maxOutputLength: maxEntryBytes,
                    });
                } catch {
                    fail(
                        `Stem ZIP entry ${safeName} exceeded max decompressed size`,
                    );
                }
            } else {
                if (raw.byteLength > maxEntryBytes)
                    fail(
                        `Stem ZIP entry ${safeName} exceeded max size (${maxEntryBytes} bytes)`,
                    );
                data = raw;
            }
            totalBytes += data.byteLength;
            if (totalBytes > maxTotalBytes)
                fail(`Stem ZIP exceeded total decompressed size limit`);
            files.push({ name: safeName, data });
        }
        entry = nextEntry;
    }
    return files;
}

export function createStemsCommand() {
    return new Command("audio-stems")
        .description(
            "Split a local audio file into stems (vocals + instrumental, or six)",
        )
        .argument("<file>", "Source audio file path")
        .addOption(
            new Option(
                "--stems <count>",
                "2 = vocals and instrumental; 6 = vocals, drums, bass, guitar, piano, other",
            )
                .choices(["2", "6"])
                .default("2"),
        )
        .option("--model <model>", "Stem-separation model")
        .option(
            "--output <dir>",
            "Folder for the stems (default: <file>-stems)",
        )
        .action(async (file, opts) => {
            const isHuman = getOutputMode() === "human";
            const dir =
                opts.output ??
                join(dirname(file), `${basename(file, extname(file))}-stems`);

            requireFile(file);

            const formData = new FormData();
            formData.append(
                "file",
                new Blob([readFileSync(file)], { type: mimeTypeFor(file) }),
                basename(file),
            );
            formData.append(
                "stem_variation_id",
                VARIATIONS[opts.stems as keyof typeof VARIATIONS],
            );
            if (opts.model) formData.append("model", opts.model);

            // Before the paid request, so a bad --output folder costs nothing.
            try {
                mkdirSync(dir, { recursive: true });
            } catch (error) {
                fail(`Cannot write stems to ${dir}`, error);
            }
            if (isHuman) printInfo("Separating stems...");

            try {
                const res = await fetchGen("/alpha/audio/stem-separation", {
                    method: "POST",
                    body: formData,
                });
                const files = unzip(Buffer.from(await res.arrayBuffer())).map(
                    ({ name, data }) => {
                        const path = join(dir, name);
                        writeFileSync(path, data);
                        return path;
                    },
                );
                printMeta({
                    path: dir,
                    files,
                    model: opts.model ?? "elevenlabs/stem-separation",
                });
            } catch (error) {
                exitWithError(error);
            }
        });
}
