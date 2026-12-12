import assert from "node:assert/strict";
import test from "node:test";
import { textTools } from "../src/services/textService.js";

const generateText = textTools.find(([name]) => name === "generateText")[3];
const params = {
    model: "test-model",
    messages: [{ role: "user", content: "Hi" }],
};
const context = { http: { authInfo: { token: "sk_test" } } };

for (const [name, payload, expected] of [
    ["object", { error: { message: "Provider failed" } }, /Provider failed/],
    ["string", { error: "Provider unavailable" }, /Provider unavailable/],
    [
        "partial",
        {
            error: { message: "Provider failed" },
            choices: [{ message: { content: "Partial" } }],
        },
        /Provider failed/,
    ],
]) {
    test(`generateText rejects a top-level ${name} error in HTTP 200`, async (t) => {
        const original = globalThis.fetch;
        t.after(() => {
            globalThis.fetch = original;
        });
        globalThis.fetch = async (input) =>
            String(input).endsWith("/text/models")
                ? Response.json([{ name: "test-model" }])
                : Response.json(payload);
        await assert.rejects(generateText(params, context), expected);
    });
}

test("generateText preserves a successful response with null error", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  error: null,
                  choices: [{ message: { content: "Hello" } }],
              });
    const response = await generateText(params, context);
    assert.equal(response.content[0].text, "Hello");
});
