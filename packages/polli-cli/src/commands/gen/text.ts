import { writeFileSync } from "node:fs";
import chalk from "chalk";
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
    printResult,
    printSuccess,
    printWarn,
} from "../../lib/output.js";
import { prepareOutputPath } from "../../lib/output-file.js";
import { readStdin } from "../../lib/stdin.js";
import { streamSSE, throwIfFailed } from "../../lib/stream.js";

interface ChatResponse {
    choices: Array<{
        message: { content: string | null; refusal?: string | null };
        finish_reason?: string | null;
    }>;
    model: string;
    usage?: { total_tokens: number };
}

export function createTextCommand() {
    return new Command("text")
        .description(
            "Generate text from a prompt (also reads stdin: echo 'hello' | polli gen text)",
        )
        .argument("[prompt]", "Text prompt (or pipe via stdin)")
        .option("--model <model>", "Text model")
        .option("--system <msg>", "System message")
        .option("--temperature <n>", "Randomness (0-2)")
        .option("--max-tokens <n>", "Maximum output tokens")
        .option("--top-p <n>", "Nucleus sampling (0-1)")
        .option("--frequency-penalty <n>", "Repetition penalty (-2 to 2)")
        .option("--presence-penalty <n>", "Topic penalty (-2 to 2)")
        .option("--seed <n>", "Reproducibility seed")
        .option("--safe", "Enable safety filters")
        .option("--json-response", "Force model to return JSON object")
        .option(
            "--reasoning <effort>",
            "Reasoning effort for reasoning models: none|minimal|low|medium|high|xhigh|max",
        )
        .option(
            "--image <url...>",
            "Attach image URL(s) for vision models (repeatable)",
        )
        .option("--output <path>", "Save to file instead of stdout")
        .option("--stream", "Stream tokens even when stdout is piped")
        .option(
            "--no-stream",
            "Wait for full response instead of streaming tokens",
        )
        .action(async (promptArg, opts, command: Command) => {
            // With a prompt argument, stdin is optional context: don't wait
            // forever on a caller that leaves stdin open.
            const stdinText = (
                await readStdin(promptArg ? 3000 : undefined)
            ).trim();
            const prompt = promptArg || stdinText;

            if (!prompt) {
                printError(
                    "No prompt provided. Pass as argument or pipe via stdin.",
                );
                throw new ExitSignal(1);
            }

            // If both stdin and arg are provided, use arg as prompt and stdin as context
            if (promptArg && stdinText) {
                opts.system = opts.system
                    ? `${opts.system}\n\nContext:\n${stdinText}`
                    : stdinText;
            }

            const isHuman = getOutputMode() === "human";
            // Streaming on by default when a human is watching (TTY stdout).
            // Auto-off when piping/redirecting so SSE chunks don't leak into
            // the downstream consumer. `--no-stream` forces off; `--stream`
            // (when explicitly passed) forces on even if piped.
            const autoStream = isHuman && !!process.stdout.isTTY;
            const useStream =
                !opts.output &&
                (command.getOptionValueSource("stream") === "cli"
                    ? opts.stream
                    : autoStream);

            type ContentPart =
                | { type: "text"; text: string }
                | { type: "image_url"; image_url: { url: string } };
            const messages: Array<{
                role: string;
                content: string | ContentPart[];
            }> = [];
            if (opts.system)
                messages.push({ role: "system", content: opts.system });

            const images: string[] = Array.isArray(opts.image)
                ? opts.image
                : [];
            const invalidImage = images.find(
                (url) => !/^https?:\/\//i.test(url),
            );
            if (invalidImage)
                fail(
                    `--image requires a public http(s) URL, not a local path: ${invalidImage}`,
                );
            if (images.length > 0) {
                const parts: ContentPart[] = [{ type: "text", text: prompt }];
                for (const url of images) {
                    parts.push({ type: "image_url", image_url: { url } });
                }
                messages.push({ role: "user", content: parts });
            } else {
                messages.push({ role: "user", content: prompt });
            }

            const body: Record<string, unknown> = { messages };
            if (opts.model) body.model = opts.model;
            if (opts.temperature !== undefined)
                body.temperature = numberOption(
                    "--temperature",
                    opts.temperature,
                    0,
                    2,
                );
            if (opts.maxTokens !== undefined)
                body.max_tokens = numberOption(
                    "--max-tokens",
                    opts.maxTokens,
                    0,
                    Number.MAX_SAFE_INTEGER,
                    true,
                );
            if (opts.topP !== undefined)
                body.top_p = numberOption("--top-p", opts.topP, 0, 1);
            if (opts.frequencyPenalty !== undefined)
                body.frequency_penalty = numberOption(
                    "--frequency-penalty",
                    opts.frequencyPenalty,
                    -2,
                    2,
                );
            if (opts.presencePenalty !== undefined)
                body.presence_penalty = numberOption(
                    "--presence-penalty",
                    opts.presencePenalty,
                    -2,
                    2,
                );
            if (opts.seed !== undefined)
                body.seed = numberOption(
                    "--seed",
                    opts.seed,
                    -1,
                    2147483647,
                    true,
                );
            if (opts.safe) body.safe = true;
            if (opts.jsonResponse)
                body.response_format = { type: "json_object" };
            if (opts.reasoning) body.reasoning_effort = opts.reasoning;
            if (useStream) body.stream = true;

            // Before the paid request, so a bad --output folder costs nothing.
            if (opts.output !== undefined) prepareOutputPath(opts.output);
            if (isHuman && !useStream) printInfo("Generating...");

            const warnIfTruncated = (reason?: string | null) => {
                if (reason === "length")
                    printWarn(
                        "The model reached its output token limit; the response may be truncated.",
                    );
            };

            try {
                const res = await fetchGen("/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(body),
                });

                if (useStream) {
                    // Dim the model's streamed output in TTY mode so it's
                    // visually distinct from the user's commands. chalk auto-
                    // disables when stdout is piped, so files/pipes stay clean.
                    const colorize = process.stdout.isTTY
                        ? (s: string) => chalk.dim(s)
                        : (s: string) => s;
                    let content = "";
                    let model: string | null = null;
                    let tokens: number | null = null;
                    let lengthTerminated = false;
                    for await (const chunk of streamSSE(res, (event) => {
                        if (typeof event.model === "string")
                            model = event.model;
                        if (typeof event.usage?.total_tokens === "number")
                            tokens = event.usage.total_tokens;
                        if (event.choices?.[0]?.finish_reason === "length")
                            lengthTerminated = true;
                    })) {
                        content += chunk;
                        if (isHuman) process.stdout.write(colorize(chunk));
                    }
                    if (lengthTerminated) warnIfTruncated("length");
                    if (isHuman) process.stdout.write("\n");
                    if (getOutputMode() === "json") {
                        printResult({ content, model, tokens });
                    }
                    return;
                }

                const data = (await res.json()) as ChatResponse;
                throwIfFailed(data);
                const message = data.choices[0]?.message;
                const content = message?.content || message?.refusal || "";
                warnIfTruncated(data.choices[0]?.finish_reason);

                if (opts.output !== undefined) {
                    writeFileSync(opts.output, content, "utf-8");
                    if (getOutputMode() === "json") {
                        printMeta({
                            path: opts.output,
                            size: Buffer.byteLength(content, "utf-8"),
                            model: data.model,
                            tokens: data.usage?.total_tokens ?? null,
                        });
                    } else {
                        printSuccess(`Saved to ${opts.output}`);
                    }
                } else if (getOutputMode() === "json") {
                    printResult({
                        content,
                        model: data.model,
                        tokens: data.usage?.total_tokens ?? null,
                    });
                } else {
                    const out = process.stdout.isTTY
                        ? chalk.dim(content)
                        : content;
                    process.stdout.write(`${out}\n`);
                }
            } catch (error) {
                exitWithError(error);
            }
        });
}
