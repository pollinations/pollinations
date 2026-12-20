import { expect, it } from "vitest";
import { playgroundModelOverride } from "../../../shared/playground-model-overrides";
import inventory from "../../../shared/playground-model-overrides.json";
import {
    getAudioModelsInfo,
    getImageModelsInfo,
    getTextModelsInfo,
} from "../../../shared/registry/model-info";
import { decisionForm } from "../ui/play/decision";

it("keeps model overrides aligned with public registry entries", () => {
    const models = new Map(
        [
            ...getAudioModelsInfo(),
            ...getImageModelsInfo(),
            ...getTextModelsInfo(),
        ].map((model) => [model.name, model]),
    );
    for (const id of Object.keys(inventory)) {
        const model = models.get(id);
        const override = playgroundModelOverride(id);
        expect(model, id).toBeDefined();
        expect(override?.reason.trim(), id).toBeTruthy();
        expect(override?.source.trim(), id).toBeTruthy();
        if (!model || !override) continue;

        // These settings already have a source in the catalog or shared input rules.
        for (const key of [
            "imageFormats",
            "audioCatalog",
            "audioInputConstraints",
            "exclusiveReferences",
            "ratioPreset",
            "requiresImage",
            "durationFromInput",
            "autoDurationWithReferenceVideo",
            "maxDurationWithReference",
        ]) {
            expect(override, id).not.toHaveProperty(key);
        }

        if (override.decisionQuestionTypes) {
            expect(model.category, id).toBe("decision");
            expect(model.supported_endpoints, id).toContain("/alpha/decisions");
            expect(decisionForm(id, {}).types, id).toEqual(
                override.decisionQuestionTypes,
            );
        }

        if (override.audioTask) {
            expect(model.category, id).toBe("audio");
            expect(["music", "sound-effects"]).toContain(override.audioTask);
        }
    }
});
