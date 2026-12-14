import { readFileSync } from "node:fs";
import { Command } from "commander";
import { exitWithError, fetchGen } from "../../lib/errors.js";
import { fail, getOutputMode, printResult } from "../../lib/output.js";
import { readStdin } from "../../lib/stdin.js";

interface DecisionAnswer {
    type: string;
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

interface DecisionRequest {
    state: unknown;
    questions: Record<string, unknown>;
    model?: string;
}

function parseRequest(raw: string): DecisionRequest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        fail(
            `Request is not valid JSON: ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        fail("Request must be a JSON object with state and questions.");
    }
    const request = parsed as Record<string, unknown>;
    if (request.state === undefined) {
        fail('Request needs a "state" to decide on.');
    }
    const questions = request.questions;
    if (
        !questions ||
        typeof questions !== "object" ||
        Array.isArray(questions)
    ) {
        fail('Request needs a "questions" object keyed by question name.');
    }
    const questionMap = questions as Record<string, unknown>;
    if (Object.keys(questionMap).length === 0) {
        fail("Request needs at least one question.");
    }
    return {
        state: request.state,
        questions: questionMap,
        model: typeof request.model === "string" ? request.model : undefined,
    };
}

/** One line per question: the native answer, with confidence where it has one. */
function describeAnswer(name: string, answer: DecisionAnswer): string {
    const confidence =
        typeof answer.confidence === "number"
            ? ` (confidence ${(answer.confidence * 100).toFixed(1)}%)`
            : "";
    switch (answer.type) {
        case "choice":
            return `${name}: ${answer.choice}${confidence}`;
        case "score":
            return `${name}: ${answer.score}${confidence}`;
        case "noul":
            return `${name}: ${
                typeof answer.noul === "number"
                    ? `${(answer.noul * 100).toFixed(1)}% likely`
                    : "unknown"
            }`;
        default:
            return `${name}: ${JSON.stringify(answer)}`;
    }
}

export function createDecideCommand() {
    return new Command("decide")
        .description(
            "Answer typed questions (choice, score, noul) about a state (stdin or --file: JSON {state, questions})",
        )
        .option("--file <path>", "Read the JSON request from a file")
        .option("--model <model>", "Decision model (default: API default)")
        .action(async (opts) => {
            let raw: string;
            try {
                raw = opts.file
                    ? readFileSync(opts.file, "utf8")
                    : await readStdin();
            } catch (error) {
                exitWithError(error);
            }
            if (!raw.trim()) {
                fail("No request provided. Pipe JSON on stdin or pass --file.");
            }
            const request = parseRequest(raw);
            const model = opts.model ?? request.model;

            try {
                const res = await fetchGen("/alpha/decisions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        state: request.state,
                        questions: request.questions,
                        ...(model ? { model } : {}),
                    }),
                });
                const data = (await res.json()) as DecisionResponse;

                if (getOutputMode() === "json") {
                    printResult(data);
                    return;
                }
                for (const [name, answer] of Object.entries(
                    data.answers ?? {},
                )) {
                    process.stdout.write(`${describeAnswer(name, answer)}\n`);
                }
                process.stderr.write(
                    `${data.model} · ${data.usage?.input_tokens ?? 0} in / ${
                        data.usage?.output_tokens ?? 0
                    } out\n`,
                );
            } catch (error) {
                exitWithError(error);
            }
        });
}
