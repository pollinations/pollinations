import { afterEach, describe, expect, it } from "vitest";
import { confirm } from "./confirm.js";

const originalIsTTY = process.stdin.isTTY;

afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
    });
});

describe("confirm", () => {
    it("refuses to ask when stdin is not a terminal", async () => {
        Object.defineProperty(process.stdin, "isTTY", {
            configurable: true,
            value: false,
        });

        await expect(confirm("Delete? [y/N] ")).rejects.toThrow(
            "Pass --yes to skip it",
        );
    });
});
