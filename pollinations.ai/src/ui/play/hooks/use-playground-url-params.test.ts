import { describe, expect, it } from "vitest";
import {
    initialPlayParams,
    playSearchUrlValues,
} from "./use-playground-url-params";

describe("initialPlayParams", () => {
    it("opens the inputs a link carries, over the last inputs", () => {
        expect(
            initialPlayParams(
                { tab: "image", model: "flux", prompt: "a cat" },
                { tab: "video", model: "wan", prompt: "a dog" },
            ),
        ).toMatchObject({ tab: "image", model: "flux", prompt: "a cat" });
    });

    it("restores the last inputs on a bare /play", () => {
        const last = { tab: "video", model: "wan" };
        expect(initialPlayParams({}, last)).toBe(last);
        expect(initialPlayParams({})).toEqual({});
    });

    it("keeps only Play keys from the URL", () => {
        const params = initialPlayParams({
            model: "flux",
            prompt: undefined,
        });
        expect(params.model).toBe("flux");
        expect(params.tab).toBeUndefined();
        expect(Object.keys(params)).not.toContain("ref");
    });
});

describe("playSearchUrlValues", () => {
    it("clears empty values and keeps the rest", () => {
        const values = playSearchUrlValues({
            tab: "image",
            task: "image",
            model: "flux",
            prompt: "",
            seed: "42",
        });
        expect(values).toMatchObject({
            tab: "image",
            model: "flux",
            prompt: undefined,
            seed: "42",
            voice: undefined,
        });
    });

    it("keeps a decision's blank fields so the form round-trips", () => {
        const values = playSearchUrlValues({
            task: "decide",
            model: "jev",
            prompt: "",
            question: "",
            choices: "A\nB",
            levels: undefined,
            seed: "",
        });
        expect(values.prompt).toBe("");
        expect(values.question).toBe("");
        expect(values.choices).toBe("A\nB");
        expect(values.levels).toBeUndefined();
        expect(values.seed).toBeUndefined();
    });
});
