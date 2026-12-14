import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createDecideCommand } from "./decide.js";

const originalStdinTTY = process.stdin.isTTY;
const originalStdin = process.stdin;

const request = {
    state: "My payouts have been failing for 3 days.",
    questions: {
        priority: {
            type: "choice",
            instructions: "How urgent is this?",
            criteria: { high: "handle now", low: "next week" },
        },
        severity: {
            type: "score",
            instructions: "How bad is it?",
            criteria: ["fine", "annoying", "broken", "critical"],
        },
        urgent: {
            type: "noul",
            instructions: "Does this convey urgency?",
        },
    },
};

const response = {
    id: "dec_1",
    model: "typesafe/jev-1.13",
    provider: "typesafe",
    answers: {
        priority: {
            type: "choice",
            choice: "high",
            probabilities: { high: 0.8, low: 0.2 },
            confidence: 0.8,
        },
        severity: {
            type: "score",
            score: 3,
            legend: { 3: "critical" },
            probabilities: { 3: 1 },
            confidence: 0.7,
        },
        urgent: { type: "noul", noul: 0.83 },
    },
    usage: { input_tokens: 42, output_tokens: 7 },
};

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    Object.defineProperty(process, "stdin", {
        configurable: true,
        value: originalStdin,
    });
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
});

function prepare({ json = false, body = JSON.stringify(request) } = {}) {
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
    });
    setKeyOverride("sk_test");
    setOutputMode(json ? "json" : "human");
    const stdout: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        stdout.push(String(value));
        return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return Response.json(response);
    });
    Object.defineProperty(process, "stdin", {
        configurable: true,
        value: Readable.from([Buffer.from(body)]),
    });
    return { stdout, calls };
}

describe("gen decide", () => {
    it("posts state, questions and model to /alpha/decisions", async () => {
        const { calls } = prepare();
        await createDecideCommand().parseAsync(
            ["--model", "typesafe/jev-1.14"],
            { from: "user" },
        );
        expect(calls[0].url).toContain("/alpha/decisions");
        expect(calls[0].body).toEqual({
            state: request.state,
            questions: request.questions,
            model: "typesafe/jev-1.14",
        });
    });

    it("prints one readable line per question", async () => {
        const { stdout } = prepare();
        await createDecideCommand().parseAsync([], { from: "user" });
        expect(stdout.join("")).toBe(
            "priority: high (confidence 80.0%)\n" +
                "severity: 3 (confidence 70.0%)\n" +
                "urgent: 83.0% likely\n",
        );
    });

    it("--json keeps question names, native answers and usage", async () => {
        const { stdout } = prepare({ json: true });
        await createDecideCommand().parseAsync([], { from: "user" });
        expect(JSON.parse(stdout.join(""))).toEqual(response);
    });

    it("rejects invalid JSON before fetching", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const { stdout } = prepare({ body: "{not json" });
        await expect(
            createDecideCommand().parseAsync([], { from: "user" }),
        ).rejects.toThrow("exit 1");
        expect(fetch).not.toHaveBeenCalled();
        expect(stdout.join("")).toBe("");
    });

    it("rejects a request without questions before fetching", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        prepare({ body: JSON.stringify({ state: "no questions here" }) });
        await expect(
            createDecideCommand().parseAsync([], { from: "user" }),
        ).rejects.toThrow("exit 1");
        expect(fetch).not.toHaveBeenCalled();
    });

    it("reports an API error with a non-zero exit code", async () => {
        prepare();
        vi.stubGlobal("fetch", async () =>
            Response.json(
                { error: { message: "Invalid decision model" } },
                { status: 400 },
            ),
        );
        await expect(
            createDecideCommand().parseAsync([], { from: "user" }),
        ).rejects.toThrow("exit 1");
    });
});
