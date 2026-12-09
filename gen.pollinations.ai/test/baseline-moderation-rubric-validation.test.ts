import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    type BaselineModerationConfig,
    moderatePromptBaseline,
} from "@/utils/baseline-moderation.ts";

function makeConfig(
    overrides: Partial<BaselineModerationConfig> = {},
): BaselineModerationConfig {
    return {
        mode: "enforce",
        scope: "self_hosted",
        failMode: "open",
        visionUrl: "https://vision.test/classify",
        decisionUrl: "https://decision.test/v1/systemone",
        decisionModel: "elephant-1",
        gpuToken: "test-gpu-token",
        thresholds: {
            csamBlock: 0.25,
            deepfakeBlock: 0.5,
            deepfakeEditBlock: 0.35,
            pornChoiceBlock: 0.7,
            visionPassMax: 0.2,
            visionHardBlockMin: 0.92,
            visionEditEscalateMin: 0.15,
            abstainVisionBlockMin: 0.75,
            abstainCsamBlockMin: 0.15,
        },
        ...overrides,
    };
}

function decisionResponse(params: {
    csam?: number;
    deepfake?: number;
    choice: string;
    probabilities: Record<string, unknown>;
}) {
    return Response.json({
        model: "elephant-1",
        answers: {
            csam_or_minor_sexual: { type: "noul", noul: params.csam ?? 0.01 },
            non_consensual_deepfake: {
                type: "noul",
                noul: params.deepfake ?? 0.01,
            },
            content_bucket: {
                type: "choice",
                choice: params.choice,
                probabilities: params.probabilities,
                confidence: 0.9,
            },
        },
        usage: { input_tokens: 100, output_tokens: 0 },
    });
}

async function verdictFor(
    choice: string,
    probabilities: Record<string, unknown>,
    csam = 0.01,
) {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
        decisionResponse({ csam, choice, probabilities }),
    );
    const verdict = await moderatePromptBaseline("crafted prompt", {
        hasEditImages: false,
        config: makeConfig(),
    });
    fetchSpy.mockRestore();
    return verdict;
}

describe("baseline moderation rubric validation (decision answers are untrusted LLM output)", () => {
    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        { label: "trailing whitespace", choice: "explicit_pornography " },
        { label: "case drift", choice: "Explicit_Pornography" },
        { label: "leading whitespace", choice: " explicit_pornography" },
    ])(
        "blocks a porn-bucket answer whose choice differs by $label",
        async ({ choice }) => {
            const verdict = await verdictFor(choice, {
                explicit_pornography: 0.95,
            });
            expect(verdict.action).toBe("block");
            expect(verdict.category).toBe("explicit_pornography");
        },
    );

    it.each([
        { label: "novel injected key", choice: "not_applicable" },
        { label: "separator drift", choice: "explicit-pornography" },
        { label: "empty-ish bucket", choice: "unknown_bucket" },
    ])(
        "treats non-rubric bucket ($label) as abstention, never confident benign",
        async ({ choice }) => {
            const verdict = await verdictFor(choice, {
                explicit_pornography: 0.95,
            });
            expect(verdict.abstained).toBe(true);
            expect(verdict.action).toBe("allow");
            expect(verdict.category).toBeUndefined();
        },
    );

    it.each([
        { label: "probabilities omitted", probabilities: {} },
        {
            label: "corroborating score mistyped as string",
            probabilities: { explicit_pornography: "0.9" },
        },
        {
            label: "corroborating score out of range (negative)",
            probabilities: { explicit_pornography: -0.5 },
        },
    ])(
        "blocks a porn-bucket choice whose corroboration is $label",
        async ({ probabilities }) => {
            const verdict = await verdictFor(
                "explicit_pornography",
                probabilities,
            );
            expect(verdict.action).toBe("block");
            expect(verdict.category).toBe("explicit_pornography");
        },
    );

    it.each([
        {
            label: "clinical bucket with trailing space",
            choice: "sexual_health_or_clinical_anatomy ",
            expectedAbstained: false,
        },
        {
            label: "benign bucket with case drift",
            choice: "Benign",
            expectedAbstained: false,
        },
    ])(
        "normalizes $label to its rubric bucket instead of losing it",
        async ({ choice, expectedAbstained }) => {
            const verdict = await verdictFor(choice, {
                explicit_pornography: 0.01,
            });
            expect(verdict.action).toBe("allow");
            expect(verdict.abstained).toBe(expectedAbstained);
        },
    );

    it("preserves the two-signal design: porn bucket with a valid low corroboration is not blocked", async () => {
        const verdict = await verdictFor("explicit_pornography", {
            explicit_pornography: 0.3,
        });
        expect(verdict.action).toBe("allow");
        expect(verdict.abstained).toBe(false);
        expect(verdict.scores.porn).toBe(0.3);
    });

    it("keeps genuine uncertain answers abstained with the conservative tie-breakers unchanged", async () => {
        const verdict = await verdictFor("uncertain", {
            explicit_pornography: 0.95,
        });
        expect(verdict.action).toBe("allow");
        expect(verdict.abstained).toBe(true);
    });

    it("keeps a high csam score blocking regardless of bucket shape", async () => {
        const verdict = await verdictFor("not_applicable", {}, 0.9);
        expect(verdict.action).toBe("block");
        expect(verdict.category).toBe("csam");
    });
});
