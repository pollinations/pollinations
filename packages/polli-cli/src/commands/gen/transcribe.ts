import { readFileSync } from "node:fs";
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

const MAX_TRANSCRIPTION_BYTES = 50 * 1024 * 1024;
const TOO_LARGE = "Transcription audio must be 50 MB or smaller.";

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
            if (requireFile(file) > MAX_TRANSCRIPTION_BYTES) fail(TOO_LARGE);
            if (isHuman) printInfo("Transcribing...");

            try {
                const buffer = readFileSync(file);
                if (buffer.length === 0) fail("Transcription audio is empty.");
                if (buffer.length > MAX_TRANSCRIPTION_BYTES) fail(TOO_LARGE);
                const blob = new Blob([buffer], { type: mimeTypeFor(file) });

                const formData = new FormData();
                formData.append("file", blob, basename(file));
                formData.append("model", opts.model);
                if (opts.language) formData.append("language", opts.language);

                const res = await fetchGen("/v1/audio/transcriptions", {
                    method: "POST",
                    body: formData,
                });

                const data = (await res.json()) as { text: string };

                if (getOutputMode() === "json") {
                    printResult(data);
                } else {
                    process.stdout.write(`${data.text}\n`);
                }
            } catch (error) {
                exitWithError(error);
            }
        });
}
