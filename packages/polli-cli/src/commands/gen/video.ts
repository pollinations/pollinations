import { writeFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { printEstimate } from "../../lib/estimate.js";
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
            "--resolution <res>",
            "Resolution the model lists, such as 1080p; higher ones can cost more",
        )
        .option(
            "--duration <n>",
            "Duration in seconds (integer 1-120; the model may narrow this)",
        )
        .option("--aspect-ratio <ratio>", "16:9 or 9:16")
        .option("--audio", "Include AI soundtrack")
        .option("--no-audio", "Disable soundtrack on models that support it")
        .option("--seed <n>", "Random seed")
        .option("--safe", "Enable safety filters")
        .option(
            "--image <url...>",
            "Reference frame URL(s) for start/end frames (repeatable)",
        )
        .option("--reference-images <url...>", "Image URLs for visual guidance")
        .option("--reference-videos <url...>", "Video URLs for motion guidance")
        .option("--reference-audios <url...>", "Audio URLs for audio guidance")
        .option(
            "--task-type <type>",
            "How to use the references: auto, reference, edit or extend",
        )
        .option(
            "--quality <level>",
            "Output quality; prunaai/p-video-edit renders a cheaper draft unless high or hd",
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
            if (opts.resolution) params.set("resolution", opts.resolution);
            if (duration !== undefined)
                params.set("duration", String(duration));
            if (opts.aspectRatio) params.set("aspectRatio", opts.aspectRatio);
            if (opts.audio !== undefined)
                params.set("audio", String(opts.audio));
            if (opts.seed) params.set("seed", opts.seed);
            if (opts.safe) params.set("safe", "true");
            if (opts.taskType) params.set("task_type", opts.taskType);
            if (opts.quality) params.set("quality", opts.quality);
            if (
                opts.estimate &&
                (opts.referenceImages ||
                    opts.referenceVideos ||
                    opts.referenceAudios)
            ) {
                printError(
                    "--estimate does not support video guidance references",
                );
                throw new ExitSignal(1);
            }
            for (const [flag, param, urls] of [
                ["image", "image", opts.image],
                ["reference-images", "reference_images", opts.referenceImages],
                ["reference-videos", "reference_videos", opts.referenceVideos],
                ["reference-audios", "reference_audios", opts.referenceAudios],
            ] as const) {
                if (!urls?.length) continue;
                const bad = urls.find((u: string) => !/^https?:\/\//i.test(u));
                if (bad) {
                    printError(
                        `--${flag} requires a public http(s) URL, not a local path: ${bad}`,
                    );
                    throw new ExitSignal(1);
                }
                params.set(param, urls.join("|"));
            }

            const modelName = opts.model ?? DEFAULT_VIDEO_MODEL;

            // Per-model duration rules stay with the API: generation makes no
            // extra catalog request and keeps its original request path.
            if (opts.estimate)
                return printEstimate(modelName, {
                    kind: "video",
                    width: Number(opts.width),
                    height: Number(opts.height),
                    references: opts.image?.length ?? 0,
                    resolution: opts.resolution,
                    duration,
                    audio: !!opts.audio,
                });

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
