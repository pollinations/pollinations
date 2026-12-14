import { readFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { requireFile } from "../../lib/input-file.js";
import {
    fail,
    getOutputMode,
    printMeta,
    printResult,
} from "../../lib/output.js";
import { readStdin } from "../../lib/stdin.js";

// Same shapes as the SDK's decision() (packages/sdk/src/types.ts).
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
    id: string;
    model: string;
    provider: string;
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

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

async function readRequest(file?: string): Promise<Record<string, unknown>> {
    let text: string;
    if (file && file !== "-") {
        requireFile(file);
        try {
            text = readFileSync(file, "utf-8");
        } catch (error) {
            return fail(`Cannot read ${file}`, error);
        }
    } else {
        text = await readStdin();
    }
    if (!text.trim())
        fail("No request provided. Pass a JSON file or pipe JSON via stdin.");

    let request: unknown;
    try {
        request = JSON.parse(text);
    } catch (error) {
        return fail("Invalid JSON in the request", error);
    }
    if (!isObject(request))
        return fail(
            "The request must be a JSON object with `state` and `questions`.",
        );
    if (request.state === undefined)
        return fail('The request needs a "state" to decide on.');
    if (!isObject(request.questions) || !Object.keys(request.questions).length)
        return fail(
            'The request needs a "questions" object keyed by question name.',
        );
    return request;
}

export function createDecideCommand() {
    return new Command("decide")
        .description(
            "Answer typed questions (choice, score, noul) about a state",
        )
        .argument(
            "[file]",
            "JSON request with `state` and `questions` (or pipe via stdin; - reads stdin)",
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
                if (!isObject(data?.answers)) fail("Invalid decision response");

                if (getOutputMode() === "json") {
                    printResult(data);
                    return;
                }
                for (const [name, answer] of Object.entries(data.answers))
                    process.stdout.write(`${name}: ${formatAnswer(answer)}\n`);
                // Model/usage on stderr (printMeta convention) so stdout
                // stays one answer per line for pipes.
                printMeta({
                    model: data.model,
                    usage: `${data.usage.input_tokens} in / ${data.usage.output_tokens} out`,
                });
            } catch (error) {
                exitWithError(error);
            }
        });
}
