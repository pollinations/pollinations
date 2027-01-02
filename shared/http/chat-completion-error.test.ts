import { describe, expect, it } from "vitest";
import {
    chatCompletionChoiceError,
    extractProviderErrorMessage,
} from "./chat-completion-error.ts";

describe("extractProviderErrorMessage", () => {
    it("reads a string error field from a JSON error body", () => {
        expect(
            extractProviderErrorMessage({ error: "upstream exploded" }),
        ).toBe("upstream exploded");
        expect(
            chatCompletionChoiceError({
                choices: [{ finish_reason: "error", error: "rate limited" }],
            }),
        ).toBe("rate limited");
    });

    it("keeps reading nested error objects and top-level messages", () => {
        expect(
            extractProviderErrorMessage({
                error: { message: "upstream exploded" },
            }),
        ).toBe("upstream exploded");
        expect(extractProviderErrorMessage({ message: "plain message" })).toBe(
            "plain message",
        );
        expect(extractProviderErrorMessage("  raw text  ")).toBe("raw text");
    });

    it("returns null for empty or malformed values", () => {
        expect(extractProviderErrorMessage({ error: "   " })).toBeNull();
        expect(extractProviderErrorMessage({ error: 500 })).toBeNull();
        expect(extractProviderErrorMessage(null)).toBeNull();
        expect(extractProviderErrorMessage([])).toBeNull();
    });
});
