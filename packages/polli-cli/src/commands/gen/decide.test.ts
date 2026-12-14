import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createDecideCommand } from "./decide.js";

const response = {
    id: "dec_1",
    model: "typesafe/jev-1.13",
    provider: "typesafe",
    answers: {
        team: { type: "choice", choice: "billing", confidence: 0.9 },
        urgency: { type: "score", score: 2.5, confidence: 0.8 },
        angry: { type: "noul", noul: 0.12 },
    },
    usage: { input_tokens: 10, output_tokens: 3 },
};
const request = {
    state: "My payouts have been failing for 3 days.",
    questions: {
        team: {
            type: "choice",
            instructions: "Which team?",
            criteria: { billing: null, support: null },
        },
        urgency: {
            type: "score",
            instructions: "How urgent?",
            criteria: ["low", "mid", "high"],
        },
        angry: { type: "noul", instructions: "Is the user angry?" },
    },
};
const file = join(tmpdir(), "polli-decide-test.json");

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

function prepare(json: boolean, body: unknown = request) {
    setKeyOverride("sk_test");
    setOutputMode(json ? "json" : "human");
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        output.push(String(value));
        return true;
    });
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json(response);
    });
    return { output, calls };
}

describe("gen decide", () => {
    it("posts the request file to /alpha/decisions and prints native answers", async () => {
        const { output, calls } = prepare(false);
        await createDecideCommand().parseAsync([file, "--model", "m"], {
            from: "user",
        });
        expect(calls[0].url).toContain("/alpha/decisions");
        expect(calls[0].body).toEqual({ ...request, model: "m" });
        expect(output.join("")).toBe(
            "team: billing (confidence 0.9)\nurgency: 2.5 (confidence 0.8)\nangry: 0.12\n",
        );
    });

    it("--json prints the full response with answers and usage", async () => {
        const { output } = prepare(true);
        await createDecideCommand().parseAsync([file], { from: "user" });
        expect(JSON.parse(output.join(""))).toEqual(response);
    });

    it("rejects invalid JSON before fetching", async () => {
        const { calls } = prepare(false, "{nope");
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(
            createDecideCommand().parseAsync([file], { from: "user" }),
        ).rejects.toThrow("exit 1");
        expect(calls).toHaveLength(0);
    });

    it("rejects a request without questions before fetching", async () => {
        const { calls } = prepare(false, { state: "x" });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(
            createDecideCommand().parseAsync([file], { from: "user" }),
        ).rejects.toThrow("exit 1");
        expect(calls).toHaveLength(0);
    });

    it("exits non-zero on API errors", async () => {
        prepare(false);
        vi.stubGlobal(
            "fetch",
            async () => new Response("bad", { status: 400 }),
        );
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(
            createDecideCommand().parseAsync([file], { from: "user" }),
        ).rejects.toThrow("exit 1");
    });
});
