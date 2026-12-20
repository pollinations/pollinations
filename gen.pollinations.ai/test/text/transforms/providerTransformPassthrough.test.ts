import { describe, expect, it } from "vitest";
import { findModelByName } from "../../../src/text/availableModels.js";

const messages = [
    {
        role: "user" as const,
        content: [
            {
                type: "text",
                text: "hi",
                cache_control: { type: "ephemeral" },
            },
        ],
    },
];

describe("provider transform passthrough", () => {
    it.each([
        "mistral-small-3.2",
        "grok",
        "grok-large",
        "grok-4.6",
        "kimi",
        "kimi-code",
        "glm",
        "deepseek/deepseek-v4.1-flash-1017",
    ])("preserves cache_control for %s", async (modelName) => {
        const transform = findModelByName(modelName)?.transform;
        if (!transform) throw new Error(`${modelName} transform missing`);

        const result = await transform(messages, {});

        expect(result.messages).toEqual(messages);
    });

    it.each([
        "qwen/qwen3.8-2.4t-a95b",
        "deepseek/deepseek-v4.1-flash-1017:fireworks",
        "moonshotai/kimi-k3",
        "moonshotai/kimi-k3:azure:fireworks",
        "nvidia/nemotron-3-ultra",
        "nvidia/nemotron-3.5-lightning",
        "z-ai/glm-5.3",
        "z-ai/glm-5.3-flash",
        "minimax/minimax-m3",
        "meta/muse-spark-open",
    ])("strips unsupported cache_control for %s", async (modelName) => {
        const transform = findModelByName(modelName)?.transform;
        if (!transform) throw new Error(`${modelName} transform missing`);

        const result = await transform(
            [
                {
                    role: "system",
                    cache_control: { type: "ephemeral" },
                    content: [
                        {
                            type: "text",
                            text: "Be terse.",
                            cache_control: { type: "ephemeral" },
                        },
                    ],
                },
                {
                    role: "tool",
                    tool_call_id: "call_1",
                    content: "Done",
                    cache_control: { type: "ephemeral" },
                },
            ],
            {},
        );

        expect(result.messages).toEqual([
            { role: "system", content: [{ type: "text", text: "Be terse." }] },
            { role: "tool", tool_call_id: "call_1", content: "Done" },
        ]);
    });

    it.each([
        ["moonshotai/kimi-k3.1-pro-highspeed", { effort: "low" }, "low"],
        ["moonshotai/kimi-k3.1-pro-highspeed", { enabled: false }, "none"],
        ["inception/mercury-3", { enabled: false }, "instant"],
    ])(
        "maps the reasoning object to reasoning_effort for %s",
        async (modelName, reasoning, effort) => {
            const transform = findModelByName(modelName)?.transform;
            if (!transform) throw new Error(`${modelName} transform missing`);

            const result = await transform([], { reasoning });

            expect(result.options.reasoning_effort).toBe(effort);
        },
    );

    it.each(["mistral", "mimo-v2.5"])(
        "does not transform %s requests",
        (modelName) => {
            expect(findModelByName(modelName)?.transform).toBeUndefined();
        },
    );
});

describe("stop parameter support", () => {
    // GPT routes (Chat and Responses), Grok 4.6/4.7 and Perplexity Sonar
    // reject `stop`, so the request must not carry it (#22426). GPT fallbacks
    // drop it too, so stop behaves the same on every GPT route.
    it.each([
        "openai",
        "openai/gpt-5.4",
        "openai/gpt-5.4-mini",
        "openai/gpt-5.4-nano",
        "openai/gpt-5-nano",
        "openai/gpt-5.3-codex",
        "openai/gpt-5.5",
        "openai/gpt-5.6-sol",
        "openai/gpt-5.6-terra",
        "openai/gpt-5.6-luna",
        "openai/gpt-6-luna",
        "openai/gpt-6.3-astra",
        "openai/gpt-5.4-nano:openai",
        "openai/gpt-5.5:aws",
        "openai/gpt-audio-mini",
        "openai/gpt-audio-1.5",
        "pollinations/midijourney",
        "pollinations/midijourney-large",
        "x-ai/grok-4.6",
        "x-ai/grok-4.7",
        "x-ai/grok-4.7:azure:datazone",
        "x-ai/grok-4.7:xai",
        "perplexity/sonar",
    ])("drops stop for %s", async (modelName) => {
        const transform = findModelByName(modelName)?.transform;
        if (!transform) throw new Error(`${modelName} transform missing`);

        const result = await transform([], {
            stop: ["STOP"],
            model: modelName,
        });

        expect(result.options.stop).toBeUndefined();
    });

    it.each(["x-ai/grok-4.3", "x-ai/grok-4.20"])(
        "keeps stop for %s",
        async (modelName) => {
            const transform = findModelByName(modelName)?.transform;
            if (!transform) throw new Error(`${modelName} transform missing`);

            const result = await transform([], {
                stop: ["STOP"],
                model: modelName,
            });

            expect(result.options.stop).toEqual(["STOP"]);
        },
    );
});
