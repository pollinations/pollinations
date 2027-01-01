import { describe, expect, it } from "vitest";
import {
    functionOutputText,
    ResponseFunctionCallOutputSchema,
} from "./response-function-items.ts";

function outputItem(output: unknown) {
    return {
        type: "function_call_output",
        call_id: "call_1",
        output,
    };
}

describe("ResponseFunctionCallOutputSchema", () => {
    it("accepts input_text parts with string text", () => {
        const parsed = ResponseFunctionCallOutputSchema.safeParse(
            outputItem([
                { type: "input_text", text: "hello " },
                { type: "input_text", text: "world" },
            ]),
        );

        expect(parsed.success).toBe(true);
        if (parsed.success) {
            expect(functionOutputText(parsed.data.output)).toBe(
                "hello world",
            );
        }
    });

    it("still accepts non-text parts through the loose fallback", () => {
        const parsed = ResponseFunctionCallOutputSchema.safeParse(
            outputItem([{ type: "input_image", image_url: "data:x" }]),
        );

        expect(parsed.success).toBe(true);
        if (parsed.success) {
            expect(functionOutputText(parsed.data.output)).toBe("");
        }
    });

    it("rejects malformed input_text parts", () => {
        const malformedOutputs: unknown[] = [
            [{ type: "input_text" }],
            [{ type: "input_text", text: null }],
            [{ type: "input_text", text: { ok: true } }],
            [{ type: "input_text", text: 42 }],
        ];

        for (const output of malformedOutputs) {
            expect(
                ResponseFunctionCallOutputSchema.safeParse(
                    outputItem(output),
                ).success,
            ).toBe(false);
        }
    });
});

describe("functionOutputText", () => {
    it("does not turn a malformed part into text", () => {
        const malformed = [
            { type: "input_text" },
            { type: "input_text", text: null },
            { type: "input_text", text: { ok: true } },
        ] as unknown as Parameters<typeof functionOutputText>[0];

        expect(functionOutputText(malformed)).toBe("");
    });
});
