import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Command, Option } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import { mimeTypeFor } from "../../lib/mime.js";
import { fail, getOutputMode, printInfo, printMeta } from "../../lib/output.js";

const VARIATIONS = { 2: "two_stems_v1", 6: "six_stems_v1" } as const;

// The stems arrive as a ZIP. Read its central directory with zlib instead of
// adding a zip dependency; entries are either stored (0) or deflated (8).
function unzip(zip: Buffer): { name: string; data: Buffer }[] {
    const badZip = () =>
        fail("Stem separation did not return a valid ZIP file");
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > zip.length) return badZip();
    let entry = zip.readUInt32LE(end + 16);
    const files: { name: string; data: Buffer }[] = [];
    for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
        if (entry + 46 > zip.length || zip.readUInt32LE(entry) !== 0x02014b50)
            return badZip();
        const method = zip.readUInt16LE(entry + 10);
        const size = zip.readUInt32LE(entry + 20);
        const nameEnd = entry + 46 + zip.readUInt16LE(entry + 28);
        if (nameEnd + 4 > zip.length) return badZip();
        const name = zip.toString("utf8", entry + 46, nameEnd);
        const local = zip.readUInt32LE(entry + 42);
        if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50)
            return badZip();
        const start =
            local +
            30 +
            zip.readUInt16LE(local + 26) +
            zip.readUInt16LE(local + 28);
        if (start + size > zip.length) return badZip();
        const raw = zip.subarray(start, start + size);
        if (method !== 0 && method !== 8)
            fail(`Unsupported compression in stem ZIP entry ${name}`);
        // Normalize Windows separators too so POSIX basename strips traversal paths.
        const normalized = name.replace(/\\/g, "/");
        const safeName = basename(normalized);
        if (
            !normalized.endsWith("/") &&
            safeName &&
            safeName !== "." &&
            safeName !== ".."
        )
            files.push({
                name: safeName,
                data: method === 8 ? inflateRawSync(raw) : raw,
            });
        entry =
            nameEnd +
            zip.readUInt16LE(entry + 30) +
            zip.readUInt16LE(entry + 32);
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
