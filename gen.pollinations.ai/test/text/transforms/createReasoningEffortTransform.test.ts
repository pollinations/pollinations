import { describe, expect, it } from "vitest";
import { findModelByName } from "../../../src/text/availableModels.js";
import {
    createReasoningEffortTransform,
    remapReasoningEffort,
} from "../../../src/text/transforms/createReasoningEffortTransform.js";
import { resolveModelConfig } from "../../../src/text/utils/modelResolver.js";

describe("createReasoningEffortTransform — toggle", () => {
    const toggle = createReasoningEffortTransform("toggle");

    it("normalizes minimal to none (Fireworks rejects minimal)", async () => {
        const { options } = await toggle([], { reasoning_effort: "minimal" });
        expect(options.reasoning_effort).toBe("none");
    });

    it("passes none through unchanged", async () => {
        const { options } = await toggle([], { reasoning_effort: "none" });
        expect(options.reasoning_effort).toBe("none");
    });

    it("leaves on-levels untouched", async () => {
        const { options } = await toggle([], { reasoning_effort: "high" });
        expect(options.reasoning_effort).toBe("high");
    });

    it("is a no-op when nothing reasoning-related is set", async () => {
        const { options } = await toggle([], { temperature: 0.5 });
        expect(options.reasoning_effort).toBeUndefined();
        expect(options.temperature).toBe(0.5);
    });
});

describe("createReasoningEffortTransform — mandatory", () => {
    const mandatory = createReasoningEffortTransform("mandatory");

    it("drops none (model rejects it, reasoning stays on)", async () => {
        const { options } = await mandatory([], { reasoning_effort: "none" });
        expect(options.reasoning_effort).toBeUndefined();
    });

    it("maps minimal to low", async () => {
        const { options } = await mandatory([], {
            reasoning_effort: "minimal",
        });
        expect(options.reasoning_effort).toBe("low");
    });

    it("keeps low/medium/high", async () => {
        const { options } = await mandatory([], { reasoning_effort: "medium" });
        expect(options.reasoning_effort).toBe("medium");
    });

    it("normalizes xhigh to high", async () => {
        const { options } = await mandatory([], { reasoning_effort: "xhigh" });
        expect(options.reasoning_effort).toBe("high");
    });

    it("normalizes max to high (mandatory models top out at high)", async () => {
        const { options } = await mandatory([], { reasoning_effort: "max" });
        expect(options.reasoning_effort).toBe("high");
    });
});

describe("createReasoningEffortTransform — strip", () => {
    const strip = createReasoningEffortTransform("strip");

    it("removes reasoning_effort entirely", async () => {
        const { options } = await strip([], {
            reasoning_effort: "high",
            temperature: 0.7,
        });
        expect(options.reasoning_effort).toBeUndefined();
        expect(options.temperature).toBe(0.7);
    });

    it("passes messages through untouched", async () => {
        const messages = [{ role: "user" as const, content: "hi" }];
        const { messages: result } = await strip(messages, {
            reasoning_effort: "high",
        });
        expect(result).toBe(messages);
    });
});

describe("reasoning_effort model wiring", () => {
    it("leaves Inkling reasoning and tool schemas to Vercel", async () => {
        const messages = [{ role: "user" as const, content: "hi" }];
        const options = {
            reasoning_effort: "none",
            reasoning: { effort: "high" },
        };
        const result = await findModelByName("inkling")?.transform?.(
            messages,
            options,
        );
        expect(result?.options).toEqual(options);
    });

    it.each([
        "glm",
        "kimi",
        "kimi-k3",
        "deepseek",
        "qwen-large",
        "qwen3.7-flash",
        "qwen/qwen3.8-flash",
        "qwen3.8-27b",
        "nemotron",
        "nemotron-3.5-lightning",
        "minimax",
        "muse-glimmer",
    ])(
        "disables thinking via reasoning_effort=none on %s",
        async (modelName) => {
            const transform = findModelByName(modelName)?.transform;
            if (!transform) throw new Error(`${modelName} transform missing`);
            const { options } = await transform(
                [{ role: "user", content: "hi" }],
                {
                    reasoning_effort: "none",
                },
            );
            expect(options.reasoning_effort).toBe("none");
        },
    );

    it.each([
        "glm-5.3",
        "z-ai/glm-5.3-flash",
        "z-ai/glm-5.3-flashx",
        "minimax-m2.7",
        "step-flash",
        "qwen3.8-2.4t-a95b",
        "kimi-code",
        "meta/muse-spark-open",
        "meta/muse-spark-open:vercel:baseten",
    ])("drops off-value on mandatory-reasoning model %s", async (modelName) => {
        const transform = findModelByName(modelName)?.transform;
        if (!transform) throw new Error(`${modelName} transform missing`);
        const { options } = await transform([{ role: "user", content: "hi" }], {
            reasoning_effort: "none",
        });
        expect(options.reasoning_effort).toBeUndefined();
    });

    it("turns off DeepSeek V4 Pro reasoning on the fallback via reasoning.enabled", async () => {
        const transform = findModelByName(
            "deepseek/deepseek-v4-pro:vercel:alibaba",
        )?.transform;
        if (!transform) throw new Error("fallback transform missing");
        const { options } = await transform([], {
            reasoning: { enabled: false },
        });
        expect(options.reasoning_effort).toBe("none");
    });

    it.each([
        [{}, "high"],
        [{ reasoning_effort: "low" }, "low"],
        [{ reasoning_effort: "none" }, "none"],
        [{ reasoning: { enabled: false } }, "none"],
        [{ reasoning: { effort: "max" } }, "max"],
        // DeepInfra ignores a forced tool while reasoning is on.
        [{ tool_choice: "required" }, "none"],
        [{ reasoning_effort: "high", tool_choice: "required" }, "none"],
        [{ tool_choice: "auto" }, "high"],
    ])("sends DeepSeek V4 Pro %j as effort %s", async (supplied, expected) => {
        const transform = findModelByName(
            "deepseek/deepseek-v4-pro",
        )?.transform;
        if (!transform) throw new Error("DeepSeek V4 Pro transform missing");
        const { options } = await transform([], supplied);
        expect(options.reasoning_effort).toBe(expected);
    });

    it.each([
        "z-ai/glm-5.4:openrouter:primeintellect",
        "reflection/beam-1.0:openrouter",
    ])("sends reasoning off as low on %s", async (model) => {
        const transform = findModelByName(model)?.transform;
        if (!transform) throw new Error(`${model} transform missing`);
        const send = async (supplied: Record<string, unknown>) => {
            const result = await transform([], { model, ...supplied });
            const { options } = resolveModelConfig([], result.options);
            return [options.reasoning_effort, options.reasoning];
        };

        expect(await send({ reasoning_effort: "none" })).toEqual([
            "low",
            undefined,
        ]);
        expect(await send({ reasoning: { effort: "none" } })).toEqual([
            "low",
            {},
        ]);
        // Hidden reasoning stays hidden; a budget sent with off is dropped.
        expect(
            await send({
                reasoning: { enabled: false, exclude: true, max_tokens: 1024 },
            }),
        ).toEqual(["low", { exclude: true }]);
        expect(
            await send({
                reasoning_effort: "none",
                reasoning: { max_tokens: 1024, exclude: true },
            }),
        ).toEqual(["low", { exclude: true }]);
        // Off wins over a conflicting level, whichever field carries it.
        expect(
            await send({
                reasoning_effort: "none",
                reasoning: { effort: "high" },
            }),
        ).toEqual(["low", {}]);
        expect(
            await send({
                reasoning_effort: "high",
                reasoning: { effort: "none" },
            }),
        ).toEqual(["low", {}]);
        // Everything else is accepted and unchanged.
        expect(await send({ reasoning: { effort: "xhigh" } })).toEqual([
            undefined,
            { effort: "xhigh" },
        ]);
        expect(await send({ reasoning_effort: "max" })).toEqual([
            "max",
            undefined,
        ]);
        expect(await send({})).toEqual([undefined, undefined]);
    });

    it.each([
        ["openai/gpt-5.4", "max", "xhigh"],
        ["openai/gpt-5-nano", "max", "high"],
        ["openai/gpt-5-nano:openrouter:azure", "max", "high"],
        ["pollinations/midijourney", "max", "xhigh"],
        ["openai/gpt-6-sol", "none", "none"],
        ["openai/gpt-6.2-astra", "none", "low"],
        ["openai/gpt-6.2-sol", "none", "low"],
    ])("resolves effort on %s from %s to %s", (model, supplied, expected) => {
        const { options } = resolveModelConfig([], {
            model,
            reasoning_effort: supplied,
        });
        expect(options.reasoning_effort).toBe(expected);
    });

    it.each(["mistral-large", "llama", "qwen-coder"])(
        "strips reasoning_effort on non-reasoning model %s",
        async (modelName) => {
            const transform = findModelByName(modelName)?.transform;
            if (!transform) throw new Error(`${modelName} transform missing`);
            const { options } = await transform(
                [{ role: "user", content: "hi" }],
                {
                    reasoning_effort: "high",
                },
            );
            expect(options.reasoning_effort).toBeUndefined();
        },
    );

    it("passes Command A+ requests through without a model-specific transform", () => {
        expect(findModelByName("command-a-plus")?.transform).toBeUndefined();
    });
});

describe("direct Novita Ling reasoning controls", () => {
    const transform = findModelByName("inclusionai/ling-3.1-flash")?.transform;
    it("maps explicit off and on requests to the native thinking switch", async () => {
        const off = await transform?.([], {
            reasoning_effort: "none",
            max_tokens: 128,
        });
        const on = await transform?.([], { reasoning_effort: "high" });
        expect(off?.options).toMatchObject({
            enable_thinking: false,
            max_tokens: 128,
            separate_reasoning: true,
        });
        expect(on?.options.enable_thinking).toBe(true);
        expect(off?.options).not.toHaveProperty("reasoning_effort");
    });
    it("preserves explicit reasoning visibility and leaves the default thinking mode alone", async () => {
        const result = await transform?.([], {
            reasoning: { enabled: false, exclude: true },
        });
        expect(result?.options).toMatchObject({
            enable_thinking: false,
            separate_reasoning: true,
            reasoning: { enabled: false, exclude: true },
        });
        expect(result?.options.reasoning).toEqual({
            enabled: false,
            exclude: true,
        });
        const untouched = await transform?.([], {});
        expect(untouched?.options.enable_thinking).toBeUndefined();
    });
});

describe("remapReasoningEffort", () => {
    const remap = remapReasoningEffort({ max: "xhigh" });

    it("rewrites a rejected value, case-insensitively", async () => {
        const { options } = await remap([], { reasoning_effort: "MAX" });
        expect(options.reasoning_effort).toBe("xhigh");
    });

    it("leaves other values and an omitted field alone", async () => {
        const high = await remap([], { reasoning_effort: "high" });
        expect(high.options.reasoning_effort).toBe("high");
        const omitted = await remap([], { temperature: 0.5 });
        expect(omitted.options).toEqual({ temperature: 0.5 });
    });
});

describe("reasoning_effort levels providers reject (#19784)", () => {
    it.each([
        ["openai/gpt-5.4-nano", "max", "xhigh"],
        ["openai/gpt-5.4-mini", "max", "xhigh"],
        ["openai/gpt-5.3-codex", "max", "xhigh"],
        ["openai/gpt-5.5", "max", "xhigh"],
        ["pollinations/midijourney-large", "max", "xhigh"],
        ["openai/gpt-6.1-sol", "none", "low"],
        ["openai/gpt-6-astra", "none", "low"],
        ["openai/gpt-oss-20b", "none", "low"],
        ["openai/gpt-oss-20b", "xhigh", "high"],
        ["openai/gpt-oss-20b", "max", "high"],
        ["x-ai/grok-4.6", "none", "low"],
        ["x-ai/grok-4.6", "max", "xhigh"],
        ["x-ai/grok-4.3", "max", "xhigh"],
        ["x-ai/grok-4.20", "max", "xhigh"],
        ["moonshotai/kimi-k2.6", "xhigh", "max"],
        ["deepseek/deepseek-v4.1-flash-1017", "low", "high"],
        ["deepseek/deepseek-v4.1-flash-1017", "medium", "high"],
        ["deepseek/deepseek-v4.1-flash-1017", "xhigh", "max"],
        ["deepseek/deepseek-v4.1-flash-1017", "minimal", "none"],
        ["deepseek/deepseek-v4.1-flash-1017", "NONE", "none"],
    ])("%s sends %s as %s", async (modelName, sent, expected) => {
        const transform = findModelByName(modelName)?.transform;
        if (!transform) throw new Error(`${modelName} transform missing`);
        const transformed = await transform([{ role: "user", content: "hi" }], {
            model: modelName,
            reasoning_effort: sent,
        });
        const { options } = resolveModelConfig(
            transformed.messages,
            transformed.options,
        );
        expect(options.reasoning_effort).toBe(expected);
    });
});
