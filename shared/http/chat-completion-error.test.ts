import { describe, expect, it } from "vitest";
import { extractProviderErrorMessage } from "./chat-completion-error.ts";

describe("extractProviderErrorMessage", () => {
    it.each([
        ["a string error", { error: " content policy violation " }],
        ["an object error", { error: { message: "content policy violation" } }],
        ["a top-level message", { message: "content policy violation" }],
        [
            "a message beside an error code",
            { error: "invalid_request", message: "content policy violation" },
        ],
        [
            "a blank error with a message",
            { error: " ", message: "content policy violation" },
        ],
    ])("reads %s", (_name, details) => {
        expect(extractProviderErrorMessage(details)).toBe(
            "content policy violation",
        );
    });

    it("returns null without a usable message", () => {
        expect(extractProviderErrorMessage({ error: null })).toBeNull();
    });
});
