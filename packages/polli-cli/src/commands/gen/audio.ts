import { writeFileSync } from "node:fs";
import { Command, Option } from "commander";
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
    negativePrompt?: string;
    steps?: string;
    instructions?: string;
    seed?: string;
    safe?: boolean;
    referenceVideo?: string;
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
    if (opts.negativePrompt !== undefined)
        params.set("negative_prompt", opts.negativePrompt);
    if (opts.steps !== undefined)
        params.set("steps", String(Number(opts.steps)));
    if (opts.instructions) params.set("instructions", opts.instructions);
    if (opts.seed) params.set("seed", opts.seed);
    if (opts.safe) params.set("safe", "true");
    if (opts.referenceVideo) params.set("reference_video", opts.referenceVideo);

    return fetchGen(`/audio/${encodeURIComponent(text)}?${params}`);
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
    if (opts.safe) body.safe = true;

    const res = await fetchGen("/v1/audio/speech/with-timestamps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
        audio_base64?: string;
        alignment: unknown;
        normalized_alignment: unknown;
    };
    // Before any write, so a response without audio leaves no files behind.
    const audio = Buffer.from(data.audio_base64 ?? "", "base64");
    if (!audio.length) throw new Error("The response contained no audio.");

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
    return audio;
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
        .addOption(
            new Option("--format <fmt>", "Audio output format").choices([
                "mp3",
                "opus",
                "aac",
                "flac",
                "wav",
                "pcm",
            ]),
        )
        .option("--model <model>", "Audio model")
        .option("--duration <n>", "Music duration in seconds (elevenmusic)")
        .option("--instrumental", "Instrumental only (elevenmusic)")
        .option(
            "--negative-prompt <text>",
            "What to avoid (stability-ai/stable-audio-3)",
        )
        .option(
            "--steps <n>",
            "Sampling steps (stability-ai/stable-audio-3-medium 1-100, stability-ai/stable-audio-3 4-8)",
        )
        .option(
            "--instructions <text>",
            "Speaking style, or the voice description (elevenlabs/voice-design-v4)",
        )
        .option("--seed <n>", "Seed for deterministic output")
        .option("--safe", "Enable safety filters")
        .option(
            "--reference-video <url>",
            "Video URL to make sound effects for (sonilo/sonilo-1.1-sfx)",
        )
        .option("--output <path>", "Save to file")
        .option("--play", "Play the audio after saving (platform player)")
        .option(
            "--timestamps",
            "Also save character-level timing as JSON next to the audio",
        )
        .action(async (textArg, opts) => {
            if (
                opts.timestamps &&
                (opts.duration ||
                    opts.instrumental ||
                    opts.negativePrompt !== undefined ||
                    opts.steps !== undefined ||
                    opts.instructions !== undefined)
            ) {
                printError(
                    "--timestamps cannot be combined with --duration, --instrumental, --negative-prompt, --steps or --instructions (timestamps are only available for speech models)",
                );
                throw new ExitSignal(1);
            }
            if (opts.steps !== undefined) {
                // Range depends on the model; without --model accept
                // anything valid for either Stable Audio model.
                const [min, max] =
                    opts.model === "stability-ai/stable-audio-3"
                        ? [4, 8]
                        : [1, 100];
                numberOption("--steps", opts.steps, min, max, true);
            }
            if (opts.timestamps && opts.referenceVideo) {
                printError(
                    "--timestamps cannot be combined with --reference-video (timestamps are only available for speech models)",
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
