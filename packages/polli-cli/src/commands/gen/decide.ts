import { readFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { fail, getOutputMode, printResult } from "../../lib/output.js";
import { readStdin } from "../../lib/stdin.js";

interface DecisionAnswer {
    type: "choice" | "score" | "noul";
    choice?: string;
    score?: number;
    noul?: number;
    confidence?: number;
}

interface DecisionResponse {
    id: string;
    model: string;
    provider: string;
    answers: Record<string, DecisionAnswer>;
    usage: { input_tokens: number; output_tokens: number };
}

const nativeAnswer = (a: DecisionAnswer) =>
    a.type === "choice" ? a.choice : a.type === "score" ? a.score : a.noul;

export function createDecideCommand() {
    return new Command("decide")
        .description(
            'Answer typed questions (choice, score, noul) about a state. Request JSON: {"state": ..., "questions": {name: {type, instructions, criteria}}} from a file or stdin',
        )
        .argument("[file]", "JSON request file (default: stdin)")
        .option("--model <model>", "Decision model")
        .action(async (file: string | undefined, opts) => {
            let request: Record<string, unknown>;
            try {
                const raw = file
                    ? readFileSync(file, "utf-8")
                    : await readStdin();
                if (!raw.trim()) {
                    fail(
                        "No request provided. Pass a JSON file or pipe via stdin.",
                    );
                }
                request = JSON.parse(raw);
            } catch (error) {
                if (error instanceof SyntaxError) {
                    fail(`Invalid request JSON: ${error.message}`);
                }
                exitWithError(error);
            }
            const questions = request.questions;
            if (
                request.state === undefined ||
                !questions ||
                typeof questions !== "object" ||
                Array.isArray(questions) ||
                Object.keys(questions).length === 0
            ) {
                fail(
                    'Request must be a JSON object with "state" and a non-empty "questions" object.',
                );
            }
            if (opts.model) request.model = opts.model;

            try {
                const res = await fetchGen("/alpha/decisions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(request),
                });
                const data = (await res.json()) as DecisionResponse;
                if (getOutputMode() === "json") {
                    printResult(data);
                    return;
                }
                for (const [name, answer] of Object.entries(data.answers)) {
                    const confidence =
                        answer.confidence === undefined
                            ? ""
                            : ` (confidence ${answer.confidence})`;
                    process.stdout.write(
                        `${name}: ${nativeAnswer(answer)}${confidence}\n`,
                    );
                }
            } catch (error) {
                exitWithError(error);
            }
        });
}
