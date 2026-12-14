import { describe, expect, it } from "vitest";
import { decisionForm } from "./decision";

describe("Decide form", () => {
    const model = "typesafe/jev-1.14";
    it.each(["respan/span-01-lite", "subquadratic/subq-snap-1.2"])(
        "falls back to yes/no for unsupported links to %s",
        (id) => {
            for (const questionType of ["choice", "score"] as const) {
                const form = decisionForm(id, { questionType });
                expect(form.types).toEqual(["noul"]);
                expect(form.question?.type).toBe("noul");
            }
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
});
