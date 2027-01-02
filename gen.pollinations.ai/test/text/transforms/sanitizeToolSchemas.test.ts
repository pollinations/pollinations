import { describe, expect, it } from "vitest";
import { findModelByName } from "../../../src/text/availableModels.js";
import { sanitizeToolSchemas } from "../../../src/text/transforms/sanitizeToolSchemas.js";

type FunctionTool = {
    function?: {
        name?: string;
        parameters?: unknown;
    };
};

describe("sanitizeToolSchemas", () => {
    const transform = sanitizeToolSchemas;

    it("removes unsupported bounds while preserving supported schema fields", async () => {
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: {
                                count: {
                                    type: "integer",
                                    exclusiveMinimum: 0,
                                    exclusiveMaximum: 100,
                                    default: 10,
                                },
                            },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            properties: {
                count: Record<string, unknown>;
            };
        };

        expect(params.properties.count.exclusiveMinimum).toBeUndefined();
        expect(params.properties.count.exclusiveMaximum).toBeUndefined();
        expect(params.properties.count.type).toBe("integer");
        expect(params.properties.count.default).toBe(10);
    });

    it("sanitizes nested object and array schemas", async () => {
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: {
                                nested: {
                                    type: "object",
                                    properties: {
                                        value: {
                                            type: "number",
                                            exclusiveMinimum: 0,
                                        },
                                    },
                                },
                                items: {
                                    type: "array",
                                    items: {
                                        type: "number",
                                        exclusiveMaximum: 100,
                                    },
                                },
                            },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            properties: {
                nested: { properties: { value: Record<string, unknown> } };
                items: { items: Record<string, unknown> };
            };
        };

        expect(
            params.properties.nested.properties.value.exclusiveMinimum,
        ).toBeUndefined();
        expect(params.properties.nested.properties.value.type).toBe("number");
        expect(params.properties.items.items.exclusiveMaximum).toBeUndefined();
        expect(params.properties.items.items.type).toBe("number");
    });

    it("gives arrays without items an any-item schema Vertex accepts", async () => {
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: { sheets: { type: "array" } },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        expect(tools[0].function?.parameters).toEqual({
            type: "object",
            properties: { sheets: { type: "array", items: {} } },
        });
    });

    it("keeps literal default and example values untouched", async () => {
        const literalDefault = {
            host: "localhost",
            port: 8080,
            type: "array",
        };
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: {
                                config: {
                                    type: "object",
                                    properties: {
                                        host: { type: "string" },
                                        port: { type: "number" },
                                    },
                                    default: literalDefault,
                                    example: {
                                        type: "array",
                                        label: "keep me",
                                    },
                                },
                            },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            properties: {
                config: Record<string, unknown>;
            };
        };

        expect(params.properties.config.default).toEqual(literalDefault);
        expect(params.properties.config.default).not.toBe(literalDefault);
        expect(params.properties.config.default).not.toHaveProperty("items");
        expect(params.properties.config.example).toEqual({
            type: "array",
            label: "keep me",
        });
    });

    it("keeps object values in enum untouched", async () => {
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: {
                                preset: {
                                    type: "object",
                                    enum: [
                                        { role: "admin", level: 1 },
                                        { type: "array" },
                                    ],
                                },
                            },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            properties: {
                preset: { enum: Record<string, unknown>[] };
            };
        };

        expect(params.properties.preset.enum).toEqual([
            { role: "admin", level: 1 },
            { type: "array" },
        ]);
        expect(params.properties.preset.enum[1]).not.toHaveProperty("items");
    });

    it("preserves own __proto__ keys in literal data", async () => {
        const literal = { ["__proto__"]: { label: "keep me" } };
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            default: literal,
                            example: literal,
                            enum: [literal],
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            default: typeof literal;
            example: typeof literal;
            enum: (typeof literal)[];
        };

        for (const value of [params.default, params.example, ...params.enum]) {
            expect(Object.hasOwn(value, "__proto__")).toBe(true);
            expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
            expect(value).toEqual(literal);
            expect(value).not.toBe(literal);
            expect(value["__proto__"]).not.toBe(literal["__proto__"]);
        }
    });

    it("removes unsupported schema properties", async () => {
        const result = await transform([], {
            tools: [
                {
                    type: "function",
                    function: {
                        name: "test",
                        parameters: {
                            type: "object",
                            properties: {
                                config: {
                                    type: "object",
                                    patternProperties: {
                                        "^x-": { type: "string" },
                                    },
                                },
                                value: {
                                    type: "string",
                                    customExtension: true,
                                    "x-custom": "foo",
                                },
                            },
                        },
                    },
                },
            ],
        });

        const tools = result.options.tools as FunctionTool[];
        const params = tools[0].function?.parameters as {
            properties: {
                config: Record<string, unknown>;
                value: Record<string, unknown>;
            };
        };

        expect(params.properties.config.patternProperties).toBeUndefined();
        expect(params.properties.value.customExtension).toBeUndefined();
        expect(params.properties.value["x-custom"]).toBeUndefined();
        expect(params.properties.value.type).toBe("string");
    });

    it("passes through tools without parameters and preserves messages", async () => {
        const messages = [{ role: "user" as const, content: "test" }];
        const result = await transform(messages, {
            tools: [
                {
                    type: "function",
                    function: { name: "simple_tool" },
                },
            ],
        });

        expect(result.messages).toEqual(messages);
        const tools = result.options.tools as FunctionTool[];
        expect(tools[0].function?.name).toBe("simple_tool");
        expect((await transform(messages, {})).options.tools).toBeUndefined();
    });

    it("sanitizes schemas for direct Vertex and its OpenRouter fallback", async () => {
        const tools = [
            {
                type: "function",
                function: {
                    name: "bounded_value",
                    parameters: {
                        type: "object",
                        properties: {
                            value: { type: "number", exclusiveMinimum: 0 },
                        },
                    },
                },
            },
        ];
        const vertexTransform = findModelByName("gemini-search")?.transform;
        const openRouterTransform = findModelByName(
            "google/gemini-3.7-flash:openrouter:vertex-global",
        )?.transform;
        if (!vertexTransform || !openRouterTransform) {
            throw new Error("Gemini transforms missing");
        }

        const vertex = await vertexTransform([], { tools });
        const openRouter = await openRouterTransform([], { tools });
        const vertexTool = vertex.options.tools?.[0] as
            | FunctionTool
            | undefined;
        const openRouterTool = openRouter.options.tools?.[0] as
            | FunctionTool
            | undefined;

        expect(vertexTool?.function?.parameters).not.toHaveProperty(
            "properties.value.exclusiveMinimum",
        );
        expect(openRouterTool?.function?.parameters).not.toHaveProperty(
            "properties.value.exclusiveMinimum",
        );
    });
});
