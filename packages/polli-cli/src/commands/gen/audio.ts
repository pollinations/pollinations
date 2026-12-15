import { writeFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import {
    ExitSignal,
    fail,
    getOutputMode,
    printError,
    printInfo,
    printMeta,
} from "../../lib/output.js";
import { prepareOutputPath } from "../../lib/output-file.js";
import { playAudio } from "../../lib/play.js";
import { readStdin } from "../../lib/stdin.js";

interface AudioOptions {
    voice?: string;
    format: string;
    model?: string;
    duration?: string;
    instrumental?: boolean;
    seed?: string;
}

async function generateSimple(
    text: string,
    opts: AudioOptions,
): Promise<Response> {
    const params = new URLSearchParams();
    if (opts.voice) params.set("voice", opts.voice);
    if (opts.format !== "mp3") params.set("response_format", opts.format);
    if (opts.model) params.set("model", opts.model);
    if (opts.duration) params.set("duration", opts.duration);
    if (opts.instrumental) params.set("instrumental", "true");
    if (opts.seed) params.set("seed", opts.seed);

    return fetchGen(`/audio/${encodeURIComponent(text)}?${params}`);
}

/** Character-level timing needs the JSON+base64 endpoint; returns the decoded
 * audio plus the alignment data so the caller can save the audio first and
 * treat a sidecar write failure as non-fatal to the audio file. */
async function generateWithTimestamps(
    text: string,
    opts: AudioOptions,
): Promise<{
    buffer: Buffer;
    alignment: unknown;
    normalized_alignment: unknown;
}> {
    const body: Record<string, unknown> = { input: text };
    if (opts.voice) body.voice = opts.voice;
    if (opts.model) body.model = opts.model;
    if (opts.format !== "mp3") body.response_format = opts.format;
    if (opts.seed) body.seed = Number(opts.seed);

    const res = await fetchGen("/v1/audio/speech/with-timestamps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
        audio_base64: string;
        alignment: unknown;
        normalized_alignment: unknown;
    };
    return {
        buffer: Buffer.from(data.audio_base64, "base64"),
        alignment: data.alignment,
        normalized_alignment: data.normalized_alignment,
    };
}

export function createAudioCommand() {
    return new Command("audio")
        .description(
            "Generate speech or music from text (stdin ok). Discover voices: polli models --type audio --voices",
        )
        .addHelpText(
            "after",
            `\nExamples:\n  polli gen audio "hello world" --play\n  echo "the sky today" | polli gen audio --voice nova --play\n  polli gen audio --model elevenlabs --voice callum "the sky today" --play\n  polli gen audio --model elevenmusic --duration 30 "lofi beats" --output song.mp3\n`,
        )
        .argument("[text]", "Text to speak (or pipe via stdin)")
        .option("--voice <voice>", "Voice name (default: the model's own)")
        .option("--format <fmt>", "mp3/opus/aac/flac/wav/pcm", "mp3")
        .option("--model <model>", "Audio model")
        .option("--duration <n>", "Music duration in seconds (elevenmusic)")
        .option("--instrumental", "Instrumental only (elevenmusic)")
        .option("--seed <n>", "Seed for deterministic output")
        .option("--output <path>", "Save to file")
        .option("--play", "Play the audio after saving (platform player)")
        .option(
            "--timestamps",
            "Also save character-level timing as JSON next to the audio",
        )
        .action(async (textArg, opts) => {
            if (opts.timestamps && (opts.duration || opts.instrumental)) {
                printError(
                    "--timestamps cannot be combined with --duration or --instrumental (timestamps are only available for speech models)",
                );
                throw new ExitSignal(1);
            }

            const isHuman = getOutputMode() === "human";
            let output = opts.output ?? `speech.${opts.format}`;
            const inputText = textArg || (await readStdin()).trim();
            if (!inputText) {
                printError(
                    "No text provided. Pass as argument or pipe via stdin.",
                );
                throw new ExitSignal(1);
            }

            // Before the paid request, so a bad --output folder costs nothing.
            // Some models answer WAV even for another requested format, so the
            // possible WAV destination has to be usable too.
            prepareOutputPath(output);
            if (!opts.output && opts.format !== "wav")
                prepareOutputPath("speech.wav");
            if (opts.timestamps) prepareOutputPath(`${output}.json`);
            if (isHuman) printInfo("Generating audio...");

            try {
                const alignmentPath = opts.timestamps
                    ? `${output}.json`
                    : undefined;
                let buffer: Buffer;
                let alignmentData:
                    | {
                          alignment: unknown;
                          normalized_alignment: unknown;
                      }
                    | undefined;
                if (alignmentPath) {
                    const generated = await generateWithTimestamps(
                        inputText,
                        opts,
                    );
                    buffer = generated.buffer;
                    alignmentData = {
                        alignment: generated.alignment,
                        normalized_alignment: generated.normalized_alignment,
                    };
                } else {
                    const res = await generateSimple(inputText, opts);
                    const contentType = (res.headers.get("content-type") ?? "")
                        .split(";")[0]
                        .trim()
                        .toLowerCase();
                    if (!opts.output && contentType === "audio/wav") {
                        output = "speech.wav";
                    }
                    buffer = Buffer.from(await res.arrayBuffer());
                }

                writeFileSync(output, buffer);
                if (alignmentPath && alignmentData) {
                    try {
                        writeFileSync(
                            alignmentPath,
                            JSON.stringify(alignmentData, null, 2),
                        );
                    } catch (error) {
                        fail(
                            `Could not write timestamps to ${alignmentPath} (audio saved to ${output})`,
                            error,
                        );
                    }
                }
                printMeta({
                    path: output,
                    size: buffer.length,
                    ...(opts.voice && { voice: opts.voice }),
                    ...(alignmentPath && { timestamps: alignmentPath }),
                });

                if (opts.play) {
                    if (isHuman) printInfo("Playing...");
                    const ok = await playAudio(output);
                    if (!ok)
                        fail(
                            "Audio playback failed. Check the saved file and player installation.",
                        );
                }
            } catch (error) {
                exitWithError(error);
            }
        });
}
