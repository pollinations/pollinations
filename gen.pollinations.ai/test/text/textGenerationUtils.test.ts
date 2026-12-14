import { UpstreamError } from "@shared/error.ts";
import { ValidationError } from "@shared/http/validation-error.ts";
import { describe, expect, it } from "vitest";
import { throwTextError } from "../../src/text/errors.js";
import {
    normalizeOptions,
    prepareMessages,
} from "../../src/text/textGenerationUtils.js";
import type { ServiceError } from "../../src/text/types.js";

describe("prepareMessages", () => {
    it("preserves message and content-block provider extensions", () => {
        const content = [
            {
                type: "text",
                text: "big static prefix",
                cache_control: { type: "ephemeral" },
            },
        ];
        const [message] = prepareMessages([
            {
                role: "system",
                content,
                provider_option: "kept",
            },
        ]);

        expect(message.content).toBe(content);
        expect(message.provider_option).toBe("kept");
    });

    it.each(["", "   ", []])("preserves empty user content %j", (content) => {
        expect(prepareMessages([{ role: "user", content }])).toEqual([
            { role: "user", content },
        ]);
    });

    it("keeps missing tool-call content nullable", () => {
        expect(
            prepareMessages([
                {
                    role: "assistant",
                    tool_calls: [{ id: "call_1" }],
                },
            ]),
        ).toEqual([
            {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_1" }],
            },
        ]);
    });

    it("rejects invalid semantic names and drops optional invalid names", () => {
        expect(() =>
            prepareMessages([
                { role: "tool", name: "invalid name", content: "result" },
            ]),
        ).toThrow("Invalid message name for role 'tool'");
        expect(
            prepareMessages([
                { role: "user", name: "invalid name", content: "hello" },
            ]),
        ).toEqual([{ role: "user", content: "hello" }]);
    });
});

describe("local request validation", () => {
    it("keeps an empty messages array a ValidationError, not an UpstreamError", () => {
        let error: ValidationError | undefined;
        try {
            prepareMessages([]);
        } catch (e) {
            error = e as ValidationError;
        }
        expect(error).toBeInstanceOf(ValidationError);
        expect(() => throwTextError(error as ValidationError)).toThrow(error);
    });
});

describe("throwTextError", () => {
    it("reports an Azure account block as busy, without the provider's text", () => {
        let thrown: UpstreamError | undefined;
        try {
            throwTextError({
                status: 403,
                message:
                    "Your resource has been temporarily blocked because we detected behavior that may violate our content policy.",
            } as ServiceError);
        } catch (e) {
            thrown = e as UpstreamError;
        }
        expect(thrown).toBeInstanceOf(UpstreamError);
        expect(thrown?.status).toBe(503);
        expect(thrown?.message).toMatch(/busy/);
        expect(thrown?.responseBody).toBeUndefined();
        expect(thrown?.requestUrl).toBeUndefined();
    });
});

describe("normalizeOptions", () => {
    it("preserves numeric options while retaining compatibility defaults", () => {
        expect(
            normalizeOptions({
                temperature: 4,
                top_p: -1,
                presence_penalty: 3,
                frequency_penalty: -3,
                seed: 4.9,
                jsonMode: true,
            }),
        ).toEqual({
            stream: false,
            temperature: 4,
            top_p: -1,
            presence_penalty: 3,
            frequency_penalty: -3,
            seed: 4.9,
            response_format: { type: "json_object" },
        });
    });
});
