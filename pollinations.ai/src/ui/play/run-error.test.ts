import { describe, expect, it } from "vitest";
import { errorMessage } from "./run-error";

describe("Playground connection recovery", () => {
    it.each([
        ["audio", "Failed to fetch"],
        ["decision", "Load failed"],
        ["reference", "NetworkError when attempting to fetch resource."],
    ] as const)(
        "does not promise a seeded retry for a dropped %s request",
        (stage, message) => {
            const recovery = errorMessage(new TypeError(message), stage);
            expect(recovery).toMatch(/connection dropped/i);
            expect(recovery).not.toMatch(/seed|paying twice/i);
        },
    );

    it("explains how to reuse a visual seed after a connection drop", () => {
        expect(
            errorMessage(new TypeError("Failed to fetch"), "visual"),
        ).toMatch(/without changing.*reuse the same seed/i);
    });

    it("leaves non-network failures and unknown errors alone", () => {
        expect(errorMessage(new Error("Model unavailable"), "visual")).toBe(
            "Model unavailable",
        );
        expect(errorMessage("unknown", "audio")).toBe(
            "Something went wrong. Please try again.",
        );
    });
});
