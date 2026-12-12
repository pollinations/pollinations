import { writeFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import {
    durationRejection,
    printEstimate,
    resolveMediaModel,
} from "../../lib/estimate.js";
import { numberOption } from "../../lib/number-option.js";
import {
    ExitSignal,
    getOutputMode,
    printError,
    printInfo,
    printMeta,
} from "../../lib/output.js";
import { prepareOutputPath } from "../../lib/output-file.js";

// The API default when --model is omitted (gen.pollinations.ai video schema).
const DEFAULT_VIDEO_MODEL = "google/veo-3.1-fast";

export function createVideoCommand() {
    return new Command("video")
        .description("Generate a video from a prompt")
        .argument("<prompt>", "Video description")
        .option("--model <model>", "Video model (default: API default)")
        .option("--width <n>", "Video width")
        .option("--height <n>", "Video height")
        .option(
            "--duration <n>",
            "Duration in seconds (the model's own range or allowed values)",
        )
        .option("--aspect-ratio <ratio>", "16:9 or 9:16")
        .option("--audio", "Include AI soundtrack")
        .option("--seed <n>", "Random seed")
        .option(
            "--image <url...>",
            "Reference frame URL(s) for start/end frames (repeatable)",
        )
        .option("--output <path>", "Save to file", "video.mp4")
        .option(
            "--estimate",
            "Show the estimated cost in dollars; don't generate",
        )
        .action(async (prompt, opts) => {
            const isHuman = getOutputMode() === "human";

            // The API schema accepts integer seconds 1-120; refuse anything
            // else here instead of letting the server dump its validation.
            const duration =
                opts.duration === undefined
                    ? undefined
                    : numberOption("--duration", opts.duration, 1, 120, true);

            const params = new URLSearchParams();
            if (opts.model) params.set("model", opts.model);
            if (opts.width) params.set("width", opts.width);
            if (opts.height) params.set("height", opts.height);
            if (duration !== undefined)
                params.set("duration", String(duration));
            if (opts.aspectRatio) params.set("aspectRatio", opts.aspectRatio);
            if (opts.audio) params.set("audio", "true");
            if (opts.seed) params.set("seed", opts.seed);
            if (opts.image?.length) {
                const bad = opts.image.find(
                    (u: string) => !/^https?:\/\//i.test(u),
                );
                if (bad) {
                    printError(
                        `--image requires a public http(s) URL, not a local path: ${bad}`,
                    );
                    throw new ExitSignal(1);
                }
                params.set("image", opts.image.join("|"));
            }

            const modelName = opts.model ?? DEFAULT_VIDEO_MODEL;
            // The catalog narrows the schema per model, so a duration it only
            // looks valid has to be checked before anything is priced or sent.
            const model =
                duration === undefined
                    ? undefined
                    : await resolveMediaModel(modelName);
            if (duration !== undefined && model) {
                const rejected = durationRejection(model, duration);
                if (rejected) {
                    printError(rejected);
                    throw new ExitSignal(1);
                }
            }

            if (opts.estimate)
                return printEstimate(
                    modelName,
                    {
                        kind: "video",
                        width: Number(opts.width),
                        height: Number(opts.height),
                        references: opts.image?.length ?? 0,
                        duration,
                        audio: !!opts.audio,
                    },
                    model,
                );

            const encodedPrompt = encodeURIComponent(prompt);
            const path = `/video/${encodedPrompt}?${params}`;

            // Before the paid request, so a bad --output folder costs nothing.
            prepareOutputPath(opts.output);
            if (isHuman)
                printInfo("Generating video (this can take up to 60s)...");

            try {
                const res = await fetchGen(path);

                const buffer = Buffer.from(await res.arrayBuffer());
                writeFileSync(opts.output, buffer);
                printMeta({
                    path: opts.output,
                    size: buffer.length,
                    model: opts.model,
                });
            } catch (error) {
                exitWithError(error);
            }
        });
}
