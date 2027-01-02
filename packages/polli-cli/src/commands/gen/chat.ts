import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import chalk from "chalk";
import { Command } from "commander";
import { paymentHint, requireKey } from "../../lib/api.js";
import { POLLI_CLIENT } from "../../lib/client.js";
import { BASE_URL } from "../../lib/config.js";
import { numberOption } from "../../lib/number-option.js";
import { getOutputMode, printError } from "../../lib/output.js";
import { prepareOutputPath } from "../../lib/output-file.js";
import { streamSSE, throwIfFailed } from "../../lib/stream.js";

interface Message {
    role: "system" | "user" | "assistant";
    content: string;
}

interface ChatResponse {
    choices: Array<{
        message: { content: string | null; refusal?: string | null };
        finish_reason?: string | null;
    }>;
    model: string;
    usage?: { total_tokens: number };
}

export function createChatCommand() {
    return new Command("chat")
        .description("Interactive multi-turn chat session")
        .option("--model <model>", "Text model (default: API default)")
        .option("--system <msg>", "System message")
        .option("--temperature <n>", "Randomness (0-2)")
        .option("--max-tokens <n>", "Maximum output tokens")
        .option("--safe", "Enable safety filters")
        .option("--save <path>", "Save conversation transcript on exit")
        .action(async (opts) => {
            const temperature =
                opts.temperature === undefined
                    ? undefined
                    : numberOption("--temperature", opts.temperature, 0, 2);
            const maxTokens =
                opts.maxTokens === undefined
                    ? undefined
                    : numberOption(
                          "--max-tokens",
                          opts.maxTokens,
                          0,
                          Number.MAX_SAFE_INTEGER,
                          true,
                      );
            const key = requireKey();
            const isJson = getOutputMode() !== "human";

            // Before the session starts: every turn is billed, so a --save path
            // that cannot hold a file has to be rejected now rather than when
            // the transcript is written after the conversation is over.
            if (opts.save !== undefined) prepareOutputPath(opts.save);

            const messages: Message[] = [];
            if (opts.system) {
                messages.push({ role: "system", content: opts.system });
            }

            let totalTokens = 0;

            if (!isJson) {
                process.stderr.write(
                    chalk.green(
                        `\nChat session started (model: ${opts.model ?? "API default"})\n`,
                    ) +
                        chalk.dim(
                            "Type /exit to quit, /clear to reset, /save <path> to save\n\n",
                        ),
                );
            }

            const rl = createInterface({
                input: process.stdin,
                output: process.stderr,
                prompt: isJson ? "" : chalk.cyan("you > "),
            });

            const interrupt = new AbortController();
            const sendMessage = async (userMsg: string) => {
                messages.push({ role: "user", content: userMsg });

                const body: Record<string, unknown> = {
                    messages,
                    stream: !isJson,
                };
                if (opts.model) body.model = opts.model;
                if (temperature !== undefined) body.temperature = temperature;
                if (maxTokens !== undefined) body.max_tokens = maxTokens;
                if (opts.safe) body.safe = true;

                try {
                    const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization: `Bearer ${key}`,
                            "X-Polli-Client": POLLI_CLIENT,
                        },
                        body: JSON.stringify(body),
                        signal: interrupt.signal,
                    });

                    if (!res.ok) {
                        const errText = await res.text().catch(() => "");
                        const hint = paymentHint(res.status, errText);
                        if (hint) {
                            printError(hint);
                            stopped = true;
                            rl.close();
                            // Set the code and let the loop unwind: an
                            // immediate process.exit() aborts libuv on
                            // Windows after network I/O (nodejs/node#56645).
                            process.exitCode = 1;
                            return;
                        }
                        throw new Error(`${res.status}: ${errText}`);
                    }

                    if (isJson) {
                        const data = (await res.json()) as ChatResponse;
                        throwIfFailed(data);
                        const message = data.choices[0]?.message;
                        const content =
                            message?.content || message?.refusal || "";
                        messages.push({ role: "assistant", content });
                        if (data.usage) totalTokens += data.usage.total_tokens;
                        // One compact object per turn: the REPL is a stream, so
                        // pretty-printing would concatenate JSON documents.
                        process.stdout.write(
                            `${JSON.stringify({
                                role: "assistant",
                                content,
                                model: data.model,
                                tokens: data.usage?.total_tokens,
                            })}\n`,
                        );
                        return;
                    }

                    process.stderr.write(`${chalk.yellow("ai")} > `);
                    let content = "";
                    for await (const chunk of streamSSE(res, (event) => {
                        if (typeof event.usage?.total_tokens === "number")
                            totalTokens += event.usage.total_tokens;
                    })) {
                        content += chunk;
                        process.stderr.write(chunk);
                    }
                    process.stderr.write("\n\n");
                    messages.push({ role: "assistant", content });
                } catch (err) {
                    messages.pop();
                    if (interrupt.signal.aborted) return;
                    process.exitCode = 1;
                    printError(
                        err instanceof Error ? err.message : "Request failed",
                    );
                }
            };

            const saveTranscript = (path: string) => {
                const transcript = messages
                    .filter((m) => m.role !== "system")
                    .map(
                        (m) =>
                            `${m.role === "user" ? "You" : "AI"}: ${m.content}`,
                    )
                    .join("\n\n");
                try {
                    mkdirSync(dirname(path), { recursive: true });
                    writeFileSync(path, transcript, "utf-8");
                } catch (err) {
                    printError(
                        err instanceof Error
                            ? err.message
                            : "Failed to save transcript",
                    );
                    // Once readline closes, a failed autosave cannot be retried.
                    if (closed) process.exitCode = 1;
                    return;
                }
                if (!isJson) {
                    process.stderr.write(chalk.green(`Saved to ${path}\n`));
                }
            };

            let closed = false;
            let stopped = false;
            let pending: Promise<void> | undefined;

            // A closed output pipe (`polli gen chat --json | head -1`) ends the
            // session: stop sending turns whose replies nobody can read.
            const outputs = [process.stdout, process.stderr];
            const stopOnClosedPipe = (err: NodeJS.ErrnoException) => {
                if (err.code !== "EPIPE") return;
                stopped = true;
                rl.close();
            };
            for (const out of outputs) out.on("error", stopOnClosedPipe);

            rl.prompt();

            const handleLine = async (line: string) => {
                if (stopped) return;
                const input = line.trim();
                if (!input) {
                    if (!closed) rl.prompt();
                    return;
                }

                // Slash commands
                if (input === "/exit" || input === "/quit") {
                    if (!isJson) {
                        process.stderr.write(
                            chalk.dim(
                                `\nSession ended. ${totalTokens} tokens used.\n`,
                            ),
                        );
                    }
                    stopped = true;
                    rl.close();
                    return;
                }

                if (input === "/clear") {
                    messages.length = 0;
                    if (opts.system) {
                        messages.push({ role: "system", content: opts.system });
                    }
                    totalTokens = 0;
                    if (!isJson) {
                        process.stderr.write(
                            chalk.dim("Conversation cleared.\n\n"),
                        );
                    }
                    if (!closed) rl.prompt();
                    return;
                }

                if (/^\/save(?:\s|$)/.test(input)) {
                    const path = input.slice(5).trim() || "chat.txt";
                    saveTranscript(path);
                    if (!closed) rl.prompt();
                    return;
                }

                await sendMessage(input);
                // A fatal API error or EOF may have closed readline mid-turn.
                if (!closed) rl.prompt();
            };

            rl.on("line", (line) => {
                // Readline does not await handlers; serialize history changes.
                const turn = (
                    pending
                        ? pending.then(() => handleLine(line))
                        : handleLine(line)
                ).finally(() => {
                    if (pending === turn) pending = undefined;
                });
                pending = turn;
                return turn;
            });

            // Ctrl+C cancels work; ordinary EOF still drains lines from a pipe.
            rl.on("SIGINT", () => {
                stopped = true;
                process.exitCode = 130;
                interrupt.abort();
                rl.close();
            });

            rl.on("close", () => {
                closed = true;
                const finish = () => {
                    // Only now: EOF still drains queued turns that EPIPE must stop.
                    for (const out of outputs)
                        out.off("error", stopOnClosedPipe);
                    if (opts.save) saveTranscript(opts.save);
                    process.exitCode ??= 0;
                };
                // EOF closes input, not the conversation: drain accepted turns.
                // On Ctrl+C, let the aborted turn remove itself before autosave.
                if (pending && (!stopped || interrupt.signal.aborted))
                    void pending.then(finish);
                else finish();
            });
        });
}
