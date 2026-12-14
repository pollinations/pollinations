import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createDecideCommand } from "./decide.js";

const request = {
    state: "I was charged twice",
    questions: {
        team: {
            type: "choice",
            instructions: "Which team?",
            criteria: { billing: null, support: null },
        },
        urgency: {
            type: "score",
            instructions: "How urgent?",
            criteria: ["low", "medium", "high"],
        },
        refund: { type: "noul", instructions: "A refund is due" },
    },
};
const response = {
    id: "dec_1",
    model: "server-model",
    provider: "test",
    answers: {
        team: {
            type: "choice",
            choice: "billing",
            probabilities: { billing: 0.97, support: 0.03 },
            confidence: 0.94,
        },
        urgency: {
            type: "score",
            score: 1.5,
            legend: { 0: "low", 1: "medium", 2: "high" },
            probabilities: { 0: 0, 1: 0.5, 2: 0.5 },
            confidence: 0.6,
        },
        refund: { type: "noul", noul: 0.88 },
    },
    usage: { input_tokens: 80, output_tokens: 0 },
};

const originalStdin = process.stdin;
let dir: string;
let stdout: string;
let stderr: string;
let requests: { url: string; body: unknown }[];

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "polli-decide-"));
    stdout = "";
    stderr = "";
    requests = [];
    setKeyOverride("sk_test");
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        stdout += value;
        return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((value) => {
        stderr += value;
        return true;
    });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json(response);
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    pipe(originalStdin);
    rmSync(dir, { recursive: true, force: true });
});

const pipe = (value: unknown) =>
    Object.defineProperty(process, "stdin", { configurable: true, value });
const pipeText = (text: string) => pipe(Readable.from([Buffer.from(text)]));
const run = (...args: string[]) =>
    createDecideCommand().parseAsync(args, { from: "user" });
const save = (text: string) => {
    const path = join(dir, "request.json");
    writeFileSync(path, text);
    return path;
};

describe("gen decide", () => {
    it("sends a request file and prints one readable answer per question", async () => {
        await run(save(JSON.stringify(request)));

        expect(requests).toEqual([
            {
                url: "https://gen.pollinations.ai/alpha/decisions",
                body: request,
            },
        ]);
        // Answers only on stdout; model/usage go to stderr for pipes.
        expect(stdout).toBe(
            "team: billing (94% confident)\nurgency: 1.5 of 2 (60% confident)\nrefund: 88% true\n",
        );
        expect(stderr).toContain("server-model");
        expect(stderr).toContain("80 in / 0 out");
    });

    it("reads stdin, and --model overrides the model of the request", async () => {
        pipeText(JSON.stringify({ ...request, model: "jev" }));
        await run("--model", "microsoft/microsoft-decision-1.1");

        expect(requests[0].body).toEqual({
            ...request,
            model: "microsoft/microsoft-decision-1.1",
        });
    });

    it("reads stdin when the file argument is -", async () => {
        pipeText(JSON.stringify(request));
        await run("-");

        expect(requests[0].body).toEqual(request);
    });

    it("passes the request through untouched without --model", async () => {
        const withModel = { ...request, model: "typesafe/jev-1.13" };
        await run(save(JSON.stringify(withModel)));

        expect(requests[0].body).toEqual(withModel);
    });

    it("--json prints the native response with names, answers and usage", async () => {
        setOutputMode("json");
        await run(save(JSON.stringify(request)));

        expect(JSON.parse(stdout)).toEqual(response);
        expect(stderr).toBe("");
    });

    it.each([
        ["", "No request provided"],
        ["{oops", "Invalid JSON in the request"],
        ["[]", "must be a JSON object"],
        ['{"questions":{"q":{"type":"noul","instructions":"x"}}}', '"state"'],
        ['{"state":"x"}', '"questions"'],
        ['{"state":"x","questions":{}}', '"questions"'],
    ])(
        "rejects the request %j before calling the API",
        async (text, message) => {
            pipeText(text);

            await expect(run()).rejects.toThrow("exit 1");
            expect(stderr).toContain(message);
            expect(requests).toEqual([]);
        },
    );

    it("reports a missing file and a directory", async () => {
        await expect(run(join(dir, "missing.json"))).rejects.toThrow("exit 1");
        expect(stderr).toContain("File not found");

        stderr = "";
        await expect(run(dir)).rejects.toThrow("exit 1");
        expect(stderr).toContain("Not a file");
        expect(requests).toEqual([]);
    });

    it("reports an API error", async () => {
        vi.stubGlobal("fetch", async () =>
            Response.json(
                { error: { message: "questions: Required" } },
                { status: 400 },
            ),
        );
        await expect(run(save(JSON.stringify(request)))).rejects.toThrow(
            "exit 1",
        );
        expect(stderr).toContain("questions: Required");
        expect(stdout).toBe("");
    });

    it.each([[null], [{}], [{ answers: "nope" }]])(
        "reports a response without answers: %j",
        async (body) => {
            vi.stubGlobal("fetch", async () => Response.json(body));
            await expect(run(save(JSON.stringify(request)))).rejects.toThrow(
                "exit 1",
            );
            expect(stderr).toContain("Invalid decision response");
            expect(stdout).toBe("");
        },
    );
});
