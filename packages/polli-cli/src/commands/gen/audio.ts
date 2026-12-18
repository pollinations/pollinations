import { writeFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { numberOption } from "../../lib/number-option.js";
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
    format?: string;
    model?: string;
    duration?: string;
    instrumental?: boolean;
    seed?: string;
    speed?: string;
}

async function generateSimple(
    text: string,
    opts: AudioOptions,
): Promise<Response> {
    const params = new URLSearchParams();
    if (opts.voice) params.set("voice", opts.voice);
    if (opts.format) params.set("response_format", opts.format);
    if (opts.model) params.set("model", opts.model);
    if (opts.duration) params.set("duration", opts.duration);
    if (opts.instrumental) params.set("instrumental", "true");
    if (opts.seed) params.set("seed", opts.seed);

    return fetchGen(`/audio/${encodeURIComponent(text)}?${params}`);
}

async function generateWithSpeed(
    text: string,
    opts: AudioOptions,
    speed: number,
): Promise<Response> {
    const body: Record<string, unknown> = { input: text, speed };
    if (opts.voice) body.voice = opts.voice;
    if (opts.format !== undefined) body.response_format = opts.format;
    if (opts.model) body.model = opts.model;
    if (opts.duration) body.duration = Number(opts.duration);
    if (opts.instrumental) body.instrumental = true;
    if (opts.seed) body.seed = Number(opts.seed);

    return fetchGen("/v1/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

/** Character-level timing needs the JSON+base64 endpoint; writes the
 * alignment data to `alignmentPath` and returns the decoded audio. */
async function generateWithTimestamps(
    text: string,
    opts: AudioOptions,
    alignmentPath: string,
): Promise<Buffer> {
    const body: Record<string, unknown> = { input: text };
    if (opts.voice) body.voice = opts.voice;
    if (opts.model) body.model = opts.model;
    if (opts.format) body.response_format = opts.format;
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
    writeFileSync(
        alignmentPath,
        JSON.stringify(
            {
                alignment: data.alignment,
                normalized_alignment: data.normalized_alignment,
            },
            null,
            2,
        ),
    );
    return Buffer.from(data.audio_base64, "base64");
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
        .option("--format <fmt>", "mp3/opus/aac/flac/wav/pcm")
        .option("--model <model>", "Audio model")
        .option("--duration <n>", "Music duration in seconds (elevenmusic)")
        .option("--instrumental", "Instrumental only (elevenmusic)")
        .option("--seed <n>", "Seed for deterministic output")
        .option(
            "--speed <n>",
            "Speech speed, 0.25-4 (openai/tts-1 and openai/tts-1-hd only)",
        )
        .option("--output <path>", "Save to file")
        .option("--play", "Play the audio after saving (platform player)")
        .option(
            "--timestamps",
            "Also save character-level timing as JSON next to the audio",
        )
        .action(async (textArg, opts) => {
            const speed =
                opts.speed === undefined
                    ? undefined
                    : numberOption("--speed", opts.speed, 0.25, 4);
            if (
                opts.timestamps &&
                (opts.duration || opts.instrumental || speed !== undefined)
            ) {
                printError(
                    "--timestamps cannot be combined with --duration, --instrumental or --speed (timestamps are only available for speech models)",
                );
                throw new ExitSignal(1);
            }

            const isHuman = getOutputMode() === "human";
            const format = opts.format ?? "mp3";
            let output = opts.output ?? `speech.${format}`;
            const inputText = textArg || (await readStdin()).trim();
            if (!inputText) {
                printError(
                    "No text provided. Pass as argument or pipe via stdin.",
                );
                throw new ExitSignal(1);
            }

            // Before the paid request, so a bad --output folder costs nothing.
            prepareOutputPath(output);
            if (opts.timestamps) prepareOutputPath(`${output}.json`);
            if (isHuman) printInfo("Generating audio...");

            try {
                const alignmentPath = opts.timestamps
                    ? `${output}.json`
                    : undefined;
                let buffer: Buffer;
                if (alignmentPath) {
                    buffer = await generateWithTimestamps(
                        inputText,
                        opts,
                        alignmentPath,
                    );
                } else {
                    const res =
                        speed === undefined
                            ? await generateSimple(inputText, opts)
                            : await generateWithSpeed(inputText, opts, speed);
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
