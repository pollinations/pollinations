import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { textTools } from "../src/services/textService.js";

test("generateText accepts assistant tool calls with null content for tool-use continuation", () => {
    const shape = textTools.find(([name]) => name === "generateText")[2];
    const messages = [
        { role: "user", content: "What is the weather?" },
        {
            role: "assistant",
            content: null,
            tool_calls: [
                {
                    id: "call_1",
                    type: "function",
                    function: { name: "weather", arguments: "{}" },
                },
            ],
        },
        { role: "tool", tool_call_id: "call_1", content: "Sunny" },
    ];
    const result = z.object(shape).safeParse({ messages });
    assert.equal(
        result.success,
        true,
        "Tool-use continuation must be accepted",
    );
    assert.deepEqual(result.data.messages, messages);
});

test("generateText accepts the API's seed -1 and max reasoning effort", () => {
    const shape = textTools.find(([name]) => name === "generateText")[2];
    const parsed = z.object(shape).parse({
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
        seed: -1,
        reasoning_effort: "max",
    });
    assert.equal(parsed.seed, -1);
    assert.equal(parsed.reasoning_effort, "max");
});

test("generateText returns requested token log probabilities", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    const logprobs = {
        content: [{ token: "Hi", logprob: -0.1, top_logprobs: [] }],
    };
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  choices: [{ message: { content: "Hi" }, logprobs }],
              });
    const generateText = textTools.find(([name]) => name === "generateText")[3];
    const result = await generateText(
        {
            model: "test-model",
            messages: [{ role: "user", content: "Hi" }],
            logprobs: true,
        },
        { http: { authInfo: { token: "sk_test" } } },
    );
    assert.deepEqual(JSON.parse(result.content.at(-1).text).logprobs, logprobs);
});

test("generateText returns the refusal text of a refusal-only completion", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  choices: [
                      {
                          message: { content: null, refusal: "I can't help" },
                          finish_reason: "stop",
                      },
                  ],
              });
    const generateText = textTools.find(([name]) => name === "generateText")[3];
    const result = await generateText(
        {
            model: "test-model",
            messages: [{ role: "user", content: "Hi" }],
        },
        { http: { authInfo: { token: "sk_test" } } },
    );
    assert.equal(result.content[0].text, "I can't help");
});

test("generateText rejects a completion that ends with finish_reason error", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  choices: [
                      {
                          message: { content: "Partial answer" },
                          finish_reason: "error",
                      },
                  ],
              });
    const generateText = textTools.find(([name]) => name === "generateText")[3];
    await assert.rejects(
        generateText(
            {
                model: "test-model",
                messages: [{ role: "user", content: "Write a report" }],
            },
            { http: { authInfo: { token: "sk_test" } } },
        ),
        /Chat completion failed/,
    );
});

test("generateText labels MP3 audio with the audio/mpeg media type", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  choices: [{ message: { audio: { data: "SUQz" } } }],
              });
    const generateText = textTools.find(([name]) => name === "generateText")[3];
    const result = await generateText(
        {
            model: "test-model",
            messages: [{ role: "user", content: "Say hello" }],
            modalities: ["audio"],
            audio: { voice: "alloy", format: "mp3" },
        },
        { http: { authInfo: { token: "sk_test" } } },
    );
    // MP3's registered media type is audio/mpeg, as in audioService.test.js.
    assert.deepEqual(
        result.content.find((block) => block.type === "audio"),
        {
            type: "audio",
            mimeType: "audio/mpeg",
            data: "SUQz",
        },
    );
});

test("generateText labels pcm16 audio with the audio/pcm media type", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "test-model" }])
            : Response.json({
                  choices: [{ message: { audio: { data: "AAAA" } } }],
              });
    const generateText = textTools.find(([name]) => name === "generateText")[3];
    const result = await generateText(
        {
            model: "test-model",
            messages: [{ role: "user", content: "Say hello" }],
            modalities: ["audio"],
            audio: { voice: "alloy", format: "pcm16" },
        },
        { http: { authInfo: { token: "sk_test" } } },
    );
    assert.deepEqual(
        result.content.find((block) => block.type === "audio"),
        {
            type: "audio",
            mimeType: "audio/pcm",
            data: "AAAA",
        },
    );
});

test("generateText forwards legacy function-call history after schema parsing", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    let sent;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/text/models"))
            return Response.json([{ name: "test-model" }]);
        sent = JSON.parse(init.body);
        return Response.json({ choices: [{ message: { content: "Sunny" } }] });
    };
    const [, , shape, generateText] = textTools.find(
        ([name]) => name === "generateText",
    );
    const messages = [
        { role: "user", content: "Weather?" },
        {
            role: "assistant",
            content: null,
            function_call: { name: "weather", arguments: "{}" },
        },
        { role: "function", name: "weather", content: "Sunny" },
    ];
    const params = z.object(shape).parse({ model: "test-model", messages });
    await generateText(params, { http: { authInfo: { token: "sk_test" } } });
    assert.deepEqual(sent.messages, messages);
});

for (const [name, assistant] of [
    [
        "refusal",
        {
            role: "assistant",
            content: null,
            refusal: "Cannot answer this request.",
        },
    ],
    [
        "reasoning context accompanying a tool call",
        {
            role: "assistant",
            content: null,
            reasoning_content: "Provider context",
            tool_calls: [
                {
                    id: "call_1",
                    type: "function",
                    function: { name: "weather", arguments: "{}" },
                },
            ],
        },
    ],
    [
        "nullable provider fields",
        {
            role: "assistant",
            content: "Hello",
            refusal: null,
            reasoning_content: null,
        },
    ],
]) {
    test(`generateText preserves assistant ${name} in conversation history`, async (t) => {
        const original = globalThis.fetch;
        t.after(() => {
            globalThis.fetch = original;
        });
        let sent;
        globalThis.fetch = async (input, init) => {
            if (String(input).endsWith("/text/models"))
                return Response.json([{ name: "test-model" }]);
            sent = JSON.parse(init.body);
            return Response.json({ choices: [{ message: { content: "OK" } }] });
        };
        const [, , shape, generateText] = textTools.find(
            ([name]) => name === "generateText",
        );
        const messages = [{ role: "user", content: "Hello" }, assistant];
        if (assistant.tool_calls)
            messages.push({
                role: "tool",
                tool_call_id: "call_1",
                content: "Sunny",
            });
        else messages.push({ role: "user", content: "Continue" });
        const params = z.object(shape).parse({ model: "test-model", messages });
        await generateText(params, {
            http: { authInfo: { token: "sk_test" } },
        });
        assert.deepEqual(sent.messages, messages);
    });
}

test("generateText forwards the documented completion token limit", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    let sent;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/text/models"))
            return Response.json([{ name: "test-model" }]);
        sent = JSON.parse(init.body);
        return Response.json({ choices: [{ message: { content: "OK" } }] });
    };
    const [, , shape, generateText] = textTools.find(
        ([name]) => name === "generateText",
    );
    const schema = z.object(shape);
    const params = {
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
    };
    const context = { http: { authInfo: { token: "sk_test" } } };
    for (const limit of [128, 0]) {
        await generateText(
            schema.parse({ ...params, max_completion_tokens: limit }),
            context,
        );
        assert.equal(sent.max_completion_tokens, limit);
    }
    assert.equal(
        schema.safeParse({ ...params, max_completion_tokens: -1 }).success,
        false,
    );
});

test("generateText forwards safe", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    let sent;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/text/models"))
            return Response.json([{ name: "test-model" }]);
        sent = JSON.parse(init.body);
        return Response.json({ choices: [{ message: { content: "OK" } }] });
    };
    const [, , shape, generateText] = textTools.find(
        ([name]) => name === "generateText",
    );
    await generateText(
        z.object(shape).parse({
            model: "test-model",
            messages: [{ role: "user", content: "Hi" }],
            safe: true,
        }),
        { http: { authInfo: { token: "sk_test" } } },
    );
    assert.equal(sent.safe, true);
});

test("generateText forwards system and prompt cache fields", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    let sent;
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/text/models"))
            return Response.json([{ name: "test-model" }]);
        sent = JSON.parse(init.body);
        return Response.json({ choices: [{ message: { content: "OK" } }] });
    };
    const [, , shape, generateText] = textTools.find(
        ([name]) => name === "generateText",
    );
    const fields = {
        system: "Answer in French.",
        prompt_cache_key: "docs-v1",
        prompt_cache_options: { mode: "explicit", ttl: "30m" },
        prompt_cache_retention: "24h",
    };
    await generateText(
        z.object(shape).parse({
            model: "test-model",
            messages: [{ role: "user", content: "Hi" }],
            ...fields,
        }),
        { http: { authInfo: { token: "sk_test" } } },
    );
    for (const [key, value] of Object.entries(fields)) {
        assert.deepEqual(sent[key], value);
    }
});

test("generateText accepts max_tokens 0 like max_completion_tokens", () => {
    const shape = textTools.find(([name]) => name === "generateText")[2];
    const messages = [{ role: "user", content: "Hi" }];
    assert.equal(
        z.object(shape).safeParse({ messages, max_tokens: 0 }).success,
        true,
    );
    assert.equal(
        z.object(shape).safeParse({ messages, max_tokens: -1 }).success,
        false,
    );
});

test("generateText preserves caller metadata for endpoint agents", async (t) => {
    const original = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = original;
    });
    const [, , shape, generateText] = textTools.find(
        ([name]) => name === "generateText",
    );
    const requests = [];
    globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/text/models")) {
            return Response.json([{ name: "test-model" }]);
        }
        requests.push(JSON.parse(init.body));
        return Response.json({ choices: [{ message: { content: "Hi" } }] });
    };
    const schema = z.object(shape);
    const params = {
        model: "test-model",
        messages: [{ role: "user", content: "Hi" }],
    };
    const context = { http: { authInfo: { token: "sk_test" } } };
    const metadata = { task: "summary", locale: "pt-BR", extra: "" };
    await generateText(schema.parse({ ...params, metadata }), context);
    await generateText(schema.parse(params), context);
    assert.deepEqual(requests[0].metadata, metadata);
    assert.equal(Object.hasOwn(requests[1], "metadata"), false);
    assert.equal(
        schema.safeParse({ ...params, metadata: { task: 3 } }).success,
        false,
    );
});
