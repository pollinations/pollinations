import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import { mimeTypeFor } from "../../lib/mime.js";
import { getOutputMode, printInfo, printResult } from "../../lib/output.js";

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
        .option(
            "--prompt <text>",
            "Context or spellings to guide the transcript",
        )
        .option("--temperature <n>", "Sampling temperature, 0 to 1")
        .action(async (file, opts) => {
            const isHuman = getOutputMode() === "human";
            requireFile(file);
            if (isHuman) printInfo("Transcribing...");

            try {
                const buffer = readFileSync(file);
                const blob = new Blob([buffer], { type: mimeTypeFor(file) });

                const formData = new FormData();
                formData.append("file", blob, basename(file));
                formData.append("model", opts.model);
                if (opts.language) formData.append("language", opts.language);
                if (opts.prompt) formData.append("prompt", opts.prompt);
                if (opts.temperature)
                    formData.append("temperature", opts.temperature);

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
