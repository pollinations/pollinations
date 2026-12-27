import { readFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import { fail, getOutputMode, printResult } from "../../lib/output.js";
import { readStdin } from "../../lib/stdin.js";

type Answer =
    | { type: "choice"; choice: string; confidence: number }
    | {
          type: "score";
          score: number;
          legend: Record<string, unknown>;
          confidence: number;
      }
    | { type: "noul"; noul: number };

interface DecisionResponse {
    answers: Record<string, Answer>;
    usage: { input_tokens: number; output_tokens: number };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function formatAnswer(answer: Answer): string {
    if (answer.type === "noul") return `${percent(answer.noul)} true`;
    const value =
        answer.type === "choice"
            ? answer.choice
            : `${Number(answer.score.toFixed(2))} of ${Object.keys(answer.legend).length - 1}`;
    return `${value} (${percent(answer.confidence)} confident)`;
}

async function readRequest(file?: string): Promise<object> {
    if (file) requireFile(file);
    const text = file ? readFileSync(file, "utf-8") : await readStdin();
    // A UTF-8 byte-order mark (common in files saved by Windows editors)
    // is not valid JSON, so strip it before parsing.
    const cleaned = text.replace(/^\uFEFF/, "");
    if (!cleaned.trim())
        fail("No request provided. Pass a JSON file or pipe JSON via stdin.");
    let request: unknown;
    try {
        request = JSON.parse(cleaned);
    } catch (error) {
        fail(`Invalid JSON in the request: ${(error as Error).message}`);
    }
    if (request && typeof request === "object" && !Array.isArray(request))
        return request;
    return fail(
        "The request must be a JSON object with `state` and `questions`.",
    );
}

export function createDecideCommand() {
    return new Command("decide")
        .description(
            "Answer typed questions (choice, score, noul) about a state",
        )
        .argument(
            "[file]",
            "JSON request with `state` and `questions` (or pipe via stdin)",
        )
        .option("--model <model>", "Decision model")
        .action(async (file: string | undefined, opts) => {
            try {
                const request = await readRequest(file);
                const res = await fetchGen("/alpha/decisions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(
                        opts.model
                            ? { ...request, model: opts.model }
                            : request,
                    ),
                });
                const data = (await res.json()) as DecisionResponse;
                if (!data?.answers) fail("Invalid decision response");

                if (getOutputMode() === "json") {
                    printResult(data);
                    return;
                }
                for (const [name, answer] of Object.entries(data.answers))
                    process.stdout.write(`${name}: ${formatAnswer(answer)}\n`);
            } catch (error) {
                exitWithError(error);
            }
        });
}
