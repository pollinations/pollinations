import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createDecideCommand } from "./decide.js";

const originalStdinTTY = process.stdin.isTTY;

const request = {
    state: "A customer says the last three payouts failed.",
    questions: {
        is_urgent: { type: "noul", instructions: "Does this convey urgency?" },
        category: {
            type: "choice",
            instructions: "What is this about?",
            criteria: { billing: "money", access: null },
        },
        severity: {
            type: "score",
            instructions: "How bad is it?",
            criteria: ["none", "some", "bad"],
        },
    },
};

const response = {
    id: "dec-1",
    model: "typesafe/jev-1.14",
    provider: "typesafe",
    answers: {
        is_urgent: { type: "noul", noul: 0.84 },
        category: {
            type: "choice",
            choice: "billing",
            probabilities: { billing: 0.63, access: 0.37 },
            confidence: 0.51,
        },
        severity: {
            type: "score",
            score: 2.5,
            legend: { "0": "none", "1": "some", "2": "bad" },
            probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 },
        },
    },
    usage: { input_tokens: 517, output_tokens: 95 },
};

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
});

function prepare(json: boolean) {
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
    });
    setKeyOverride("sk_test");
    setOutputMode(json ? "json" : "human");
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        output.push(String(value));
        return true;
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json(response);
    });
    return { output, calls };
}

const ask = (args: string[]) =>
    createDecideCommand().parseAsync(args, { from: "user" });

describe("gen decide", () => {
    it("posts the request and prints every native answer", async () => {
        const { output, calls } = prepare(false);
        await ask([JSON.stringify(request)]);
        expect(calls[0].url).toBe(
            "https://gen.pollinations.ai/alpha/decisions",
        );
        expect(calls[0].body).toEqual({
            state: request.state,
            questions: request.questions,
        });
        const text = output.join("");
        expect(text).toContain("is_urgent  noul 0.84");
        expect(text).toContain("category  choice billing  confidence 0.51");
        expect(text).toContain("severity  score 2.5");
        expect(text).toContain("typesafe/jev-1.14 · 517 in / 95 out");
    });

    it("keeps question names, native answers and usage in --json", async () => {
        const { output } = prepare(true);
        await ask([JSON.stringify(request)]);
        expect(JSON.parse(output.join(""))).toEqual(response);
    });

    it("reads the request from --file and forwards --model", async () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-decide-"));
        const path = join(dir, "ask.json");
        writeFileSync(path, JSON.stringify(request));
        const { calls } = prepare(false);
        await ask(["--file", path, "--model", "typesafe/jev-2"]);
        expect(calls[0].body.model).toBe("typesafe/jev-2");
        expect(calls[0].body.state).toBe(request.state);
    });

    it("takes the model from the request when --model is absent", async () => {
        const { calls } = prepare(false);
        await ask([JSON.stringify({ ...request, model: "typesafe/jev-3" })]);
        expect(calls[0].body.model).toBe("typesafe/jev-3");
    });

    it("rejects invalid JSON without sending a request", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(ask(["{not json"])).rejects.toThrow("exit 1");
        expect(fetch).not.toHaveBeenCalled();
    });

    it("exits non-zero when the API rejects a question", async () => {
        Object.defineProperty(process.stdin, "isTTY", {
            configurable: true,
            value: true,
        });
        setKeyOverride("sk_test");
        const stderr: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr.push(String(value));
            return true;
        });
        vi.stubGlobal(
            "fetch",
            async () =>
                new Response('{"error":"choice needs criteria"}', {
                    status: 400,
                    statusText: "Bad Request",
                }),
        );
        await expect(ask([JSON.stringify(request)])).rejects.toThrow("exit 1");
        expect(stderr.join("")).toContain("400 Bad Request");
        expect(stderr.join("")).toContain("choice needs criteria");
    });
});
