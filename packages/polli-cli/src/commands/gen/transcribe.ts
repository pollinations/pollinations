import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import { mimeTypeFor } from "../../lib/mime.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
} from "../../lib/output.js";

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

export function createTranscribeCommand() {
    return new Command("transcribe")
        .description("Transcribe audio to text (speech-to-text)")
        .argument("<file>", "Audio file path (mp3, wav, etc.)")
        .option(
            "--model <model>",
            "STT model (whisper, scribe, universal-2, universal-3.5-pro)",
            "whisper",
        )
        .option("--language <lang>", "Language hint (ISO code)")
        .action(async (file, opts) => {
            const isHuman = getOutputMode() === "human";
            requireFile(file);
            // Reject a known-oversized regular file before reading it; pipes
            // and files that change after stat are checked against the bytes read.
            const stats = statSync(file);
            if (stats.isFile() && stats.size > MAX_AUDIO_BYTES)
                fail(
                    `Audio file is too large: ${stats.size} bytes (max ${MAX_AUDIO_BYTES} bytes, 50 MB)`,
                );
            if (isHuman) printInfo("Transcribing...");

            try {
                const buffer = readFileSync(file);
                if (buffer.length === 0) fail(`Audio file is empty: ${file}`);
                if (buffer.length > MAX_AUDIO_BYTES)
                    fail(
                        `Audio file is too large: ${buffer.length} bytes (max ${MAX_AUDIO_BYTES} bytes, 50 MB)`,
                    );
                const blob = new Blob([buffer], { type: mimeTypeFor(file) });

                const formData = new FormData();
                formData.append("file", blob, basename(file));
                formData.append("model", opts.model);
                if (opts.language) formData.append("language", opts.language);

                const res = await fetchGen("/v1/audio/transcriptions", {
                    method: "POST",
                    body: formData,
                });

                const data = (await res.json()) as unknown;
                if (
                    !data ||
                    typeof data !== "object" ||
                    Array.isArray(data) ||
                    typeof (data as { text?: unknown }).text !== "string"
                ) {
                    fail("Invalid transcription response: missing text");
                }
                const result = data as { text: string };

                if (getOutputMode() === "json") {
                    printResult(result);
                } else {
                    process.stdout.write(`${result.text}\n`);
                }
            } catch (error) {
                exitWithError(error);
            }
        });
}
