import { existsSync, statSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { printEstimate } from "../../lib/estimate.js";
import {
    ExitSignal,
    getOutputMode,
    printError,
    printInfo,
    printMeta,
} from "../../lib/output.js";
import { prepareOutputPath } from "../../lib/output-file.js";

// The response's Content-Type, not the model name, decides the file
// extension: zimage, flux and most other models return JPEG.
const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
};

export function createImageCommand() {
    return new Command("image")
        .description("Generate an image from a prompt")
        .argument("<prompt>", "Image description")
        .option("--model <model>", "Image model", "zimage")
        .option("--width <n>", "Image width (default: model's size)")
        .option("--height <n>", "Image height (default: model's size)")
        .option(
            "--resolution <res>",
            "Resolution the model lists, such as 2k; higher ones can cost more",
        )
        .option("--seed <n>", "Random seed")
        .option("--safe", "Enable safety filters")
        .option(
            "--transparent",
            "Transparent background (GPT Image 1 Mini, 1.5 and 2.5 only)",
        )
        .option(
            "--image <url...>",
            "Reference image URL(s) for editing/i2i (repeatable)",
        )
        .option("--output <path>", "Save to file (extension inferred)")
        .option(
            "--estimate",
            "Show the estimated cost in dollars; don't generate",
        )
        .action(async (prompt, opts) => {
            const isHuman = getOutputMode() === "human";

            // Sending no size lets gen pick the model's default and keep an
            // edited image's aspect ratio.
            const params = new URLSearchParams({ model: opts.model });
            if (opts.width) params.set("width", opts.width);
            if (opts.height) params.set("height", opts.height);
            if (opts.resolution) params.set("resolution", opts.resolution);
            if (opts.seed) params.set("seed", opts.seed);
            if (opts.safe) params.set("safe", "true");
            if (opts.transparent) params.set("transparent", "true");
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

            if (opts.estimate)
                return printEstimate(opts.model, {
                    kind: "image",
                    width:
                        opts.width === undefined
                            ? undefined
                            : Number(opts.width),
                    height:
                        opts.height === undefined
                            ? undefined
                            : Number(opts.height),
                    references: opts.image?.length ?? 0,
                    resolution: opts.resolution,
                });

            const encodedPrompt = encodeURIComponent(prompt);
            const path = `/image/${encodedPrompt}?${params}`;

            // Before the paid request, so a bad --output folder costs nothing.
            if (opts.output !== undefined) prepareOutputPath(opts.output);
            if (isHuman) printInfo("Generating image...");

            try {
                const res = await fetchGen(path);
                const contentType = (res.headers.get("content-type") ?? "")
                    .split(";")[0]
                    .trim()
                    .toLowerCase();
                const extension =
                    EXTENSION_BY_CONTENT_TYPE[contentType] ?? "png";
                let output = opts.output ?? `image.${extension}`;

                // The inferred default name can collide with an existing
                // directory (for example `image.jpg`). Saving there would fail
                // after the paid request, so pick an unused sibling filename.
                if (opts.output === undefined) {
                    try {
                        if (
                            statSync(output, { throwIfNoEntry: false })?.isDirectory()
                        ) {
                            let index = 1;
                            while (
                                existsSync(`image-${index}.${extension}`)
                            ) {
                                index += 1;
                            }
                            output = `image-${index}.${extension}`;
                        }
                    } catch {
                        // Fall through to the normal save path.
                    }
                }

                const buffer = Buffer.from(await res.arrayBuffer());
                writeFileSync(output, buffer);

                printMeta({
                    path: output,
                    size: buffer.length,
                    model: opts.model,
                });
            } catch (error) {
                exitWithError(error);
            }
        });
}
