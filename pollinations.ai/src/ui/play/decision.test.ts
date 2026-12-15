import { describe, expect, it } from "vitest";
import { decisionForm } from "./decision";

describe("Decide form", () => {
    const model = "typesafe/jev-1.14";
    it.each(["choice", "score"])(
        "falls back to yes/no for a Span link requesting %s",
        (questionType) => {
            const form = decisionForm("respan/span-01-lite", { questionType });
            expect(form.types).toEqual(["noul"]);
            expect(form.question?.type).toBe("noul");
        },
    );
    it.each([
        "baseten/bison-1",
        "baseten/groundhog-1",
        "cloudflare/clef-2",
        "liquid/d1.3-ultra",
        "google/gemini-decision-1",
    ])("opens all three question types on %s", (id) => {
        for (const questionType of ["noul", "choice", "score"] as const) {
            expect(decisionForm(id, { questionType }).question?.type).toBe(
                questionType,
            );
        }
    });
    it("defaults to yes/no and honors valid links without a model override", () => {
        expect(decisionForm("new-model", {}).type).toBe("noul");
        expect(decisionForm("new-model", { questionType: "score" }).type).toBe(
            "score",
        );
    });
    it("keeps the user's scale in order and trims empty lines", () => {
        expect(
            decisionForm(model, {
                questionType: "score",
                question: " How urgent? ",
                levels: "Low\n\n High ",
            }).question,
        ).toEqual({
            type: "score",
            instructions: "How urgent?",
            criteria: ["Low", "High"],
        });
    });
    it("sends choices by name and blocks duplicate or missing entries", () => {
        expect(
            decisionForm(model, { questionType: "choice", choices: "Yes\nNo" })
                .question,
        ).toMatchObject({ criteria: { Yes: "Yes", No: "No" } });
        for (const choices of ["", "Only", "A\nA"]) {
            expect(
                decisionForm(model, { questionType: "choice", choices })
                    .question,
            ).toBeUndefined();
        }
        expect(decisionForm(model, { question: " " }).error).toBeTruthy();
    });
    it("accepts the API limits and rejects larger scales and choice lists", () => {
        const levels = (count: number) =>
            Array.from({ length: count }, (_, i) => `Level ${i + 1}`).join(
                "\n",
            );
        const choices = (count: number) =>
            Array.from({ length: count }, (_, i) => `Choice ${i + 1}`).join(
                "\n",
            );

        expect(
            decisionForm(model, { questionType: "score", levels: levels(10) })
                .question,
        ).toMatchObject({ type: "score" });
        expect(
            decisionForm(model, {
                questionType: "choice",
                choices: choices(255),
            }).question,
        ).toMatchObject({ type: "choice" });

        const score = decisionForm(model, {
            questionType: "score",
            levels: levels(11),
        });
        expect(score.question).toBeUndefined();
        expect(score.error).toBe("Enter at most 10 scale levels.");

        const choice = decisionForm(model, {
            questionType: "choice",
            choices: choices(256),
        });
        expect(choice.question).toBeUndefined();
        expect(choice.error).toBe("Enter at most 255 choices.");
    });
});
