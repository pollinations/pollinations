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
    model: string;
    answers: Record<string, DecisionAnswer>;
    usage: { input_tokens: number; output_tokens: number };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** "is_urgent  noul 0.84" — the same native answer, without JSON noise. */
const describe = (answer: DecisionAnswer) => {
    if (answer.type === "choice") return `choice ${answer.choice}`;
    if (answer.type === "score") return `score ${answer.score}`;
    return `noul ${answer.noul}`;
};

export function createDecideCommand() {
    return new Command("decide")
        .description(
            "Ask a decision model typed questions about a state (choice, score, noul)",
        )
        .argument(
            "[request]",
            'JSON request: {"state": "...", "questions": {...}}',
        )
        .option("--file <path>", "Read the JSON request from a file")
        .option("--model <model>", "Decision model")
        .action(async (requestArg: string | undefined, opts) => {
            if (opts.file && requestArg) {
                fail("Pass a request argument or --file, not both.");
            }
            const source = opts.file
                ? readRequest(opts.file)
                : (requestArg ?? (await readStdin()));
            if (!source.trim()) {
                fail(
                    "No request. Pass JSON, use --file <path>, or pipe it via stdin.",
                );
            }

            const request = parseRequest(source);

            // The server validates each question; a wrong one comes back as a
            // 4xx that exitWithError prints verbatim.
            const body = {
                state: request.state,
                questions: request.questions,
                model: opts.model ?? request.model,
            };

            try {
                const res = await fetchGen("/alpha/decisions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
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
                            : `  confidence ${answer.confidence.toFixed(2)}`;
                    process.stdout.write(
                        `${name}  ${describe(answer)}${confidence}\n`,
                    );
                }
                process.stdout.write(
                    `${data.model} · ${data.usage.input_tokens} in / ${data.usage.output_tokens} out\n`,
                );
            } catch (error) {
                exitWithError(error);
            }
        });
}

function parseRequest(source: string) {
    let raw: unknown;
    try {
        raw = JSON.parse(source);
    } catch (error) {
        return fail("Request is not valid JSON", error);
    }
    if (!isObject(raw)) {
        return fail(
            'Request must be a JSON object: {"state": ..., "questions": {...}}.',
        );
    }
    if (raw.state === undefined) {
        return fail("Request needs state: the facts to decide on.");
    }
    if (!isObject(raw.questions) || !Object.keys(raw.questions).length) {
        return fail("Request needs questions: an object of named questions.");
    }
    return {
        state: raw.state,
        questions: raw.questions,
        model: typeof raw.model === "string" ? raw.model : undefined,
    };
}

function readRequest(path: string) {
    try {
        return readFileSync(path, "utf-8");
    } catch (error) {
        return fail(`Cannot read ${path}`, error);
    }
}
