import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { decisionTools } from "../src/services/decisionService.js";

test("decisionTools exposes a decide tool", () => {
    const tool = decisionTools.find(([name]) => name === "decide");
    assert.ok(tool, "decide tool must exist");
    const [, , shape] = tool;
    const schema = z.object(shape);
    const parsed = schema.parse({
        state: { topic: "bees" },
        questions: { isUseful: { type: "noul" } },
    });
    assert.deepEqual(parsed.state, { topic: "bees" });
});

test("decide posts to /alpha/decisions and returns answers", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(input);
        assert.equal(url.pathname, "/alpha/decisions");
        assert.equal(init.method, "POST");
        return Response.json({
            answers: { isUseful: { type: "noul", noul: 0.9 } },
            usage: { input_tokens: 1, output_tokens: 1 },
        });
    };
    const context = { http: { authInfo: { token: "sk_test" } } };
    const [, , shape, run] = decisionTools.find(([name]) => name === "decide");
    const args = z.object(shape).parse({
        state: { topic: "bees" },
        questions: { isUseful: { type: "noul" } },
    });
    const result = await run(args, context);
    assert.equal(result.content[0].type, "text");
    const parsed = JSON.parse(result.content[0].text);
    assert.ok(parsed.answers.isUseful);
});
