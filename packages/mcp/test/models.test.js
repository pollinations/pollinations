import assert from "node:assert/strict";
import test from "node:test";
import {
    getModels,
    validateTextModel,
    validateVideoModel,
} from "../src/utils/models.js";

const CONTEXT = { http: { authInfo: { token: "sk_test" } } };
const PAID_VIDEO = {
    name: "prunaai/p-video",
    aliases: ["p-video"],
    paid_only: true,
};

// Gen hides paid-only models from the keyed list of a quest-only key.
function mockRegistry(t) {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (_input, init = {}) =>
        Response.json(init.headers?.Authorization ? [] : [PAID_VIDEO]);
}

test("a model missing from the key's list but public is left for Gen to judge", async (t) => {
    mockRegistry(t);

    const result = await validateVideoModel("p-video", CONTEXT);

    assert.equal(result.valid, true);
    assert.equal(result.model.name, "prunaai/p-video");
});

test("a model missing from both lists is still unknown", async (t) => {
    mockRegistry(t);

    const result = await validateVideoModel("no-such-video-model", CONTEXT);

    assert.equal(result.valid, false);
    // The key sees no video models, so suggestions come from the public list.
    assert.deepEqual(result.suggestions, ["prunaai/p-video", "p-video"]);
    assert.equal(
        result.error,
        'Unknown video model "no-such-video-model". Did you mean: prunaai/p-video, p-video?',
    );
});

test("no suggestion prompt when neither list has a model", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async () => Response.json([]);

    const result = await validateVideoModel("wan-2.2-fast", CONTEXT);

    assert.equal(result.valid, false);
    assert.deepEqual(result.suggestions, []);
    assert.equal(result.error, 'Unknown video model "wan-2.2-fast".');
});

test("a comma-separated model list is checked name by name", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async () =>
        Response.json([
            { name: "openai/gpt-5.4-nano", aliases: ["openai"] },
            { name: "deepseek/deepseek-v4.1-flash" },
        ]);

    const list = await validateTextModel(
        "openai, deepseek/deepseek-v4.1-flash",
        CONTEXT,
    );
    assert.equal(list.valid, true);
    assert.equal(list.model.name, "openai/gpt-5.4-nano");

    const trailing = await validateTextModel("openai,", CONTEXT);
    assert.equal(trailing.valid, true);

    const typo = await validateTextModel("openai,deepsek", CONTEXT);
    assert.equal(typo.valid, false);
    assert.equal(
        typo.error,
        'Unknown text model "deepsek". Did you mean: openai/gpt-5.4-nano, openai, deepseek/deepseek-v4.1-flash?',
    );
});

test("explicit model validation includes models hidden by reliability", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const model = { name: "community/example/hidden", aliases: ["hidden"] };
    globalThis.fetch = async (_input, init = {}) =>
        Response.json(
            init.headers?.["Pollinations-Model-Reliability"] === "all"
                ? [model]
                : [],
        );

    assert.deepEqual(await getModels("text", CONTEXT), []);
    const result = await validateTextModel("hidden", CONTEXT);
    assert.equal(result.valid, true);
    assert.deepEqual(result.model, model);
});
