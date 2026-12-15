import { describe, expect, it } from "vitest";
import { wrapChatResponse } from "./extras.js";

describe("wrapChatResponse", () => {
    it("does not crash when choices is missing", () => {
        const response = {
            id: "chatcmpl-1",
            object: "chat.completion" as const,
            created: 1,
            model: "test-model",
            choices: [],
        };

        const wrapped = wrapChatResponse(response);

        expect(wrapped.text).toBe("");
        expect(wrapped.actualModel).toBe("test-model");
    });

    it("preserves an empty assistant message", () => {
        const response = {
            id: "chatcmpl-2",
            object: "chat.completion" as const,
            created: 2,
            model: "test-model",
            choices: [
                {
                    index: 0,
                    message: {
                        role: "assistant" as const,
                        content: "",
                        refusal: "should not replace empty content",
                    },
                    finish_reason: "stop" as const,
                },
            ],
        };

        const wrapped = wrapChatResponse(response);

        expect(wrapped.text).toBe("");
    });
});
